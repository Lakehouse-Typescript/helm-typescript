import { quoteGoString, quoteGoTimeText } from "./go-quote.js";

const maxInt64 = (1n << 63n) - 1n;
const maxUint64 = (1n << 64n) - 1n;

const digitPatterns: Readonly<Record<number, RegExp>> = {
  2: /^[01](?:_?[01])*$/u,
  8: /^[0-7](?:_?[0-7])*$/u,
  10: /^[0-9](?:_?[0-9])*$/u,
  16: /^[0-9a-f](?:_?[0-9a-f])*$/iu,
};

const nanosecondsPerUnit: Readonly<Record<string, bigint>> = {
  ns: 1n,
  us: 1_000n,
  "µs": 1_000n,
  "μs": 1_000n,
  ms: 1_000_000n,
  s: 1_000_000_000n,
  m: 60_000_000_000n,
  h: 3_600_000_000_000n,
};

/** Returns undefined for text that Go's "strconv.ParseBool" rejects. */
export function parseGoBoolean(source: string): boolean | undefined {
  if (["1", "t", "T", "TRUE", "true", "True"].includes(source)) return true;
  if (["0", "f", "F", "FALSE", "false", "False"].includes(source)) return false;
  return undefined;
}

/** Works like "strconv.ParseInt(source, 0, 64)" in Go, which also accepts 0x10, 0b10, 0o10 and 1_000. */
export function parseGoInteger(source: string): bigint {
  const isNegative = source.startsWith("-");
  const magnitude = parseMagnitude(/^[+-]/u.test(source) ? source.slice(1) : source);
  if (magnitude === undefined) throw createNumberError("ParseInt", source, "invalid syntax");
  if (magnitude > (isNegative ? maxInt64 + 1n : maxInt64)) throw createNumberError("ParseInt", source, "value out of range");
  return isNegative ? -magnitude : magnitude;
}

/** Works like "strconv.ParseUint(source, 0, 64)" in Go. */
export function parseGoUnsignedInteger(source: string): bigint {
  const magnitude = parseMagnitude(source);
  if (magnitude === undefined) throw createNumberError("ParseUint", source, "invalid syntax");
  if (magnitude > maxUint64) throw createNumberError("ParseUint", source, "value out of range");
  return magnitude;
}

/** Works like "strconv.Atoi" in Go, which only accepts decimal digits. */
export function parseGoDecimalInteger(source: string, functionName: "Atoi" | "ParseInt" = "Atoi"): bigint {
  const [digits = ""] = /^[+-]?[0-9]*/u.exec(source) ?? [];
  if (digits === "" || digits !== source) {
    // Go stops at the first character that is wrong, or that makes the number too large.
    const isTooLarge = /[0-9]/u.test(digits) && BigInt(digits.replace(/^[+-]/u, "")) > maxUint64;
    throw createNumberError(functionName, source, isTooLarge ? "value out of range" : "invalid syntax");
  }
  if (!/[0-9]/u.test(source)) throw createNumberError(functionName, source, "invalid syntax");
  const value = BigInt(source.replace("+", ""));
  if (value > maxInt64 || value < -maxInt64 - 1n) throw createNumberError(functionName, source, "value out of range");
  return value;
}

/** Works like "time.ParseDuration" in Go and returns nanoseconds. */
export function parseGoDuration(source: string): bigint {
  const createError = (reason: string): Error => new Error(`time: ${reason} ${quoteGoTimeText(source)}`);
  let rest = source.replace(/^[+-]/u, "");
  if (rest === "0") return 0n;
  if (rest === "") throw createError("invalid duration");

  const limit = 1n << 63n;
  let total = 0n;
  while (rest !== "") {
    const [number, whole = "", fraction = ""] = /^([0-9]*)(?:\.([0-9]*))?/u.exec(rest) ?? [""];
    if (whole === "" && fraction === "") throw createError("invalid duration");
    rest = rest.slice(number.length);
    const unit = /^[^0-9.]*/u.exec(rest)?.[0] ?? "";
    if (unit === "") throw createError("missing unit in duration");
    const nanoseconds = Object.hasOwn(nanosecondsPerUnit, unit) ? nanosecondsPerUnit[unit] : undefined;
    if (nanoseconds === undefined) throw createError(`unknown unit ${quoteGoTimeText(unit)} in duration`);
    rest = rest.slice(unit.length);
    total += BigInt(whole || "0") * nanoseconds + BigInt(getFractionNanoseconds(fraction, Number(nanoseconds)));
    if (total > limit) throw createError("invalid duration");
  }
  if (source.startsWith("-")) return -total;
  if (total === limit) throw createError("invalid duration");
  return total;
}

/** Go calculates the part after the decimal point with floating-point numbers. */
function getFractionNanoseconds(digits: string, nanosecondsPerUnit: number): number {
  let value = 0n;
  let scale = 1;
  for (const digit of digits) {
    const next = value * 10n + BigInt(digit);
    if (value > maxInt64 / 10n || next > maxInt64 + 1n) break;
    value = next;
    scale *= 10;
  }
  return Math.trunc(Number(value) * (nanosecondsPerUnit / scale));
}

function parseMagnitude(source: string): bigint | undefined {
  const [, prefix = "", digits = ""] = /^(0[xbo]_?|0_?(?=[0-9]))?(.*)$/isu.exec(source) ?? [];
  const base = ({ x: 16, b: 2 } as Readonly<Record<string, number>>)[prefix.charAt(1).toLowerCase()] ?? (prefix === "" ? 10 : 8);
  if (!digitPatterns[base]?.test(digits)) return undefined;
  const literalPrefix = { 2: "0b", 8: "0o", 16: "0x" }[base] ?? "";
  return BigInt(`${literalPrefix}${digits.replaceAll("_", "")}`);
}

function createNumberError(functionName: string, source: string, reason: string): Error {
  return new Error(`strconv.${functionName}: parsing ${quoteGoString(source)}: ${reason}`);
}
