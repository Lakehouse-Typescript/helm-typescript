import { quoteGoString } from "./go-quote.js";

export type GoFloatFormat = "e" | "E" | "f" | "g" | "G" | "b" | "x" | "X";

/** The digits of a number after a decimal point that stands `point` places to the right of the first digit. */
interface Decimal {
  readonly digits: string;
  readonly point: number;
}

const decimalPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu;
const hexadecimalPattern = /^([+-]?)0x([\da-f]*)\.?([\da-f]*)p([+-]?\d+)$/iu;

/** Go's strconv.FormatFloat. A precision of -1 asks for the fewest digits that identify the number. */
export function formatGoFloat(value: number, format: GoFloatFormat = "g", precision = -1, bitSize: 32 | 64 = 64): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "+Inf" : "-Inf";
  const sign = value < 0 || Object.is(value, -0) ? "-" : "";
  const absolute = Math.abs(value);
  if (format === "b" || format === "x" || format === "X") return sign + formatBinary(absolute, format, precision);

  const isShortest = precision < 0;
  let places = precision;
  let decimal: Decimal;
  if (isShortest) {
    decimal = getShortestDecimal(absolute, bitSize);
    if (format === "e" || format === "E") places = decimal.digits.length - 1;
    else if (format === "f") places = Math.max(decimal.digits.length - decimal.point, 0);
    else places = decimal.digits.length;
  } else {
    const exact = getExactDecimal(absolute);
    if (format === "g" || format === "G") places = Math.max(places, 1);
    decimal = round(exact, format === "f" ? exact.point + places : format === "g" || format === "G" ? places : places + 1);
  }

  if (format === "f") return sign + formatFixed(decimal, places);
  if (format === "e" || format === "E") return sign + formatExponent(decimal, places, format);
  const count = decimal.digits.length;
  const limit = isShortest ? 6 : places > count && count >= decimal.point ? count : places;
  const exponent = decimal.point - 1;
  if (exponent < -4 || exponent >= limit) return sign + formatExponent(decimal, Math.min(places, count) - 1, format === "g" ? "e" : "E");
  return sign + formatFixed(decimal, Math.max((places > decimal.point ? count : places) - decimal.point, 0));
}

/** Go's strconv.ParseFloat. */
export function parseGoFloat(source: string, bitSize: 32 | 64 = 64): number {
  const special = /^([+-]?)(?:(inf|infinity)|nan)$/iu.exec(source);
  if (special) {
    if (special[2] !== undefined) return special[1] === "-" ? -Infinity : Infinity;
    if (special[1] === "") return Number.NaN;
  }
  const createError = (reason: string): Error => new Error(`strconv.ParseFloat: parsing ${quoteGoString(source)}: ${reason}`);
  if (source.includes("_") && !hasProperUnderscores(source)) throw createError("invalid syntax");
  const text = source.replaceAll("_", "");
  const hexadecimal = hexadecimalPattern.exec(text);
  let value: number;
  if (hexadecimal) {
    const [, sign, whole = "", fraction = "", exponent] = hexadecimal;
    if (whole + fraction === "") throw createError("invalid syntax");
    value = scale(BigInt(`0x${whole}${fraction}`), Math.max(-100_000, Math.min(100_000, Number(exponent))) - fraction.length * 4, bitSize);
    if (sign === "-") value = -value;
  } else {
    if (!decimalPattern.test(text)) throw createError("invalid syntax");
    value = bitSize === 32 ? Math.fround(Number(text)) : Number(text);
  }
  if (!Number.isFinite(value)) throw createError("value out of range");
  return value;
}

/** Underscores may stand between digits, and after a prefix such as "0x". */
function hasProperUnderscores(source: string): boolean {
  const [prefix = ""] = /^[+-]?(?:0[box])?/iu.exec(source) ?? [];
  const hasBase = /[box]$/iu.test(prefix);
  const body = (hasBase ? "0" : "") + source.slice(prefix.length);
  return !(/x$/iu.test(prefix) ? /^_|_(?![\da-f])|[^\da-f]_/iu : /^_|_(?!\d)|\D_/u).test(body);
}

function getShortestDecimal(value: number, bitSize: 32 | 64): Decimal {
  if (value === 0) return { digits: "", point: 0 };
  if (bitSize === 32) {
    const exact = getExactDecimal(value);
    for (let count = 1; count < 9; count += 1) {
      const decimal = round(exact, count);
      if (Math.fround(Number(`0.${decimal.digits}e${decimal.point}`)) === Math.fround(value)) return decimal;
    }
    return round(exact, 9);
  }
  const [mantissa = "", exponent = "0"] = value.toExponential().split("e");
  return { digits: mantissa.replace(".", "").replace(/0+$/u, ""), point: Number(exponent) + 1 };
}

function getExactDecimal(value: number): Decimal {
  if (value === 0) return { digits: "", point: 0 };
  const { mantissa, exponent } = splitFloat(value);
  const digits = String(exponent >= 0 ? mantissa << BigInt(exponent) : mantissa * 5n ** BigInt(-exponent));
  return { digits: digits.replace(/0+$/u, ""), point: digits.length + Math.min(exponent, 0) };
}

/** Rounds to a number of digits. A number right in the middle goes to the even digit. */
function round({ digits, point }: Decimal, count: number): Decimal {
  if (count < 0) return { digits: "", point: 0 };
  if (count >= digits.length) return { digits, point };
  const next = digits.charAt(count);
  const isHalf = next === "5" && count + 1 === digits.length;
  const roundsUp = isHalf ? count > 0 && Number(digits.charAt(count - 1)) % 2 === 1 : next >= "5";
  const kept = digits.slice(0, count);
  if (!roundsUp) {
    const trimmed = kept.replace(/0+$/u, "");
    return trimmed === "" ? { digits: "", point: 0 } : { digits: trimmed, point };
  }
  const raised = String(BigInt(kept || "0") + 1n).padStart(count, "0");
  return { digits: raised.replace(/0+$/u, ""), point: raised.length > count ? point + 1 : point };
}

function formatExponent({ digits, point }: Decimal, places: number, letter: "e" | "E"): string {
  const fraction = places > 0 ? `.${digits.slice(1, places + 1).padEnd(places, "0")}` : "";
  const exponent = digits === "" ? 0 : point - 1;
  return `${digits.charAt(0) || "0"}${fraction}${letter}${formatPower(exponent)}`;
}

function formatFixed({ digits, point }: Decimal, places: number): string {
  const whole = point > 0 ? digits.slice(0, point).padEnd(point, "0") : "0";
  if (places <= 0) return whole;
  const fraction = "0".repeat(Math.min(places, Math.max(0, -point))) + digits.slice(Math.max(0, point));
  return `${whole}.${fraction.slice(0, places).padEnd(places, "0")}`;
}

function formatPower(exponent: number): string {
  return `${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

function formatBinary(value: number, format: "b" | "x" | "X", precision: number): string {
  const { mantissa, exponent } = splitFloat(value);
  if (format === "b") return `${mantissa}p${exponent < 0 ? "" : "+"}${exponent}`;

  let bits = mantissa;
  let power = value === 0 ? 0 : exponent + 52;
  while (bits !== 0n && bits < 1n << 52n) {
    bits <<= 1n;
    power -= 1;
  }
  if (precision >= 0 && precision < 13) {
    const dropped = BigInt(52 - precision * 4);
    const rest = bits & ((1n << dropped) - 1n);
    bits >>= dropped;
    if (rest * 2n > 1n << dropped || rest * 2n === 1n << dropped && (bits & 1n) === 1n) bits += 1n;
    bits <<= dropped;
    if (bits >= 1n << 53n) {
      bits >>= 1n;
      power += 1;
    }
  }
  let fraction = (bits & ((1n << 52n) - 1n)).toString(16).padStart(13, "0");
  fraction = precision < 0 ? fraction.replace(/0+$/u, "") : fraction.slice(0, precision).padEnd(precision, "0");
  const text = `0x${bits >> 52n}${fraction === "" ? "" : `.${fraction}`}p${formatPower(power)}`;
  return format === "X" ? text.toUpperCase() : text;
}

/** Splits a positive number into a whole number and a power of two. */
function splitFloat(value: number): { mantissa: bigint; exponent: number } {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  const all = bits.getBigUint64(0);
  const exponent = Number((all >> 52n) & 0x7ffn);
  const fraction = all & ((1n << 52n) - 1n);
  return exponent === 0 ? { mantissa: fraction, exponent: -1074 } : { mantissa: fraction | 1n << 52n, exponent: exponent - 1075 };
}

/** Calculates significand × 2^exponent, rounded to the nearest number and to an even one from the middle. */
function scale(significand: bigint, exponent: number, bitSize: 32 | 64): number {
  if (significand === 0n) return 0;
  const [precision, lowest] = bitSize === 64 ? [53, -1074] : [24, -149];
  const length = significand.toString(2).length;
  const shift = Math.max(length - precision, lowest - exponent);
  let rounded = significand;
  if (shift > 0) {
    const amount = BigInt(shift);
    rounded >>= amount;
    const rest = significand - (rounded << amount);
    const half = 1n << (amount - 1n);
    if (rest > half || rest === half && (rounded & 1n) === 1n) rounded += 1n;
  }
  const power = exponent + Math.max(shift, 0);
  if (length + exponent > 1025) return Infinity;
  // Two steps keep the powers of two within the range of a number.
  const value = power < -1000 ? Number(rounded) * 2 ** -1000 * 2 ** (power + 1000) : Number(rounded) * 2 ** power;
  return bitSize === 32 && Math.abs(value) > 3.4028234663852886e38 ? Infinity : value;
}
