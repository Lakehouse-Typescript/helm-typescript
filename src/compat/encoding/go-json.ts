import { isRecord, setField } from "../../record.js";
import { compareUtf8 } from "../../string-order.js";

const rawJson = (JSON as unknown as { readonly rawJSON: (text: string) => unknown }).rawJSON;

/**
 * Writes JSON like Go's encoding/json: the characters `<`, `>` and `&` are escaped, and a bigint is
 * written as a whole number. Keys keep their order, so put them in the order that Go uses.
 */
export function encodeGoJson(value: unknown, indent?: number | string): string {
  return stringifyJson(value, indent).replace(/[<>&\u2028\u2029]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Puts the keys of all objects in a value in the order in which Go writes maps. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareUtf8(left, right)).map(([key, item]) => [key, sortKeys(item)]));
}

/** Writes JSON without these escapes. An invalid byte of a Go string becomes U+FFFD. */
export function stringifyJson(value: unknown, indent?: number | string): string {
  const text = JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? rawJson(item.toString()) : item, indent) ?? "null";
  return /\\ud[89a-f]/u.test(text) ? text.replace(/\\(?:ud[89a-f][\da-f]{2}|.)/gu, (escape) => escape.length > 2 ? "\\ufffd" : escape) : text;
}

/** A syntax error with Go's wording. The offset counts the bytes up to and including the wrong one. @internal */
export class GoJsonSyntaxError extends Error {
  constructor(message: string, readonly offset: number) {
    super(message);
    this.name = "GoJsonSyntaxError";
  }
}

/** Parses JSON, and describes wrong input the way Go does. */
export function parseGoJson(source: string): unknown {
  try {
    return replaceHalves(JSON.parse(source), source);
  } catch (error) {
    const bytes = Buffer.from(source);
    // Go adds a space at the end to find out whether the last value is complete.
    const end = scanJsonValue(isCutOff(bytes) ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes, 0);
    const rest = skipSpace(bytes, end);
    if (rest < bytes.length) throw invalidCharacter(bytes, rest, "after top-level value");
    throw error;
  }
}

function isCutOff(bytes: Uint8Array): boolean {
  try {
    scanJsonValue(bytes, 0);
    return false;
  } catch (error) {
    return error instanceof GoJsonSyntaxError && error.offset >= bytes.length;
  }
}

/** Parses the JSON value at the start of the input and ignores what follows, like Go's json.Decoder. */
export function parseGoJsonPrefix(bytes: Buffer): unknown {
  const text = bytes.toString("utf8", 0, scanGoJsonPrefix(bytes));
  return replaceHalves(JSON.parse(text), text);
}

/** Finds the end of the first JSON value of the input, or throws the error of Go's json.Decoder. */
export function scanGoJsonPrefix(bytes: Buffer): number {
  if (skipSpace(bytes, 0) === bytes.length) throw new Error("EOF");
  try {
    return scanJsonValue(bytes, 0);
  } catch (error) {
    throw error instanceof GoJsonSyntaxError && error.offset >= bytes.length && error.message.startsWith("unexpected end") ? new Error("unexpected EOF") : error;
  }
}

/** Refuses numbers that are too large. Go only does so after it has checked the types of all values. */
export function checkJsonNumbers(source: string): void {
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*/gu)) {
    if (!token.startsWith("\"") && !Number.isFinite(Number(token))) throw new Error(`json: cannot unmarshal number ${token} into Go value of type float64`);
  }
}

/** Replaces the halves of characters that need two, as in "\ud800", which JavaScript keeps. */
function replaceHalves(value: unknown, source: string): unknown {
  if (!/\\u[dD][89a-fA-F]/u.test(source)) return value;
  const replace = (item: unknown): unknown => {
    if (typeof item === "string") return item.toWellFormed();
    if (Array.isArray(item)) return item.map(replace);
    if (!isRecord(item)) return item;
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(item)) setField(result, key.toWellFormed(), replace(child));
    return result;
  };
  return replace(value);
}

const literals: Readonly<Record<string, string>> = { t: "true", f: "false", n: "null" };
const maximumDepth = 10_000;

/** Finds the end of the JSON value that starts at or after an offset, or throws Go's syntax error. */
export function scanJsonValue(bytes: Uint8Array, start: number): number {
  const containers: ("{" | "[")[] = [];
  let offset = skipSpace(bytes, start);

  const readKey = (): void => {
    if (bytes[offset] !== 0x22) throw invalidCharacter(bytes, offset, "looking for beginning of object key string");
    offset = skipSpace(bytes, scanString(bytes, offset));
    if (bytes[offset] !== 0x3a) throw invalidCharacter(bytes, offset, "after object key");
    offset = skipSpace(bytes, offset + 1);
  };

  while (true) {
    const character = String.fromCharCode(bytes[offset] ?? 0);
    if (character === "{" || character === "[") {
      if (containers.push(character) > maximumDepth) throw invalidCharacter(bytes, offset, "exceeded max depth");
      offset = skipSpace(bytes, offset + 1);
      if (bytes[offset] !== (character === "{" ? 0x7d : 0x5d)) {
        if (character === "{") readKey();
        continue;
      }
      offset += 1;
      containers.pop();
    } else if (character === "\"") offset = scanString(bytes, offset);
    else if (character === "-" || character >= "0" && character <= "9") offset = scanNumber(bytes, offset);
    else {
      const literal = literals[character];
      if (literal === undefined) throw invalidCharacter(bytes, offset, "looking for beginning of value");
      for (let index = 1; index < literal.length; index += 1) {
        const expected = literal.charAt(index);
        if (bytes[offset + index] !== expected.charCodeAt(0)) {
          throw invalidCharacter(bytes, offset + index, `in literal ${literal} (expecting '${expected}')`);
        }
      }
      offset += literal.length;
    }

    while (true) {
      const container = containers.at(-1);
      if (container === undefined) return offset;
      offset = skipSpace(bytes, offset);
      const next = bytes[offset];
      if (next === 0x2c) {
        offset = skipSpace(bytes, offset + 1);
        if (container === "{") readKey();
        break;
      }
      if (next !== (container === "{" ? 0x7d : 0x5d)) {
        throw invalidCharacter(bytes, offset, container === "{" ? "after object key:value pair" : "after array element");
      }
      containers.pop();
      offset += 1;
    }
  }
}

export function skipSpace(bytes: Uint8Array, start: number): number {
  let offset = start;
  while (bytes[offset] === 0x20 || bytes[offset] === 0x0a || bytes[offset] === 0x0d || bytes[offset] === 0x09) offset += 1;
  return offset;
}

function scanString(bytes: Uint8Array, start: number): number {
  for (let offset = start + 1; ; offset += 1) {
    const byte = bytes[offset];
    if (byte === 0x22) return offset + 1;
    if (byte === undefined || byte < 0x20) throw invalidCharacter(bytes, offset, "in string literal");
    if (byte !== 0x5c) continue;
    offset += 1;
    if (bytes[offset] !== 0x75) {
      if (!"bfnrt\\/\"".includes(String.fromCharCode(bytes[offset] ?? 0))) throw invalidCharacter(bytes, offset, "in string escape code");
      continue;
    }
    for (let digit = 0; digit < 4; digit += 1) {
      offset += 1;
      if (!/^[\da-fA-F]$/u.test(String.fromCharCode(bytes[offset] ?? 0))) throw invalidCharacter(bytes, offset, "in \\u hexadecimal character escape");
    }
  }
}

function scanNumber(bytes: Uint8Array, start: number): number {
  let offset = start;
  const isDigit = (): boolean => (bytes[offset] ?? 0) >= 0x30 && (bytes[offset] ?? 0) <= 0x39;
  const readDigits = (context: string): void => {
    if (!isDigit()) throw invalidCharacter(bytes, offset, context);
    while (isDigit()) offset += 1;
  };

  if (bytes[offset] === 0x2d) offset += 1;
  if (bytes[offset] === 0x30) offset += 1;
  else readDigits("in numeric literal");
  if (bytes[offset] === 0x2e) {
    offset += 1;
    readDigits("after decimal point in numeric literal");
  }
  if (bytes[offset] === 0x65 || bytes[offset] === 0x45) {
    offset += 1;
    if (bytes[offset] === 0x2b || bytes[offset] === 0x2d) offset += 1;
    readDigits("in exponent of numeric literal");
  }
  return offset;
}

function invalidCharacter(bytes: Uint8Array, offset: number, context: string): GoJsonSyntaxError {
  const byte = bytes[offset];
  if (byte === undefined) return new GoJsonSyntaxError("unexpected end of JSON input", bytes.length);
  return new GoJsonSyntaxError(`invalid character ${quoteByte(byte)} ${context}`, offset + 1);
}

/** Quotes one byte as Go does, which reads a byte above 0x7f as the character with that number. */
function quoteByte(byte: number): string {
  if (byte === 0x27) return "'\\''";
  if (byte === 0x22) return "'\"'";
  const escape = { 0x07: "a", 0x08: "b", 0x09: "t", 0x0a: "n", 0x0b: "v", 0x0c: "f", 0x0d: "r", 0x5c: "\\" }[byte];
  if (escape !== undefined) return `'\\${escape}'`;
  if (byte < 0x20 || byte === 0x7f) return `'\\x${byte.toString(16).padStart(2, "0")}'`;
  if (byte >= 0x80 && byte <= 0xa0 || byte === 0xad) return `'\\u${byte.toString(16).padStart(4, "0")}'`;
  return `'${String.fromCharCode(byte)}'`;
}
