import { compareUtf8 } from "./string-order.js";
import { isGoUnicode17Letter, isGoUnicode17Mark, isGoUnicode17Number, isGoUnicode17Punctuation, isGoUnicode17Symbol } from "./go-unicode.js";

export interface GoPrintfContext {
  readonly formatValue: (value: unknown) => string;
  readonly complexParts?: (value: unknown) => { readonly real: number; readonly imaginary: number } | undefined;
  readonly stringBytes?: (value: unknown) => Buffer | undefined;
  readonly typeOf: (value: unknown) => string;
}

const defaultPrintfFlags: PrintfFlags = { alternate: false, left: false, plus: false, space: false, zero: false };

export function formatGoFloatValue(value: number): string {
  return formatFloat("g", value, undefined, undefined, defaultPrintfFlags);
}

interface PrintfFlags {
  readonly alternate: boolean;
  readonly left: boolean;
  readonly plus: boolean;
  readonly space: boolean;
  readonly zero: boolean;
}

interface ParsedIndex {
  readonly index: number;
  readonly end: number;
}

export function formatGoPrintf(formatString: string, values: readonly unknown[], context: GoPrintfContext): string {
  let output = "";
  let nextArgument = 0;
  let index = 0;

  while (index < formatString.length) {
    const percentIndex = formatString.indexOf("%", index);
    if (percentIndex < 0) {
      output += formatString.slice(index);
      break;
    }
    output += formatString.slice(index, percentIndex);
    index = percentIndex + 1;
    if (formatString[index] === "%") {
      output += "%";
      index += 1;
      continue;
    }

    let argumentIndex = readArgumentIndex(formatString, index);
    if (argumentIndex) {
      index = argumentIndex.end;
    }
    let alternate = false;
    let left = false;
    let plus = false;
    let space = false;
    let zero = false;
    while (index < formatString.length) {
      const flag = formatString[index];
      if (flag === "#") alternate = true;
      else if (flag === "-") left = true;
      else if (flag === "+") plus = true;
      else if (flag === " ") space = true;
      else if (flag === "0") zero = true;
      else break;
      index += 1;
    }

    let width: number | undefined;
    let widthError = "";
    if (formatString[index] === "*") {
      const widthArgument = consumeArgument(values, argumentIndex?.index, () => nextArgument, (value) => { nextArgument = value; });
      argumentIndex = undefined;
      index += 1;
      if (!widthArgument.present || !isIntegerArgument(widthArgument.value, context)) {
        widthError = "%!(BADWIDTH)";
      } else {
        const rawWidth = toInteger(widthArgument.value);
        if (rawWidth < 0) {
          left = true;
        }
        width = safeWidth(Math.abs(rawWidth));
      }
    } else {
      const widthStart = index;
      while (isDigit(formatString[index])) index += 1;
      if (index > widthStart) width = safeWidth(Number(formatString.slice(widthStart, index)));
    }

    let precision: number | undefined;
    let precisionError = "";
    if (formatString[index] === ".") {
      index += 1;
      const precisionIndex = readArgumentIndex(formatString, index);
      if (precisionIndex) {
        argumentIndex = precisionIndex;
        index = precisionIndex.end;
      }
      if (formatString[index] === "*") {
        const precisionArgument = consumeArgument(values, argumentIndex?.index, () => nextArgument, (value) => { nextArgument = value; });
        argumentIndex = undefined;
        index += 1;
        if (!precisionArgument.present || !isIntegerArgument(precisionArgument.value, context)) {
          precisionError = "%!(BADPREC)";
        } else {
          const rawPrecision = toInteger(precisionArgument.value);
          precision = rawPrecision < 0 ? undefined : safeWidth(rawPrecision);
        }
      } else {
        const precisionStart = index;
        while (isDigit(formatString[index])) index += 1;
        precision = index > precisionStart ? safeWidth(Number(formatString.slice(precisionStart, index))) : 0;
      }
    }

    const valueIndex = readArgumentIndex(formatString, index);
    if (valueIndex) {
      argumentIndex = valueIndex;
      index = valueIndex.end;
    }

    const verb = formatString[index];
    if (verb === undefined) {
      output += "%!NOVERB";
      break;
    }
    index += 1;
    const flags: PrintfFlags = { alternate, left, plus, space, zero };
    const selected = consumeArgument(values, argumentIndex?.index, () => nextArgument, (value) => { nextArgument = value; });
    if (!selected.present) {
      output += widthError + precisionError + "%!" + verb + "(MISSING)";
      continue;
    }
    output += widthError + precisionError + formatArgument(verb, selected.value, width, precision, flags, context);
  }

  if (nextArgument < values.length) {
    const extra = values.slice(nextArgument).map((value) => context.typeOf(value) + "=" + formatGoValue(value, context)).join(", ");
    output += "%!(EXTRA " + extra + ")";
  }
  return output;
}

function consumeArgument(
  values: readonly unknown[],
  explicitIndex: number | undefined,
  getNextArgument: () => number,
  setNextArgument: (value: number) => void,
): { readonly present: boolean; readonly value: unknown } {
  const selectedIndex = explicitIndex ?? getNextArgument();
  if (selectedIndex >= 0) setNextArgument(Math.max(getNextArgument(), selectedIndex + 1));
  return selectedIndex >= 0 && selectedIndex < values.length
    ? { present: true, value: values[selectedIndex] }
    : { present: false, value: undefined };
}

function readArgumentIndex(value: string, start: number): ParsedIndex | undefined {
  if (value[start] !== "[") return undefined;
  const end = value.indexOf("]", start + 1);
  if (end < 0) return undefined;
  const digits = value.slice(start + 1, end);
  if (!/^[1-9]\d*$/u.test(digits)) return undefined;
  return { index: Number(digits) - 1, end: end + 1 };
}

function isDigit(value: string | undefined): boolean {
  return value !== undefined && value >= "0" && value <= "9";
}

function isIntegerArgument(value: unknown, context?: GoPrintfContext): boolean {
  const type = context?.typeOf(value);
  if (type === "float64") return false;
  if (type === "int64" || type === "time.Duration") return true;
  if (typeof value === "bigint") return true;
  if (typeof value === "number") return Number.isInteger(value);
  return value !== null && typeof value === "object" && Number.isInteger(Number(value));
}

function toInteger(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  return Number(value);
}

function safeWidth(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100_000, Math.max(0, Math.trunc(value)));
}

function formatArgument(verb: string, value: unknown, width: number | undefined, precision: number | undefined, flags: PrintfFlags, context: GoPrintfContext): string {
  if (verb === "T") return padString(context.typeOf(value), width, flags.left);
  if (verb === "v" && flags.alternate) return padString(formatGoSyntaxValue(value, context), width, flags.left);
  if (Buffer.isBuffer(value)) {
    if (verb === "s") return padString(truncateString(value.toString("utf8"), precision), width, flags.left);
    if (verb === "q") return padString(formatQuotedBytes(value, flags), width, flags.left);
    if (verb === "x" || verb === "X") return formatHexBytes(value, verb, width, precision, flags);
    if (verb === "t") return "[" + [...value].map((byte) => "%!t(uint8=" + byte.toString() + ")").join(" ") + "]";
    return formatComposite([...value], verb, width, precision, flags, context);
  }
  if (Array.isArray(value) || value instanceof Map || isCompositeRecord(value, context)) {
    return formatComposite(value, verb, width, precision, flags, context);
  }
  if (verb === "v") return padString(formatGoValue(value, context), width, flags.left);
  if (context.typeOf(value) === "complex128" && context.complexParts) {
    const parts = context.complexParts(value);
    if (parts && ["b", "x", "X", "e", "E", "f", "F", "g", "G"].includes(verb)) {
      return formatComplex(verb, parts.real, parts.imaginary, width, precision, flags);
    }
  }
  if (verb === "s") {
    if (context.typeOf(value) !== "string" && context.typeOf(value) !== "time.Duration") return formatMismatch(verb, value, width, precision, flags, context);
    return padString(truncateString(context.formatValue(value), precision), width, flags.left);
  }
  if (verb === "q") {
    if (context.typeOf(value) === "string") {
      const bytes = context.stringBytes?.(value);
      const formatted = bytes ? formatQuotedBytes(bytes, flags) : formatQuotedString(truncateString(context.formatValue(value), precision), flags);
      return padString(formatted, width, flags.left);
    }
    if (context.typeOf(value) === "time.Duration") {
      return padString(formatQuotedString(truncateString(context.formatValue(value), precision), flags), width, flags.left);
    }
    if (isIntegerArgument(value, context)) {
      return padString(formatQuotedRune(integerToRune(toBigInt(value, context)), flags), width, flags.left);
    }
    return formatMismatch(verb, value, width, precision, flags, context);
  }
  if (verb === "t") {
    return typeof value === "boolean" ? padString(String(value), width, flags.left) : formatMismatch(verb, value, width, precision, flags, context);
  }
  if ((verb === "x" || verb === "X") && context.typeOf(value) === "string") {
    return formatHexBytes(context.stringBytes?.(value) ?? Buffer.from(context.formatValue(value)), verb, width, precision, flags);
  }
  if (verb === "b" && context.typeOf(value) === "float64" && typeof Number(value) === "number") {
    return formatFloatBinary(Number(value), width, flags);
  }
  if ((verb === "x" || verb === "X") && context.typeOf(value) === "float64" && typeof Number(value) === "number") {
    return formatFloatHex(Number(value), verb, precision, width, flags);
  }
  if (["b", "c", "d", "o", "O", "x", "X", "U"].includes(verb)) {
    if (!isIntegerArgument(value, context)) return formatMismatch(verb, value, width, precision, flags, context);
    return formatInteger(verb, value, width, precision, flags, context);
  }
  if (["e", "E", "f", "F", "g", "G"].includes(verb)) {
    if (context.typeOf(value) !== "float64" || typeof Number(value) !== "number") return formatMismatch(verb, value, width, precision, flags, context);
    return formatFloat(verb, Number(value), width, precision, flags);
  }
  return formatMismatch(verb, value, width, precision, flags, context);
}

function formatComplex(
  verb: string,
  real: number,
  imaginary: number,
  width: number | undefined,
  precision: number | undefined,
  flags: PrintfFlags,
): string {
  const imaginaryFlags = { ...flags, plus: true };
  const formatComponent = (value: number, componentFlags: PrintfFlags): string => {
    if (verb === "b") return formatFloatBinary(value, width, componentFlags);
    if (verb === "x" || verb === "X") return formatFloatHex(value, verb, precision, width, componentFlags);
    return formatFloat(verb, value, width, precision, componentFlags);
  };
  return `(${formatComponent(real, flags)}${formatComponent(imaginary, imaginaryFlags)}i)`;
}

function formatComposite(value: unknown, verb: string, width: number | undefined, precision: number | undefined, flags: PrintfFlags, context: GoPrintfContext): string {
  if (Array.isArray(value)) {
    return "[" + value.map((item) => formatArgument(verb, item, width, precision, flags, context)).join(" ") + "]";
  }
  const entries = mapEntries(value);
  return "map[" + entries.map(([key, item]) => `${formatArgument(verb, key, width, precision, flags, context)}:${formatArgument(verb, item, width, precision, flags, context)}`).join(" ") + "]";
}

function isCompositeRecord(value: unknown, context: GoPrintfContext): value is Record<string, unknown> {
  return isRecordLike(value) && !["complex128", "float64", "int", "int64", "string", "time.Duration", "time.Time", "uint8"].includes(context.typeOf(value));
}

function mapEntries(value: unknown): Array<readonly [unknown, unknown]> {
  if (value instanceof Map) {
    return [...value.entries()].sort(([left], [right]) => compareUtf8(String(left), String(right)));
  }
  if (isRecordLike(value)) {
    return Object.keys(value).sort(compareUtf8).map((key) => [key, value[key]] as const);
  }
  return [];
}

function formatInteger(verb: string, value: unknown, width: number | undefined, precision: number | undefined, flags: PrintfFlags, context: GoPrintfContext): string {
  const integer = toBigInt(value, context);
  const negative = integer < 0n;
  const absolute = negative ? -integer : integer;
  let digits: string;
  let prefix = "";
  if (verb === "c") {
    return padString(integerToRune(integer), width, flags.left);
  }
  if (verb === "U") {
    const unsigned = integer < 0n ? (1n << 64n) + integer : integer;
    digits = unsigned.toString(16).toUpperCase().padStart(4, "0");
    const codePoint = "U+" + digits;
    const printable = integer >= 0n && integer <= 0x10ffffn && isGoPrintableRune(Number(integer));
    const rendered = flags.alternate && printable ? codePoint + " " + quoteGoRune(String.fromCodePoint(Number(integer)), flags.plus) : codePoint;
    return padString(rendered, width, flags.left);
  }
  const radix = verb === "b" ? 2 : verb === "o" || verb === "O" ? 8 : verb === "x" || verb === "X" ? 16 : 10;
  digits = absolute.toString(radix);
  if (verb === "X") digits = digits.toUpperCase();
  if (precision !== undefined) digits = digits.padStart(precision, "0");
  if (verb === "O") {
    prefix = "0o";
    if (flags.alternate && digits !== "" && !digits.startsWith("0")) digits = "0" + digits;
  } else if (flags.alternate) {
    if (verb === "b") prefix = "0b";
    else if (verb === "o") prefix = digits === "" || digits.startsWith("0") ? "" : "0";
    else if (verb === "x") prefix = "0x";
    else if (verb === "X") prefix = "0X";
  }
  const sign = negative ? "-" : flags.plus ? "+" : flags.space ? " " : "";
  const zeroPadding = flags.zero && !flags.left && precision === undefined && width !== undefined
    ? Math.max(0, width - sign.length - digits.length)
    : 0;
  const rendered = sign + prefix + "0".repeat(zeroPadding) + digits;
  return width === undefined || flags.zero ? rendered : padString(rendered, width, flags.left);
}

function formatFloatBinary(value: number, width: number | undefined, flags: PrintfFlags): string {
  if (Number.isNaN(value) || !Number.isFinite(value)) {
    return padString(formatSpecialFloat(value, flags), width, flags.left);
  }
  const parts = float64Parts(Math.abs(value));
  const mantissa = parts.exponentBits === 0 ? parts.fraction : (1n << 52n) | parts.fraction;
  const exponent = parts.exponentBits === 0 ? -1074 : parts.exponentBits - 1023 - 52;
  const negative = value < 0 || Object.is(value, -0);
  const sign = negative ? "-" : flags.plus ? "+" : flags.space ? " " : "";
  const body = mantissa.toString() + "p" + (exponent >= 0 ? "+" : "") + exponent.toString();
  return padNumericString(sign, body, width, flags);
}

function formatFloatHex(value: number, verb: "x" | "X", precision: number | undefined, width: number | undefined, flags: PrintfFlags): string {
  if (Number.isNaN(value) || !Number.isFinite(value)) {
    return padString(formatSpecialFloat(value, flags), width, flags.left);
  }
  const negative = value < 0 || Object.is(value, -0);
  if (value === 0) {
    const zeroPrecision = precision ?? (flags.alternate && verb === "x" ? 4 : 0);
    const prefix = verb === "X" ? "0X" : "0x";
    const fraction = zeroPrecision === 0 ? flags.alternate ? "." : "" : "." + "0".repeat(safeWidth(zeroPrecision));
    const sign = negative ? "-" : flags.plus ? "+" : flags.space ? " " : "";
    const exponent = verb === "X" ? "P+00" : "p+00";
    return padFloatHex(sign, prefix + "0" + fraction + exponent, width, flags);
  }
  const parts = float64Parts(Math.abs(value));
  let exponent = parts.exponentBits === 0 ? -1022 : parts.exponentBits - 1023;
  let fraction = parts.fraction;
  let leading = "1";

  if (parts.exponentBits === 0 && fraction !== 0n) {
    let highestBit = 51;
    while (highestBit > 0 && (fraction & (1n << BigInt(highestBit))) === 0n) highestBit -= 1;
    const shift = 52 - highestBit;
    const normalized = fraction << BigInt(shift);
    exponent -= shift;
    fraction = normalized & ((1n << 52n) - 1n);
  } else if (parts.exponentBits === 0) {
    leading = "0";
  }

  const requestedPrecision = precision;
  let hexFraction = fraction.toString(16).padStart(13, "0");
  if (requestedPrecision === undefined) {
    hexFraction = hexFraction.replace(/0+$/u, "");
  } else if (requestedPrecision < 13) {
    const retainedBits = requestedPrecision * 4;
    const discardedBits = 52 - retainedBits;
    if (discardedBits > 0) {
      const divisor = 1n << BigInt(discardedBits);
      let retained = fraction / divisor;
      const discarded = fraction % divisor;
      const halfway = divisor / 2n;
      if (discarded > halfway || (discarded === halfway && retained % 2n === 1n)) retained += 1n;
      if (retained >= (1n << BigInt(retainedBits)) && retainedBits > 0) {
        exponent += 1;
        retained = 0n;
      }
      if (retainedBits === 0 && retained > 0n) {
        exponent += 1;
        leading = "1";
        retained = 0n;
      }
      hexFraction = retained.toString(16).padStart(requestedPrecision, "0");
    }
  }

  if (requestedPrecision !== undefined) {
    if (hexFraction.length > requestedPrecision) hexFraction = hexFraction.slice(0, requestedPrecision);
    else hexFraction = hexFraction.padEnd(requestedPrecision, "0");
  }
  if (requestedPrecision === 0) hexFraction = "";
  if (precision === undefined && flags.alternate && verb === "x" && hexFraction.length < 4) hexFraction = hexFraction.padEnd(4, "0");
  const exponentSign = exponent >= 0 ? "+" : "-";
  const exponentDigits = Math.abs(exponent).toString().padStart(2, "0");
  const sign = negative ? "-" : flags.plus ? "+" : flags.space ? " " : "";
  const radix = verb === "X" ? "0X" : "0x";
  const body = leading + (hexFraction === "" ? flags.alternate ? "." : "" : "." + hexFraction) + "p" + exponentSign + exponentDigits;
  return padFloatHex(sign, radix + (verb === "X" ? body.toUpperCase() : body), width, flags);
}

function formatSpecialFloat(value: number, flags: PrintfFlags): string {
  const isNaN = Number.isNaN(value);
  const sign = value < 0 ? "-" : flags.plus ? "+" : flags.space ? " " : isNaN ? "" : "+";
  return sign + (isNaN ? "NaN" : "Inf");
}

function padNumericString(sign: string, body: string, width: number | undefined, flags: PrintfFlags): string {
  const padding = width === undefined ? 0 : Math.max(0, width - [...sign + body].length);
  if (flags.left) return sign + body + " ".repeat(padding);
  if (flags.zero && padding > 0) return sign + "0".repeat(padding) + body;
  return " ".repeat(padding) + sign + body;
}

function padFloatHex(sign: string, body: string, width: number | undefined, flags: PrintfFlags): string {
  const padding = width === undefined ? 0 : Math.max(0, width - [...sign + body].length);
  if (flags.left) return sign + body + " ".repeat(padding);
  if (flags.zero && padding > 0) return sign + body.slice(0, 1) + "0".repeat(padding) + body.slice(1);
  return " ".repeat(padding) + sign + body;
}

function float64Parts(value: number): { readonly exponentBits: number; readonly fraction: bigint } {
  const buffer = Buffer.allocUnsafe(8);
  buffer.writeDoubleBE(value);
  const bits = buffer.readBigUInt64BE();
  return {
    exponentBits: Number((bits >> 52n) & 0x7ffn),
    fraction: bits & ((1n << 52n) - 1n),
  };
}

function formatHexBytes(value: Buffer, verb: string, width: number | undefined, precision: number | undefined, flags: PrintfFlags): string {
  const bytes = precision === undefined ? [...value] : [...value].slice(0, precision);
  const hexDigits = bytes.map((byte) => (verb === "X" ? byte.toString(16).toUpperCase() : byte.toString(16)).padStart(2, "0"));
  let rendered = flags.space ? hexDigits.join(" ") : hexDigits.join("");
  if (flags.alternate) {
    const prefix = verb === "X" ? "0X" : "0x";
    rendered = flags.space ? hexDigits.map((digit) => prefix + digit).join(" ") : prefix + rendered;
  }
  const padding = width === undefined ? 0 : Math.max(0, width - rendered.length);
  if (flags.left) return rendered + " ".repeat(padding);
  if (flags.zero && padding > 0) {
    if (flags.alternate && !flags.space && rendered.length > 1) return rendered[0] + "0".repeat(padding) + rendered.slice(1);
    return "0".repeat(padding) + rendered;
  }
  return " ".repeat(padding) + rendered;
}

function formatFloat(verb: string, value: number, width: number | undefined, precision: number | undefined, flags: PrintfFlags): string {
  const digitsAfterDecimal = precision ?? 6;
  const special = !Number.isFinite(value);
  const absolute = Math.abs(value);
  let digits: string;
  if (special) digits = Number.isNaN(value) ? "NaN" : "Inf";
  else if (verb === "f" || verb === "F") digits = formatFixedFloat(absolute, digitsAfterDecimal, flags.alternate);
  else if (verb === "e" || verb === "E") digits = formatExponentialFloat(absolute, digitsAfterDecimal, flags.alternate, verb === "E");
  else digits = formatGeneralFloat(absolute, precision, flags.alternate, verb === "G");
  const negative = value < 0 || Object.is(value, -0);
  const sign = negative ? "-" : special && !Number.isNaN(value) ? flags.plus ? "+" : flags.space ? " " : "+" : flags.plus ? "+" : flags.space ? " " : "";
  return padNumericString(sign, digits, width, { ...flags, zero: flags.zero && !special });
}

function formatFixedFloat(value: number, precision: number, alternate: boolean): string {
  const rounded = roundFloatAtDecimalScale(value, precision).toString().padStart(precision + 1, "0");
  if (precision === 0) return alternate ? rounded + "." : rounded;
  const point = rounded.length - precision;
  return rounded.slice(0, point) + "." + rounded.slice(point);
}

function formatExponentialFloat(value: number, precision: number, alternate: boolean, uppercase: boolean): string {
  const rounded = roundFloatToSignificant(value, precision + 1);
  const fraction = rounded.digits.slice(1);
  const mantissa = rounded.digits[0] + (fraction.length > 0 ? "." + fraction : alternate ? "." : "");
  return mantissa + formatDecimalExponent(rounded.exponent, uppercase);
}

function formatGeneralFloat(value: number, precision: number | undefined, alternate: boolean, uppercase: boolean): string {
  let digits: string;
  let exponent: number;
  if (precision === undefined) {
    const shortest = value === 0 ? { digits: "0", exponent: 0 } : shortestDecimal(value);
    digits = alternate ? shortest.digits.padEnd(Math.max(6, shortest.digits.length), "0") : shortest.digits;
    exponent = shortest.exponent;
  } else {
    const rounded = roundFloatToSignificant(value, precision === 0 ? 1 : precision);
    digits = rounded.digits;
    exponent = rounded.exponent;
    if (!alternate) digits = digits.replace(/0+$/u, "") || "0";
  }

  const significantDigits = precision === undefined ? 6 : precision === 0 ? 1 : precision;
  const useExponent = exponent < -4 || exponent >= significantDigits;
  if (useExponent) {
    const mantissa = digits[0] + (digits.length > 1 ? "." + digits.slice(1) : alternate ? "." : "");
    return mantissa + formatDecimalExponent(exponent, uppercase);
  }
  return formatFixedFromSignificantDigits(digits, exponent, alternate);
}

function formatFixedFromSignificantDigits(digits: string, exponent: number, alternate: boolean): string {
  const point = exponent + 1;
  if (point <= 0) return "0." + "0".repeat(-point) + digits;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length) + (alternate ? "." : "");
  return digits.slice(0, point) + "." + digits.slice(point);
}

function formatDecimalExponent(exponent: number, uppercase: boolean): string {
  const sign = exponent >= 0 ? "+" : "-";
  return (uppercase ? "E" : "e") + sign + Math.abs(exponent).toString().padStart(2, "0");
}

function shortestDecimal(value: number): { readonly digits: string; readonly exponent: number } {
  const [mantissa = "0", exponentText = "0"] = value.toExponential().toLowerCase().split("e");
  const digits = mantissa.replace(".", "").replace(/^0+/u, "").replace(/0+$/u, "") || "0";
  return { digits, exponent: Number(exponentText) };
}

function roundFloatToSignificant(value: number, precision: number): { readonly digits: string; readonly exponent: number } {
  let exponent = decimalExponent(value);
  const scale = precision - 1 - exponent;
  let digits = roundFloatAtDecimalScale(value, scale).toString();
  if (digits.length > precision) {
    exponent += digits.length - precision;
    digits = digits.slice(0, precision);
  } else {
    digits = digits.padStart(precision, "0");
  }
  return { digits, exponent };
}

function decimalExponent(value: number): number {
  if (value === 0) return 0;
  const parts = float64Parts(value);
  const exponent2 = parts.exponentBits === 0 ? -1074 : parts.exponentBits - 1023 - 52;
  let numerator = parts.exponentBits === 0 ? parts.fraction : (1n << 52n) | parts.fraction;
  let denominator = 1n;
  if (exponent2 >= 0) numerator <<= BigInt(exponent2);
  else denominator <<= BigInt(-exponent2);

  let exponent10 = Math.floor(Math.log10(value));
  while (compareFloatRatioWithPowerOfTen(numerator, denominator, exponent10) < 0) exponent10 -= 1;
  while (compareFloatRatioWithPowerOfTen(numerator, denominator, exponent10 + 1) >= 0) exponent10 += 1;
  return exponent10;
}

function compareFloatRatioWithPowerOfTen(numerator: bigint, denominator: bigint, exponent: number): number {
  if (exponent >= 0) {
    const threshold = denominator * (10n ** BigInt(exponent));
    return numerator < threshold ? -1 : numerator > threshold ? 1 : 0;
  }
  const scaledNumerator = numerator * (10n ** BigInt(-exponent));
  return scaledNumerator < denominator ? -1 : scaledNumerator > denominator ? 1 : 0;
}

function roundFloatAtDecimalScale(value: number, scale: number): bigint {
  if (value === 0) return 0n;
  const parts = float64Parts(value);
  const exponent2 = parts.exponentBits === 0 ? -1074 : parts.exponentBits - 1023 - 52;
  let numerator = parts.exponentBits === 0 ? parts.fraction : (1n << 52n) | parts.fraction;
  let denominator = 1n;
  if (exponent2 >= 0) numerator <<= BigInt(exponent2);
  else denominator <<= BigInt(-exponent2);
  if (scale >= 0) numerator *= 10n ** BigInt(scale);
  else denominator *= 10n ** BigInt(-scale);

  const rounded = numerator / denominator;
  const remainder = numerator % denominator;
  const comparison = remainder * 2n - denominator;
  return comparison > 0n || (comparison === 0n && rounded % 2n === 1n) ? rounded + 1n : rounded;
}

function formatGoValue(value: unknown, context: GoPrintfContext): string {
  if (value === null || value === undefined) return "<nil>";
  if (context.typeOf(value) === "float64") return formatGoFloatValue(Number(value));
  return context.formatValue(value);
}

function formatGoSyntaxValue(value: unknown, context: GoPrintfContext): string {
  if (context.typeOf(value) === "string") {
    const bytes = context.stringBytes?.(value);
    return bytes ? formatQuotedBytes(bytes, defaultPrintfFlags) : quoteGoString(context.formatValue(value), false);
  }
  if (value === null || value === undefined) return "<nil>";
  if (context.typeOf(value) === "time.Duration") return toBigInt(value, context).toString();
  if (context.typeOf(value) === "uint8") return "0x" + toBigInt(value, context).toString(16);
  if (context.typeOf(value) === "float64") return formatGoFloatValue(Number(value));
  if (context.typeOf(value) === "int") return context.formatValue(value);
  if (context.typeOf(value) === "int64") return context.formatValue(value);
  if (Buffer.isBuffer(value)) return "[]byte{" + [...value].map((byte) => "0x" + byte.toString(16)).join(", ") + "}";
  if (Array.isArray(value)) return "[]" + context.typeOf(value).slice(2) + "{" + value.map((item) => formatGoSyntaxValue(item, context)).join(", ") + "}";
  if (value instanceof Map) {
    const entries = [...value.entries()].sort(([left], [right]) => compareUtf8(String(left), String(right)));
    return "map[string]interface {}{" + entries.map(([key, item]) => quoteGoString(String(key), false) + ":" + formatGoSyntaxValue(item, context)).join(", ") + "}";
  }
  if (isRecordLike(value)) {
    return "map[string]interface {}{" + Object.keys(value).sort(compareUtf8).map((key) => quoteGoString(key, false) + ":" + formatGoSyntaxValue(value[key], context)).join(", ") + "}";
  }
  return context.formatValue(value);
}

function quoteGoString(value: string, asciiOnly: boolean): string {
  let quoted = '"';
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (character === "\\") quoted += "\\\\";
    else if (character === '"') quoted += '\\"';
    else if (codePoint === 7) quoted += "\\a";
    else if (character === "\b") quoted += "\\b";
    else if (character === "\f") quoted += "\\f";
    else if (character === "\n") quoted += "\\n";
    else if (character === "\r") quoted += "\\r";
    else if (character === "\t") quoted += "\\t";
    else if (character === "\v") quoted += "\\v";
    else if (codePoint < 0x20 || codePoint === 0x7f) quoted += "\\x" + codePoint.toString(16).padStart(2, "0");
    else if (asciiOnly && codePoint > 0x7e) quoted += goUnicodeEscape(codePoint);
    else if (!isGoPrintableRune(codePoint)) quoted += goUnicodeEscape(codePoint);
    else quoted += character;
  }
  return quoted + '"';
}

function formatQuotedString(value: string, flags: PrintfFlags): string {
  if (flags.alternate && !/[\u0000-\u001f\u007f]/u.test(value) && !value.includes(String.fromCharCode(96))) {
    const delimiter = String.fromCharCode(96);
    return delimiter + value + delimiter;
  }
  return quoteGoString(value, flags.plus);
}

function quoteGoRune(value: string, asciiOnly = false): string {
  let quoted = "'";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (character === "\\") quoted += "\\\\";
    else if (character === "'") quoted += "\\'";
    else if (codePoint === 7) quoted += "\\a";
    else if (character === "\b") quoted += "\\b";
    else if (character === "\f") quoted += "\\f";
    else if (character === "\n") quoted += "\\n";
    else if (character === "\r") quoted += "\\r";
    else if (character === "\t") quoted += "\\t";
    else if (character === "\v") quoted += "\\v";
    else if (codePoint < 0x20 || codePoint === 0x7f) quoted += "\\x" + codePoint.toString(16).padStart(2, "0");
    else if (asciiOnly && codePoint > 0x7e) quoted += goUnicodeEscape(codePoint);
    else if (!isGoPrintableRune(codePoint)) quoted += goUnicodeEscape(codePoint);
    else quoted += character;
  }
  return quoted + "'";
}

function formatQuotedRune(value: string, flags: PrintfFlags): string {
  return quoteGoRune(value, flags.plus);
}

function integerToRune(value: bigint): string {
  return value >= 0n && value <= 0x10ffffn && !(value >= 0xd800n && value <= 0xdfffn)
    ? String.fromCodePoint(Number(value))
    : "�";
}

function isGoPrintableRune(codePoint: number): boolean {
  if (codePoint === 0x20) return true;
  const character = String.fromCodePoint(codePoint);
  return isGoUnicode17Letter(character) || isGoUnicode17Mark(character) || isGoUnicode17Number(character) ||
    isGoUnicode17Punctuation(character) || isGoUnicode17Symbol(character);
}

function formatQuotedBytes(value: Buffer, flags: PrintfFlags): string {
  let output = '"';
  let index = 0;
  while (index < value.length) {
    const first = value[index] ?? 0;
    if (first < 0x80) {
      output += quoteGoString(String.fromCharCode(first), flags.plus).slice(1, -1);
      index += 1;
      continue;
    }
    const length = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
    const candidate = length > 0 ? value.subarray(index, index + length) : Buffer.alloc(0);
    let decoded = "";
    try {
      if (candidate.length === length) decoded = new TextDecoder("utf-8", { fatal: true }).decode(candidate);
    } catch {
      decoded = "";
    }
    if (decoded !== "" && Buffer.from(decoded, "utf8").equals(candidate)) {
      output += quoteGoString(decoded, flags.plus).slice(1, -1);
      index += length;
    } else {
      output += "\\x" + first.toString(16).padStart(2, "0");
      index += 1;
    }
  }
  return output + '"';
}

function goUnicodeEscape(codePoint: number): string {
  if (codePoint <= 0xffff) return "\\u" + codePoint.toString(16).padStart(4, "0");
  return "\\U" + codePoint.toString(16).padStart(8, "0");
}

function formatMismatch(verb: string, value: unknown, width: number | undefined, precision: number | undefined, flags: PrintfFlags, context: GoPrintfContext): string {
  if (context.typeOf(value) === "<nil>") return "%!" + verb + "(<nil>)";
  if (verb === "s" && isIntegerArgument(value, context)) {
    return "%!" + verb + "(" + context.typeOf(value) + "=" + formatInteger("d", value, width, precision, flags, context) + ")";
  }
  let rendered = truncateString(formatGoValue(value, context), precision);
  if (width !== undefined) {
    const padding = Math.max(0, width - [...rendered].length);
    if (padding > 0) rendered = flags.left ? rendered + " ".repeat(padding) : (flags.zero ? "0" : " ").repeat(padding) + rendered;
  }
  return "%!" + verb + "(" + context.typeOf(value) + "=" + rendered + ")";
}

function truncateString(value: string, precision: number | undefined): string {
  return precision === undefined ? value : [...value].slice(0, precision).join("");
}

function padString(value: string, width: number | undefined, left: boolean): string {
  if (width === undefined) return value;
  const padding = Math.max(0, width - [...value].length);
  return left ? value + " ".repeat(padding) : " ".repeat(padding) + value;
}

function toBigInt(value: unknown, context?: GoPrintfContext): bigint {
  if (typeof value === "bigint") return value;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.value === "bigint") return record.value;
    if (typeof record.nanoseconds === "bigint") return record.nanoseconds;
    if (context?.typeOf(value) === "int64" || context?.typeOf(value) === "time.Duration") return BigInt(Math.trunc(Number(value)));
  }
  return BigInt(Math.trunc(Number(value)));
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Map) && !Buffer.isBuffer(value) && !(value instanceof Date) && !(value instanceof Number);
}
