import { bytesToGoString, goStringToBytes } from "./go-string.js";
import { isGoUnicode17Printable } from "./go-unicode.js";

const shortEscapes: ReadonlyMap<string, string> = new Map([
  ["\u0007", "\\a"], ["\b", "\\b"], ["\f", "\\f"], ["\n", "\\n"], ["\r", "\\r"], ["\t", "\\t"], ["\v", "\\v"],
]);
const escapedBytes: Readonly<Record<string, number>> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92 };

/** Quotes text like Go's strconv.Quote, or like QuoteToASCII. */
export function quoteGoString(value: string, asciiOnly = false): string {
  let output = '"';
  for (const character of value) output += escapeCharacter(character, '"', asciiOnly);
  return `${output}"`;
}

/** Quotes a character like Go's strconv.QuoteRune, or like QuoteRuneToASCII. */
export function quoteGoRune(codePoint: number, asciiOnly = false): string {
  const isValid = codePoint >= 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
  return `'${escapeCharacter(String.fromCodePoint(isValid ? codePoint : 0xfffd), "'", asciiOnly)}'`;
}

/** Quotes text in errors of Go's time package, which escapes each byte of other alphabets. */
export function quoteGoTimeText(value: string): string {
  const escaped = value.replace(/["\\]/gu, "\\$&").replace(/[^ -\x7f]/gu, (character) =>
    Array.from(goStringToBytes(character), (byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join(""));
  return `"${escaped}"`;
}

/** Tells whether Go can write the text between backquotes. */
export function canBackquote(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return !/[\0-\x08\x0a-\x1f`\x7f\ufeff\udc80-\udcff]/u.test(value);
}

/** Reads a string literal with its quotes, like Go's strconv.Unquote. */
export function unquoteGoString(source: string): string {
  if (source.startsWith("`")) return source.slice(1, -1).replaceAll("\r", "");
  const text = source.slice(1, -1);
  if (!text.includes("\\")) return text;
  let hasBytes = false;
  let output = "";
  for (let index = 0; index < text.length;) {
    if (text[index] !== "\\") {
      const next = text.indexOf("\\", index);
      output += text.slice(index, next < 0 ? undefined : next);
      index = next < 0 ? text.length : next;
      continue;
    }
    const { value, isByte, end } = readEscape(text, index, '"');
    if (isByte && value >= 0x80) {
      hasBytes = true;
      output += String.fromCharCode(0xdc00 + value);
    } else output += String.fromCodePoint(value);
    index = end;
  }
  // Escaped bytes may form a character together.
  return hasBytes ? bytesToGoString(goStringToBytes(output)) : output;
}

/** Reads a character literal with its quotes and returns the number of the character. */
export function unquoteGoRune(source: string): number {
  const text = source.slice(1);
  if (text.startsWith("'")) throw new Error("invalid syntax");
  let value: number;
  let end: number;
  if (text.startsWith("\\")) ({ value, end } = readEscape(text, 0, "'"));
  else {
    value = text.codePointAt(0) ?? 0xfffd;
    end = value > 0xffff ? 2 : 1;
    if (value >= 0xdc80 && value <= 0xdcff) value = 0xfffd;
  }
  if (text.slice(end) !== "'") throw new Error(`malformed character constant: ${source}`);
  return value;
}

function readEscape(text: string, start: number, quote: string): { value: number; isByte: boolean; end: number } {
  const escape = text[start + 1] ?? "";
  const simple = escape === quote ? quote.charCodeAt(0) : Object.hasOwn(escapedBytes, escape) ? escapedBytes[escape] : undefined;
  if (simple !== undefined) return { value: simple, isByte: true, end: start + 2 };
  const octal = /^[0-7]{3}/u.exec(text.slice(start + 1, start + 4))?.[0];
  if (octal !== undefined) {
    const value = Number.parseInt(octal, 8);
    if (value <= 0xff) return { value, isByte: true, end: start + 4 };
  }
  const length = { x: 2, u: 4, U: 8 }[escape];
  if (length !== undefined) {
    const end = start + 2 + length;
    const digits = text.slice(start + 2, end);
    const value = Number.parseInt(digits, 16);
    const isValid = digits.length === length && /^[\da-fA-F]+$/u.test(digits) && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff);
    if (isValid) return { value, isByte: escape === "x", end };
  }
  throw new Error("invalid syntax");
}

function escapeCharacter(character: string, quote: string, asciiOnly: boolean): string {
  const code = character.codePointAt(0) ?? 0;
  if (character === quote || character === "\\") return `\\${character}`;
  if (code >= 0xdc80 && code <= 0xdcff) return `\\x${(code - 0xdc00).toString(16)}`;
  if (code >= 0xd800 && code <= 0xdfff) return "\ufffd";
  if (code < 0x80 ? code >= 0x20 && code !== 0x7f : !asciiOnly && isGoUnicode17Printable(character)) return character;
  const short = shortEscapes.get(character);
  if (short !== undefined) return short;
  if (code < 0x80) return `\\x${code.toString(16).padStart(2, "0")}`;
  return code < 0x10000 ? `\\u${code.toString(16).padStart(4, "0")}` : `\\U${code.toString(16).padStart(8, "0")}`;
}
