import { formatGoFloat, type GoFloatFormat } from "./go-float.js";
import { canBackquote, quoteGoRune, quoteGoString } from "./go-quote.js";
import { bytesToGoString, goStringToBytes } from "./go-string.js";
import { GoTime } from "./time/go-time.js";
import { isGoUnicode17Printable } from "./go-unicode.js";
import {
  anyType, getItems, GoComplex, GoInteger, GoStruct, isUnsigned, sortedKeys, toBigInt, typeOf, type GoMap, type GoType,
} from "./go-values.js";

/** Go's fmt.Sprintf. */
export function formatGoText(format: string, args: readonly unknown[]): string {
  return new Printer().printFormat(format, args);
}

/** Go's fmt.Sprint, which puts spaces between arguments when neither side is a string. */
export function printGo(args: readonly unknown[]): string {
  return args.map((arg, index) => {
    const separator = index > 0 && typeof arg !== "string" && typeof args[index - 1] !== "string" ? " " : "";
    return separator + formatGoValue(arg);
  }).join("");
}

/** Go's fmt.Sprintln: spaces between all values, and a new line at the end. */
export function printGoLine(args: readonly unknown[]): string {
  return `${args.map(formatGoValue).join(" ")}\n`;
}

/** Formats a value like %v. */
export function formatGoValue(value: unknown): string {
  return typeof value === "string" ? value : new Printer().printValue(value, "v");
}

export function typeName(value: unknown): string {
  return typeOf(value)?.name ?? "<nil>";
}

const maxNumber = 1_000_000;

/** A port of the printer in Go's fmt package. */
class Printer {
  private output: string[] = [];
  private width: number | undefined;
  private precision: number | undefined;
  private minus = false;
  private plus = false;
  private sharp = false;
  private space = false;
  private zero = false;
  /** The flags + and # of the verb %v have a meaning of their own. */
  private plusV = false;
  private sharpV = false;
  /** Set while a wrong verb is reported, when String methods don't count. */
  private isReporting = false;

  printValue(value: unknown, verb: string): string {
    this.printArgument(value, verb);
    return this.output.join("");
  }

  printFormat(format: string, args: readonly unknown[]): string {
    const { output } = this;
    let argumentNumber = 0;
    let isReordered = false;
    let isGoodNumber = true;
    let index = 0;

    const readNumber = (): number | undefined => {
      const digits = /^\d*/u.exec(format.slice(index, index + 20))?.[0] ?? "";
      let value = 0;
      for (const digit of digits) {
        if (value > maxNumber) {
          index = format.length;
          return undefined;
        }
        value = value * 10 + Number(digit);
      }
      index += digits.length;
      return digits === "" ? undefined : value;
    };
    /** Reads an explicit argument number such as [2]. */
    const readArgumentNumber = (): boolean => {
      if (format[index] !== "[") return false;
      isReordered = true;
      const end = format.indexOf("]", index);
      if (end < 0 || format.length - index < 3) {
        isGoodNumber = false;
        index += 1;
        return false;
      }
      const digits = format.slice(index + 1, end);
      index = end + 1;
      const isNumber = /^\d{1,7}$/u.test(digits);
      const position = Number(digits) - 1;
      if (isNumber && position >= 0 && position < args.length) {
        argumentNumber = position;
        return true;
      }
      isGoodNumber = false;
      return isNumber;
    };
    /** Takes a width or precision from the arguments, for "*". */
    const takeNumber = (): number | undefined => {
      const value = args[argumentNumber];
      if (argumentNumber < args.length) argumentNumber += 1;
      const number = typeof value === "bigint" || value instanceof GoInteger ? toBigInt(value) : undefined;
      return number === undefined || number > maxNumber || number < -maxNumber ? undefined : Number(number);
    };

    while (index < format.length) {
      isGoodNumber = true;
      const start = format.indexOf("%", index);
      if (start < 0) {
        output.push(format.slice(index));
        break;
      }
      if (start > index) output.push(format.slice(index, start));
      index = start + 1;
      this.clearFlags();
      for (; "#0+- ".includes(format[index] ?? "."); index += 1) {
        if (format[index] === "#") this.sharp = true;
        else if (format[index] === "0") this.zero = true;
        else if (format[index] === "+") this.plus = true;
        else if (format[index] === "-") this.minus = true;
        else this.space = true;
      }

      let isAfterNumber = readArgumentNumber();
      if (format[index] === "*") {
        index += 1;
        this.width = takeNumber();
        if (this.width === undefined) output.push("%!(BADWIDTH)");
        else if (this.width < 0) {
          this.width = -this.width;
          this.minus = true;
          this.zero = false;
        }
        isAfterNumber = false;
      } else {
        this.width = readNumber();
        if (isAfterNumber && this.width !== undefined) isGoodNumber = false;
      }

      if (index + 1 < format.length && format[index] === ".") {
        index += 1;
        if (isAfterNumber) isGoodNumber = false;
        isAfterNumber = readArgumentNumber();
        if (format[index] === "*") {
          index += 1;
          const precision = takeNumber();
          this.precision = precision === undefined || precision < 0 ? undefined : precision;
          if (this.precision === undefined) output.push("%!(BADPREC)");
          isAfterNumber = false;
        } else this.precision = readNumber() ?? 0;
      }
      if (!isAfterNumber) readArgumentNumber();

      if (index >= format.length) {
        output.push("%!(NOVERB)");
        break;
      }
      const verb = String.fromCodePoint(format.codePointAt(index) ?? 0);
      index += verb.length;
      if (verb === "%") output.push("%");
      else if (!isGoodNumber) output.push(`%!${verb}(BADINDEX)`);
      else if (argumentNumber >= args.length) output.push(`%!${verb}(MISSING)`);
      else {
        if (verb === "v" || verb === "w") {
          this.sharpV = this.sharp;
          this.plusV = this.plus;
          this.sharp = false;
          this.plus = false;
        }
        this.printArgument(args[argumentNumber], verb);
        argumentNumber += 1;
      }
    }

    if (!isReordered && argumentNumber < args.length) {
      this.clearFlags();
      output.push("%!(EXTRA ");
      for (const [position, arg] of args.slice(argumentNumber).entries()) {
        if (position > 0) output.push(", ");
        if (arg === undefined || arg === null) output.push("<nil>");
        else {
          output.push(typeName(arg), "=");
          this.printArgument(arg, "v");
        }
      }
      output.push(")");
    }
    return output.join("");
  }

  private clearFlags(): void {
    this.width = undefined;
    this.precision = undefined;
    this.minus = false;
    this.plus = false;
    this.sharp = false;
    this.space = false;
    this.zero = false;
    this.plusV = false;
    this.sharpV = false;
  }

  private printArgument(value: unknown, verb: string): void {
    const type = typeOf(value);
    if (!type) {
      if (verb === "T" || verb === "v") this.pad("<nil>");
      else this.reportVerb(value, undefined, verb);
    } else if (verb === "T") this.printString(type.name, "s");
    else if (verb === "p") this.printPointer(value, type, verb);
    else this.print(value, type, verb, 0);
  }

  private print(value: unknown, type: GoType, verb: string, depth: number): void {
    if (!this.isReporting && this.printWithMethod(value, type, verb)) return;
    switch (type.kind) {
      case "bool":
        if (verb === "t" || verb === "v") this.pad(String(value));
        else this.reportVerb(value, type, verb);
        return;
      case "string":
        this.printString(value as string, verb);
        return;
      case "float64":
        this.printFloat(value as number, verb);
        return;
      case "complex128":
        this.printComplex(value as GoComplex, verb);
        return;
      case "slice":
        this.printSlice(value as unknown[] | Uint8Array, type, verb, depth);
        return;
      case "map":
        this.printMap(value as GoMap, type, verb, depth);
        return;
      case "struct":
        this.printStruct(value, type, verb, depth);
        return;
      case "ptr":
        if (depth > 0 || type.fields === undefined || type.isNil) this.printPointer(value, type, verb);
        else {
          this.output.push("&");
          this.printStruct(value, { ...type, name: type.name.slice(1) }, verb, depth);
        }
        return;
      case "func":
      case "interface":
        this.printPointer(value, type, verb);
        return;
      default:
        this.printInteger(value as bigint | GoInteger, verb);
    }
  }

  /** Prints types that have a text of their own. */
  private printWithMethod(value: unknown, type: GoType, verb: string): boolean {
    if (verb === "w") {
      this.reportVerb(value, type, verb);
      return true;
    }
    if (this.sharpV) {
      if (!(value instanceof GoTime)) return false;
      this.printString(value.toGoSyntax(), "s");
      return true;
    }
    if (!type.toText || !"vsxXq".includes(verb)) return false;
    this.printString(type.toText(value as never), verb);
    return true;
  }

  private printItem(value: unknown, type: GoType, verb: string, depth: number): void {
    const actual = type.kind === "interface" || type.kind === "ptr" ? typeOf(value) : type;
    if (actual) this.print(value, actual, verb, depth + 1);
    else this.output.push(this.sharpV ? `${type.name}(nil)` : "<nil>");
  }

  private printSlice(value: unknown[] | Uint8Array, type: GoType, verb: string, depth: number): void {
    const { output } = this;
    if (value instanceof Uint8Array) {
      if (verb === "s") return this.pad(this.truncate(bytesToGoString(value)));
      if (verb === "x" || verb === "X") return this.printHexadecimal(value, verb);
      if (verb === "q") return this.printQuoted(bytesToGoString(value));
    }
    const name = depth === 0 && value instanceof Uint8Array ? "[]byte" : type.name;
    if (this.sharpV && type.isNil) output.push(`${name}(nil)`);
    else {
      output.push(this.sharpV ? `${name}{` : "[");
      for (const [index, item] of getItems(value).entries()) {
        if (index > 0) output.push(this.sharpV ? ", " : " ");
        this.printItem(item, type.element ?? anyType, verb, depth);
      }
      output.push(this.sharpV ? "}" : "]");
    }
  }

  private printMap(value: GoMap, type: GoType, verb: string, depth: number): void {
    const { output } = this;
    if (this.sharpV && type.isNil) {
      output.push(`${type.name}(nil)`);
      return;
    }
    output.push(this.sharpV ? `${type.name}{` : "map[");
    for (const [index, key] of sortedKeys(value).entries()) {
      if (index > 0) output.push(this.sharpV ? ", " : " ");
      this.printString(key, verb);
      output.push(":");
      this.printItem(value[key], type.element ?? anyType, verb, depth);
    }
    output.push(this.sharpV ? "}" : "]");
  }

  private printStruct(value: unknown, type: GoType, verb: string, depth: number): void {
    const { output } = this;
    if (this.sharpV) output.push(type.name);
    output.push("{");
    const fields = value instanceof GoStruct ? value.fields : {};
    for (const [index, field] of (type.fields ?? []).entries()) {
      if (index > 0) output.push(this.sharpV ? ", " : " ");
      if (this.sharpV || this.plusV) output.push(field.name, ":");
      this.printItem(fields[field.name], field.type, verb, depth);
    }
    output.push("}");
  }

  /** Addresses mean nothing here, so they are all the same. */
  private printPointer(value: unknown, type: GoType, verb: string): void {
    if (!["map", "slice", "ptr", "func"].includes(type.kind) || !"vpbodxX".includes(verb)) this.reportVerb(value, type, verb);
    else if (type.isNil) this.pad(verb === "v" ? "<nil>" : "0x0");
    else this.pad("0xc000000000");
  }

  private reportVerb(value: unknown, type: GoType | undefined, verb: string): void {
    this.isReporting = true;
    this.output.push(`%!${verb}(`);
    if (type) {
      this.output.push(type.name, "=");
      this.print(value, type, "v", 0);
    } else this.output.push("<nil>");
    this.output.push(")");
    this.isReporting = false;
  }

  private printString(value: string, verb: string): void {
    if (verb === "v" && this.sharpV || verb === "q") this.printQuoted(value);
    else if (verb === "v" || verb === "s") this.pad(this.truncate(value));
    else if (verb === "x" || verb === "X") this.printHexadecimal(goStringToBytes(value), verb);
    else this.reportVerb(value, typeOf(value), verb);
  }

  private printQuoted(value: string): void {
    const text = this.truncate(value);
    this.pad(this.sharp && canBackquote(text) ? `\`${text}\`` : quoteGoString(text, this.plus));
  }

  private printHexadecimal(bytes: Uint8Array, verb: "x" | "X"): void {
    const count = Math.min(bytes.length, this.precision ?? Infinity);
    const prefix = this.sharp ? "0x" : "";
    const parts = Array.from(bytes.subarray(0, count), (byte) => byte.toString(16).padStart(2, "0"));
    const text = count === 0 ? "" : prefix + parts.join(this.space ? ` ${prefix}` : "");
    this.pad(verb === "X" ? text.toUpperCase() : text);
  }

  private printInteger(value: bigint | GoInteger, verb: string): void {
    const number = toBigInt(value);
    const isUnsignedValue = isUnsigned(value);
    switch (verb) {
      case "v": case "d":
        if (this.sharpV && isUnsignedValue) this.withSharp(true, () => { this.padInteger(number, 16, verb); });
        else this.padInteger(number, 10, verb);
        return;
      case "b": return this.padInteger(number, 2, verb);
      case "o": case "O": return this.padInteger(number, 8, verb);
      case "x": case "X": return this.padInteger(number, 16, verb);
      case "c": return this.pad(toCharacter(number));
      case "q": return this.pad(quoteGoRune(toCharacter(number).codePointAt(0) ?? 0, this.plus));
      case "U": return this.printCodePoint(BigInt.asUintN(64, number));
      default: this.reportVerb(value, typeOf(value), verb);
    }
  }

  private withSharp(sharp: boolean, action: () => void): void {
    const before = this.sharp;
    this.sharp = sharp;
    action();
    this.sharp = before;
  }

  private padInteger(value: bigint, base: number, verb: string): void {
    let digits = (value < 0n ? -value : value).toString(base);
    if (verb === "X") digits = digits.toUpperCase();
    const sign = value < 0n ? "-" : this.plus ? "+" : this.space ? " " : "";
    if (this.precision !== undefined) {
      if (this.precision === 0 && value === 0n) {
        this.output.push(" ".repeat(this.width ?? 0));
        return;
      }
      digits = digits.padStart(this.precision, "0");
    } else if (this.zero && !this.minus && this.width !== undefined) digits = digits.padStart(this.width - sign.length, "0");
    if (this.sharp) {
      if (base === 2) digits = `0b${digits}`;
      else if (base === 8 && !digits.startsWith("0")) digits = `0${digits}`;
      else if (base === 16) digits = (verb === "X" ? "0X" : "0x") + digits;
    }
    if (verb === "O") digits = `0o${digits}`;
    this.padWithSpaces(sign + digits);
  }

  private printCodePoint(value: bigint): void {
    const digits = value.toString(16).toUpperCase().padStart(Math.max(4, this.precision ?? 0), "0");
    const character = this.sharp && value <= 0x10ffffn ? String.fromCodePoint(Number(value)) : "";
    const isPrintable = character !== "" && !(value >= 0xd800n && value <= 0xdfffn) && isGoUnicode17Printable(character);
    this.padWithSpaces(`U+${digits}${isPrintable ? ` '${character}'` : ""}`);
  }

  private printFloat(value: number, verb: string): void {
    if (verb === "v") this.padFloat(value, "g", -1);
    else if (["b", "g", "G", "x", "X"].includes(verb)) this.padFloat(value, verb as GoFloatFormat, -1);
    else if (["f", "e", "E", "F"].includes(verb)) this.padFloat(value, verb === "F" ? "f" : verb as GoFloatFormat, 6);
    else this.reportVerb(value, typeOf(value), verb);
  }

  private printComplex(value: GoComplex, verb: string): void {
    if (!"vbgGxXfFeE".includes(verb)) {
      this.reportVerb(value, typeOf(value), verb);
      return;
    }
    const before = this.plus;
    this.output.push("(");
    this.printFloat(value.real, verb);
    this.plus = true;
    this.printFloat(value.imaginary, verb);
    this.output.push("i)");
    this.plus = before;
  }

  private padFloat(value: number, format: GoFloatFormat, defaultPrecision: number): void {
    const precision = this.precision ?? defaultPrecision;
    const text = formatGoFloat(value, format, precision).replace(/^\+/u, "");
    const isNegative = text.startsWith("-");
    let number = isNegative ? text.slice(1) : text;
    const sign = isNegative ? "-" : this.space && !this.plus ? " " : "+";
    if (!Number.isFinite(value)) {
      const showsSign = Number.isNaN(value) ? this.space || this.plus : isNegative || this.space || this.plus;
      this.padWithSpaces((showsSign ? sign : "") + (Number.isNaN(value) || showsSign ? number : `+${number}`));
      return;
    }
    if (this.sharp && format !== "b") number = this.keepZeros(number, format, precision);
    if (!this.plus && sign === "+") {
      this.pad(number);
      return;
    }
    if (this.zero && !this.minus && this.width !== undefined) number = number.padStart(this.width - 1, "0");
    this.pad(sign + number);
  }

  /** With the flag "#" a number keeps its decimal point and the zeros at its end. */
  private keepZeros(number: string, format: GoFloatFormat, precision: number): string {
    const isHexadecimal = format === "x" || format === "X";
    const start = number.search(isHexadecimal ? /p/iu : /e/iu);
    const tail = start < 0 ? "" : number.slice(start);
    let mantissa = start < 0 ? number : number.slice(0, start);
    let missing = ["g", "G", "x"].includes(format) ? precision === -1 ? 6 : precision : 0;
    missing -= mantissa.replace(".", "").replace(/^0+/u, "").length;
    if (!mantissa.includes(".")) {
      if (mantissa === "0") missing -= 1;
      mantissa += ".";
    }
    return mantissa + "0".repeat(Math.max(0, missing)) + tail;
  }

  /** The precision limits the number of characters. */
  private truncate(value: string): string {
    return this.precision === undefined || value.length <= this.precision ? value : Array.from(value).slice(0, this.precision).join("");
  }

  private pad(text: string): void {
    this.padWith(text, this.zero && !this.minus ? "0" : " ");
  }

  private padWithSpaces(text: string): void {
    this.padWith(text, " ");
  }

  private padWith(text: string, character: string): void {
    const missing = this.width === undefined ? 0 : this.width - Array.from(text).length;
    if (missing <= 0) this.output.push(text);
    else if (this.minus) this.output.push(text, " ".repeat(missing));
    else this.output.push(character.repeat(missing), text);
  }
}

function toCharacter(value: bigint): string {
  const isValid = value >= 0n && value <= 0x10ffffn && !(value >= 0xd800n && value <= 0xdfffn);
  return isValid ? String.fromCodePoint(Number(value)) : "\ufffd";
}
