import { randomInt } from "node:crypto";
import { formatGoValue } from "../compat/go-format.js";
import { parseGoFloat } from "../compat/go-float.js";
import { parseGoDecimalInteger, parseGoInteger } from "../compat/go-parse.js";
import { GoInteger, intListType, monthType, toInt, weekdayType, withType } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { define, defineVariadic } from "./template-function.js";

/* The number functions of sprig, which turn anything into a number and count what they don't understand as 0. */

const minimum = -(1n << 63n);

/** Converts a value like spf13/cast's ToInt64. */
export function toInt64(value: unknown): bigint {
  switch (typeof value) {
    case "bigint": return value;
    case "number": return truncateToInt64(value);
    case "boolean": return value ? 1n : 0n;
    case "string":
      try {
        return parseGoInteger(value.replace(/\.0*$/u, (zeros) => zeros === "." ? "." : ""));
      } catch {
        return 0n;
      }
    default: return isPlainInteger(value) ? BigInt.asIntN(64, value.value) : 0n;
  }
}

/** Numbers of types such as time.Duration don't count, except for months and weekdays. */
function isPlainInteger(value: unknown): value is GoInteger {
  return value instanceof GoInteger && (value.type.name === value.type.kind || value.type === monthType || value.type === weekdayType);
}

/** Go gives the smallest number for all that don't fit. */
function truncateToInt64(value: number): bigint {
  if (!(value >= -(2 ** 63) && value < 2 ** 63)) return minimum;
  return BigInt(Math.trunc(value));
}

export function toFloat64(value: unknown): number {
  switch (typeof value) {
    case "number": return value;
    case "bigint": return Number(value);
    case "boolean": return value ? 1 : 0;
    case "string":
      try {
        return parseGoFloat(value);
      } catch {
        return 0;
      }
    default: return isPlainInteger(value) ? Number(value.value) : 0;
  }
}

const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);

function requireDivisor(value: bigint): bigint {
  if (value === 0n) throw new Error("runtime error: integer divide by zero");
  return value;
}

/** A decimal number: the digits, and how many of them stand after the point. */
interface Decimal {
  readonly digits: bigint;
  readonly scale: number;
}

const divisionScale = 16;

function toDecimal(value: unknown): Decimal {
  const number = toFloat64(value);
  if (!Number.isFinite(number)) throw new Error(`Cannot create a Decimal from ${formatGoValue(number)}`);
  const [mantissa = "0", exponent = "0"] = String(number).split("e");
  const fraction = mantissa.split(".")[1] ?? "";
  return { digits: BigInt(mantissa.replace(".", "")), scale: fraction.length - Number(exponent) };
}

function fromDecimal({ digits, scale }: Decimal): number {
  return Number(`${digits}e${-scale}`);
}

function alignDecimals(left: Decimal, right: Decimal): readonly [bigint, bigint, number] {
  const scale = Math.max(left.scale, right.scale);
  return [left.digits * 10n ** BigInt(scale - left.scale), right.digits * 10n ** BigInt(scale - right.scale), scale];
}

const absolute = (value: bigint): bigint => value < 0n ? -value : value;

function add(left: Decimal, right: Decimal): Decimal {
  const [first, second, scale] = alignDecimals(left, right);
  return { digits: first + second, scale };
}

function divide(left: Decimal, right: Decimal): Decimal {
  if (right.digits === 0n) throw new Error("decimal division by 0");
  const shift = divisionScale + right.scale - left.scale;
  const dividend = left.digits * 10n ** BigInt(Math.max(0, shift));
  const divisor = right.digits * 10n ** BigInt(Math.max(0, -shift));
  const quotient = dividend / divisor;
  const isRoundedAway = 2n * absolute(dividend % divisor) >= absolute(divisor);
  return { digits: isRoundedAway ? quotient + ((dividend < 0n) === (divisor < 0n) ? 1n : -1n) : quotient, scale: divisionScale };
}

function calculate(first: unknown, others: readonly unknown[], operation: (left: Decimal, right: Decimal) => Decimal): number {
  return fromDecimal(others.reduce<Decimal>((result, other) => operation(result, toDecimal(other)), toDecimal(first)));
}

/** Go's math.Pow, whose result can differ from JavaScript's in the last digit. */
function getPowerOfTen(exponent: number): number {
  let result = 1;
  let resultScale = 0;
  let base = 10 / 16;
  let baseScale = 4;
  for (let rest = BigInt(Math.abs(exponent)); rest > 0n; rest >>= 1n) {
    if (baseScale > 2 ** 12) {
      resultScale += baseScale;
      break;
    }
    if (rest % 2n === 1n) {
      result *= base;
      resultScale += baseScale;
    }
    base *= base;
    baseScale *= 2;
    if (base < 0.5) {
      base += base;
      baseScale -= 1;
    }
  }
  if (exponent < 0) return multiplyByPowerOfTwo(1 / result, -resultScale);
  return multiplyByPowerOfTwo(result, resultScale);
}

function multiplyByPowerOfTwo(value: number, exponent: number): number {
  const half = Math.trunc(exponent / 2);
  return value * 2 ** half * 2 ** (exponent - half);
}

function round(value: unknown, places: number, roundsUpFrom = 0.5): number {
  const factor = getPowerOfTen(places);
  const shifted = factor * toFloat64(value);
  return (shifted - Math.trunc(shifted) >= roundsUpFrom ? Math.ceil(shifted) : Math.floor(shifted)) / factor;
}

function getRange(start: number, stop: number, step: number): number[] {
  const numbers: number[] = [];
  if (stop < start ? step >= 0 : step <= 0) return numbers;
  for (let number = start; stop < start ? number > stop : number < stop; number += step) numbers.push(number);
  return numbers;
}

function getSequence(parameters: readonly number[]): string {
  const [first = 0, second = 0, third = 0] = parameters;
  switch (parameters.length) {
    case 1: {
      const step = first < 1 ? -1 : 1;
      return getRange(1, first + step, step).join(" ");
    }
    case 2: {
      const step = second < first ? -1 : 1;
      return getRange(first, second + step, step).join(" ");
    }
    case 3:
      if (third < first && second > 0) return "";
      return getRange(first, third + (third < first ? -1 : 1), second).join(" ");
    default: return "";
  }
}

const createIntList = (numbers: readonly number[]): readonly GoInteger[] => withType(numbers.map(toInt), intListType);
const largest = defineVariadic(["any"], "any", (first, ...others) => others.map(toInt64).reduce((left, right) => right > left ? right : left, toInt64(first)));

export const numberFunctions: Readonly<Record<string, TemplateFunction>> = {
  atoi: define(["string"], (text) => toInt(parseAtoi(text))),
  int64: define(["any"], toInt64),
  int: define(["any"], (value) => toInt(toInt64(value))),
  float64: define(["any"], toFloat64),
  seq: defineVariadic([], "int", (...parameters) => getSequence(parameters)),
  toDecimal: define(["any"], (value) => parseOctal(formatGoValue(value))),
  until: define(["int"], (count) => createIntList(getRange(0, count, count < 0 ? -1 : 1))),
  untilStep: define(["int", "int", "int"], (start, stop, step) => createIntList(getRange(start, stop, step))),
  add1: define(["any"], (value) => wrap(toInt64(value) + 1n)),
  add: defineVariadic([], "any", (...values) => values.reduce<bigint>((sum, value) => wrap(sum + toInt64(value)), 0n)),
  sub: define(["any", "any"], (left, right) => wrap(toInt64(left) - toInt64(right))),
  div: define(["any", "any"], (left, right) => wrap(toInt64(left) / requireDivisor(toInt64(right)))),
  mod: define(["any", "any"], (left, right) => toInt64(left) % requireDivisor(toInt64(right))),
  mul: defineVariadic(["any"], "any", (first, ...others) => others.reduce<bigint>((product, value) => wrap(product * toInt64(value)), toInt64(first))),
  randInt: define(["int", "int"], (min, max) => {
    if (max <= min) throw new Error("invalid argument to Intn");
    return toInt(BigInt(min) + BigInt(randomInt(Math.min(max - min, 2 ** 48 - 1))));
  }),
  add1f: define(["any"], (value) => calculate(value, [1n], add)),
  addf: defineVariadic([], "any", (...values) => calculate(0n, values, add)),
  subf: defineVariadic(["any"], "any", (first, ...others) => calculate(first, others, (left, right) => add(left, { digits: -right.digits, scale: right.scale }))),
  divf: defineVariadic(["any"], "any", (first, ...others) => calculate(first, others, divide)),
  mulf: defineVariadic(["any"], "any", (first, ...others) =>
    calculate(first, others, (left, right) => ({ digits: left.digits * right.digits, scale: left.scale + right.scale }))),
  biggest: largest,
  max: largest,
  min: defineVariadic(["any"], "any", (first, ...others) => others.map(toInt64).reduce((left, right) => right < left ? right : left, toInt64(first))),
  maxf: defineVariadic(["any"], "any", (...values) => {
    const numbers = values.map(toFloat64);
    return numbers.includes(Infinity) ? Infinity : Math.max(...numbers);
  }),
  minf: defineVariadic(["any"], "any", (...values) => {
    const numbers = values.map(toFloat64);
    return numbers.includes(-Infinity) ? -Infinity : Math.min(...numbers);
  }),
  ceil: define(["any"], (value) => Math.ceil(toFloat64(value))),
  floor: define(["any"], (value) => Math.floor(toFloat64(value))),
  round: defineVariadic(["any", "int"], "float64", (value, places, ...options) => round(value, places, options[0])),
};

/** Go's Atoi returns the nearest possible number together with an error, and sprig ignores the error. */
function parseAtoi(text: string): bigint {
  try {
    return parseGoDecimalInteger(text);
  } catch {
    if (!/^[+-]?\d+$/u.test(text)) return 0n;
    return text.startsWith("-") ? minimum : -minimum - 1n;
  }
}

function parseOctal(text: string): bigint {
  const match = /^([+-]?)([0-7]+)$/u.exec(text);
  if (!match) return 0n;
  const value = BigInt(`0o${match[2]}`) * (match[1] === "-" ? -1n : 1n);
  return value === wrap(value) ? value : 0n;
}
