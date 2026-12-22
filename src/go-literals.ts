import { isGoUnicode17Decimal, isGoUnicode17Letter } from "./go-unicode.js";

export type GoNumericLiteral =
  | { readonly kind: "int" | "uint64"; readonly value: bigint }
  | { readonly kind: "float64"; readonly value: number }
  | { readonly kind: "complex128"; readonly real: number; readonly imaginary: number };

interface ScannedNumber {
  readonly end: number;
  readonly text: string;
}

const decimalDigits = "0123456789_";
const octalDigits = "01234567_";
const binaryDigits = "01_";
const hexadecimalDigits = "0123456789abcdefABCDEF_";

const decimalFloatPattern = /^[+-]?(?:(?:[0-9](?:_?[0-9])*)(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/u;
const hexadecimalFloatPattern = /^[+-]?0[xX](?:_?[0-9a-fA-F](?:_?[0-9a-fA-F])*(?:\.(?:[0-9a-fA-F](?:_?[0-9a-fA-F])*)?)?|\.(?:[0-9a-fA-F](?:_?[0-9a-fA-F])*))[pP][+-]?[0-9](?:_?[0-9])*$/u;

export class GoStringLiteralValue {
  readonly bytes: Buffer;

  constructor(bytes: Uint8Array) {
    this.bytes = Buffer.from(bytes);
  }

  toString(): string {
    return this.bytes.toString("utf8");
  }
}

export function parseGoStringLiteral(source: string): string | GoStringLiteralValue {
  if (source.startsWith("`")) {
    if (!source.endsWith("`") || source.length < 2) throw new Error(`unterminated raw string in template expression`);
    return source.slice(1, -1).replaceAll("\r", "");
  }
  if (!source.startsWith('"') || !source.endsWith('"') || source.length < 2) {
    throw new Error(`invalid syntax in string literal ${source}`);
  }

  const input = source.slice(1, -1);
  const bytes: number[] = [];
  const appendCodePoint = (value: number): void => {
    bytes.push(...Buffer.from(String.fromCodePoint(value), "utf8"));
  };
  for (let index = 0; index < input.length;) {
    const character = input[index] ?? "";
    if (character !== "\\") {
      const codePoint = input.codePointAt(index) ?? 0;
      appendCodePoint(codePoint);
      index += codePoint > 0xffff ? 2 : 1;
      continue;
    }

    index += 1;
    const escape = input[index] ?? "";
    const simpleEscapes: Record<string, number> = {
      a: 7,
      b: 8,
      f: 12,
      n: 10,
      r: 13,
      t: 9,
      v: 11,
      "\\": 92,
      '"': 34,
    };
    if (Object.hasOwn(simpleEscapes, escape)) {
      bytes.push(simpleEscapes[escape] ?? 0);
      index += 1;
      continue;
    }
    if (escape >= "0" && escape <= "7") {
      const octal = input.slice(index, index + 3);
      if (!/^[0-7]{3}$/u.test(octal)) throw new Error(`invalid syntax in string literal ${source}`);
      const value = Number.parseInt(octal, 8);
      if (value > 0xff) throw new Error(`invalid syntax in string literal ${source}`);
      bytes.push(value);
      index += 3;
      continue;
    }
    if (escape === "x") {
      const hexadecimal = input.slice(index + 1, index + 3);
      if (!/^[0-9a-fA-F]{2}$/u.test(hexadecimal)) throw new Error(`invalid syntax in string literal ${source}`);
      bytes.push(Number.parseInt(hexadecimal, 16));
      index += 3;
      continue;
    }
    const width = escape === "u" ? 4 : escape === "U" ? 8 : 0;
    if (width > 0) {
      const hexadecimal = input.slice(index + 1, index + 1 + width);
      if (hexadecimal.length !== width || !/^[0-9a-fA-F]+$/u.test(hexadecimal)) {
        throw new Error(`invalid syntax in string literal ${source}`);
      }
      const value = Number.parseInt(hexadecimal, 16);
      if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) throw new Error(`invalid syntax in string literal ${source}`);
      appendCodePoint(value);
      index += width + 1;
      continue;
    }
    throw new Error(`invalid syntax in string literal ${source}`);
  }

  const buffer = Buffer.from(bytes);
  const decoded = buffer.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(buffer) ? decoded : new GoStringLiteralValue(buffer);
}

export function parseGoNumericLiteral(source: string): GoNumericLiteral | undefined {
  if (!startsGoNumericLiteral(source)) return undefined;
  const first = scanNumber(source, 0);
  if (first.end < source.length && (source[first.end] === "+" || source[first.end] === "-")) {
    const second = scanNumber(source, first.end + 1);
    if (second.end === source.length && second.text.endsWith("i")) {
      return {
        kind: "complex128",
        real: parseGoFloat(first.text),
        imaginary: parseGoFloat(source.slice(first.end, second.end - 1)),
      };
    }
    throw new Error(`bad number syntax: ${JSON.stringify(source.slice(0, first.end + 1))}`);
  }
  if (first.end !== source.length) throw new Error(`bad number syntax: ${JSON.stringify(source.slice(0, first.end))}`);
  if (first.text.endsWith("i")) {
    return { kind: "complex128", real: 0, imaginary: parseGoFloat(first.text.slice(0, -1)) };
  }
  return parseGoScalar(first.text);
}

export function parseGoRuneLiteral(source: string): bigint {
  if (source.length < 3 || source[0] !== "'" || source.at(-1) !== "'") {
    throw new Error(`malformed character constant: ${source}`);
  }
  const inner = source.slice(1, -1);
  let value: number;
  if (inner.startsWith("\\")) {
    value = decodeGoRuneEscape(inner, source);
  } else {
    const characters = [...inner];
    if (characters.length !== 1) throw new Error(`illegal rune literal: ${source}`);
    value = characters[0]?.codePointAt(0) ?? 0;
  }
  if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) throw new Error(`invalid Unicode code point in ${source}`);
  return BigInt(value);
}

function startsGoNumericLiteral(source: string): boolean {
  const first = source[0] ?? "";
  if (first === "+" || first === "-") return true;
  if (first >= "0" && first <= "9") return true;
  return first === "." && /[0-9_]/u.test(source[1] ?? "");
}

function scanNumber(source: string, start: number): ScannedNumber {
  let index = start;
  if (source[index] === "+" || source[index] === "-") index += 1;

  let digits = decimalDigits;
  if (source[index] === "0") {
    const prefix = source[index + 1];
    if (prefix === "x" || prefix === "X") digits = hexadecimalDigits;
    else if (prefix === "o" || prefix === "O") digits = octalDigits;
    else if (prefix === "b" || prefix === "B") digits = binaryDigits;
    if (prefix === "x" || prefix === "X" || prefix === "o" || prefix === "O" || prefix === "b" || prefix === "B") index += 2;
  }

  while (digits.includes(source[index] ?? "\0")) index += 1;
  if (source[index] === ".") {
    index += 1;
    while (digits.includes(source[index] ?? "\0")) index += 1;
  }
  if (digits === decimalDigits && (source[index] === "e" || source[index] === "E")) {
    index += 1;
    if (source[index] === "+" || source[index] === "-") index += 1;
    while (decimalDigits.includes(source[index] ?? "\0")) index += 1;
  }
  if (digits === hexadecimalDigits && (source[index] === "p" || source[index] === "P")) {
    index += 1;
    if (source[index] === "+" || source[index] === "-") index += 1;
    while (decimalDigits.includes(source[index] ?? "\0")) index += 1;
  }
  if (source[index] === "i") index += 1;
  if (isGoAlphaNumeric(source[index])) {
    index += 1;
    throw new Error(`bad number syntax: ${JSON.stringify(source.slice(start, index))}`);
  }
  return { end: index, text: source.slice(start, index) };
}

function isGoAlphaNumeric(value: string | undefined): boolean {
  return value !== undefined && (isGoUnicode17Letter(value) || isGoUnicode17Decimal(value) || value === "_");
}

function parseGoScalar(source: string): GoNumericLiteral {
  const hasHexPrefix = /^[+-]?0[xX]/u.test(source);
  const hasBinaryOrOctalPrefix = /^[+-]?0[bBoO]/u.test(source);
  const hasDecimalFloatMarker = /[.eE]/u.test(source) && !hasHexPrefix;
  const hasHexFloatMarker = hasHexPrefix && /[.pP]/u.test(source);
  if (hasDecimalFloatMarker || hasHexFloatMarker) return { kind: "float64", value: parseGoFloat(source) };

  const integer = parseGoInteger(source);
  if (integer) return integer;
  if (!hasHexPrefix && !hasBinaryOrOctalPrefix && decimalFloatPattern.test(source)) {
    throw new Error(`integer overflow: ${JSON.stringify(source)}`);
  }
  throw new Error(`illegal number syntax: ${JSON.stringify(source)}`);
}

function parseGoInteger(source: string): GoNumericLiteral | undefined {
  const sign = source.startsWith("-") ? -1n : 1n;
  const unsignedSource = source.replace(/^[+-]/u, "");
  let base = 10;
  let digits = unsignedSource;
  if (/^0[xX]/u.test(unsignedSource)) {
    base = 16;
    digits = unsignedSource.slice(2);
  } else if (/^0[oO]/u.test(unsignedSource)) {
    base = 8;
    digits = unsignedSource.slice(2);
  } else if (/^0[bB]/u.test(unsignedSource)) {
    base = 2;
    digits = unsignedSource.slice(2);
  } else if (unsignedSource.length > 1 && unsignedSource.startsWith("0")) {
    base = 8;
  }

  const pattern = base === 16
    ? /^_?[0-9a-fA-F](?:_?[0-9a-fA-F])*$/u
    : base === 8
      ? /^_?[0-7](?:_?[0-7])*$/u
      : base === 2
        ? /^_?[01](?:_?[01])*$/u
        : /^[0-9](?:_?[0-9])*$/u;
  if (!pattern.test(digits)) return undefined;
  const normalized = digits.replaceAll("_", "");
  let value = 0n;
  for (const character of normalized) {
    const code = character.toLowerCase().charCodeAt(0);
    const digit = code >= 97 ? code - 87 : code - 48;
    value = value * BigInt(base) + BigInt(digit);
  }
  value *= sign;
  const minimumInt64 = -(1n << 63n);
  const maximumInt64 = (1n << 63n) - 1n;
  const maximumUint64 = (1n << 64n) - 1n;
  if (value >= minimumInt64 && value <= maximumInt64) return { kind: "int", value };
  if (value >= 0n && value <= maximumUint64) return { kind: "uint64", value };
  if (base === 10) throw new Error(`integer overflow: ${JSON.stringify(source)}`);
  return undefined;
}

function parseGoFloat(source: string): number {
  if (hexadecimalFloatPattern.test(source)) return parseGoHexFloat(source);
  if (!decimalFloatPattern.test(source)) throw new Error(`illegal number syntax: ${JSON.stringify(source)}`);
  const normalized = source.replaceAll("_", "");
  const parsed = Number(normalized);
  const mantissa = normalized.split(/[eE]/u, 1)[0] ?? "0";
  const nonzeroMantissa = /[1-9]/u.test(mantissa);
  if (!Number.isFinite(parsed) && nonzeroMantissa) throw new Error(`illegal number syntax: ${JSON.stringify(source)}`);
  if (!Number.isFinite(parsed)) return normalized.startsWith("-") ? -0 : 0;
  return parsed;
}

function parseGoHexFloat(source: string): number {
  const normalized = source.replaceAll("_", "");
  const negative = normalized.startsWith("-");
  const unsigned = normalized.replace(/^[+-]/u, "").slice(2);
  const exponentMarker = unsigned.search(/[pP]/u);
  const mantissaText = unsigned.slice(0, exponentMarker);
  const exponentText = unsigned.slice(exponentMarker + 1);
  const point = mantissaText.indexOf(".");
  const fractionalDigits = point < 0 ? 0 : mantissaText.length - point - 1;
  const digits = mantissaText.replace(".", "");
  const significand = BigInt(`0x${digits || "0"}`);
  const parsedExponent = boundedDecimalExponent(exponentText);
  const binaryExponent = parsedExponent - fractionalDigits * 4;
  const result = roundBinary64(significand, binaryExponent);
  if (!Number.isFinite(result)) throw new Error(`illegal number syntax: ${JSON.stringify(source)}`);
  return negative ? -result : result;
}

function boundedDecimalExponent(source: string): number {
  const negative = source.startsWith("-");
  const digits = source.replace(/^[+-]/u, "").replace(/^0+/u, "");
  if (digits.length > 6) return negative ? -1_000_000 : 1_000_000;
  const value = Number(digits || "0");
  return negative ? -value : value;
}

function roundBinary64(significand: bigint, binaryExponent: number): number {
  if (significand === 0n) return 0;
  const bitLength = significand.toString(2).length;
  const highestExponent = bitLength - 1 + binaryExponent;
  if (highestExponent > 1023) return Number.POSITIVE_INFINITY;

  if (highestExponent >= -1022) {
    const shift = bitLength - 53;
    let rounded = shift > 0 ? roundRight(significand, shift) : significand << BigInt(-shift);
    let scale = binaryExponent + shift;
    if (rounded >= 1n << 53n) {
      rounded >>= 1n;
      scale += 1;
    }
    if (scale + 52 > 1023) return Number.POSITIVE_INFINITY;
    return Number(rounded) * 2 ** scale;
  }

  const subnormalShift = binaryExponent + 1074;
  const rounded = subnormalShift >= 0
    ? significand << BigInt(subnormalShift)
    : roundRight(significand, -subnormalShift);
  if (rounded === 0n) return 0;
  return Number(rounded) * Number.MIN_VALUE;
}

function roundRight(value: bigint, shift: number): bigint {
  if (shift <= 0) return value << BigInt(-shift);
  const amount = BigInt(shift);
  const quotient = value >> amount;
  const remainder = value - (quotient << amount);
  const halfway = 1n << BigInt(shift - 1);
  if (remainder > halfway || (remainder === halfway && (quotient & 1n) === 1n)) return quotient + 1n;
  return quotient;
}

function decodeGoRuneEscape(source: string, raw: string): number {
  const escape = source.slice(1);
  const simpleEscapes: Record<string, number> = {
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
    "\\": 92,
    "'": 39,
    '"': 34,
  };
  if (escape.length === 1 && Object.hasOwn(simpleEscapes, escape)) return simpleEscapes[escape] ?? 0;
  if (/^[0-7]{3}$/u.test(escape)) return Number.parseInt(escape, 8);
  if (/^x[0-9a-fA-F]{2}$/u.test(escape)) return Number.parseInt(escape.slice(1), 16);
  if (/^u[0-9a-fA-F]{4}$/u.test(escape)) return Number.parseInt(escape.slice(1), 16);
  if (/^U[0-9a-fA-F]{8}$/u.test(escape)) return Number.parseInt(escape.slice(1), 16);
  throw new Error(`invalid syntax in character literal ${raw}`);
}
