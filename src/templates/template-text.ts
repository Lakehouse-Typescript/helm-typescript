import { errorMessage } from "../compat/go-errors.js";
import { randomInt } from "node:crypto";
import path from "node:path";
import { capitalizeWords, separateWords, swapCase, toPascalCase, uncapitalizeWords } from "../compat/go-case.js";
import { decodeGoBase32, decodeGoBase64, encodeBase32 } from "../compat/encoding/go-encoding.js";
import { formatGoValue } from "../compat/go-format.js";
import { cleanGoPath, goBaseName } from "../compat/go-path.js";
import { quoteGoString } from "../compat/go-quote.js";
import { bytesToGoString, goStringLength, goStringToBytes, hasInvalidBytes, replaceInvalidBytes, sliceGoString, trimGoSpace } from "../compat/go-string.js";
import { isGoUnicode17Space, lowerGoUnicode17, upperGoUnicode17 } from "../compat/go-unicode.js";
import { getItems, isList, stringListType, stringMapType, typeOf, withType, type GoList } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { checkSliceBounds, define, defineVariadic } from "./template-function.js";

/* The text functions of sprig. */

/** Formats a value the way that most text functions do. */
export function toText(value: unknown): string {
  return value instanceof Uint8Array ? bytesToGoString(value) : formatGoValue(value);
}

/** Turns every item into text and leaves out nil. A single value counts as a list with one item. */
export function toStringList(value: unknown): readonly string[] {
  if (value === null || value === undefined) return [];
  if (!isList(value)) return [toText(value)];
  if (typeOf(value)?.name === stringListType.name) return value as readonly string[];
  return getItems(value as GoList).filter((item) => item !== null && item !== undefined).map(toText);
}

export function createStringList(items: string[]): string[] {
  return withType(items, stringListType);
}

/** Runs a function on text that has one character for each byte. */
function onBytes(text: string, action: (bytes: string) => string): string {
  return bytesToGoString(Buffer.from(action(goStringToBytes(text).toString("latin1")), "latin1"));
}

/** Prepares two texts for a search. Incomplete characters can only be found among bytes. */
function toSearchable(text: string, part: string): readonly [string, string] {
  if (!hasInvalidBytes(part)) return [text, part];
  return [goStringToBytes(text).toString("latin1"), goStringToBytes(part).toString("latin1")];
}

/** Splits like Go's strings.SplitN. A negative count means no limit. */
export function splitText(text: string, separator: string, count = -1): string[] {
  if (count === 0) return [];
  if (hasInvalidBytes(separator)) {
    const parts = splitText(goStringToBytes(text).toString("latin1"), goStringToBytes(separator).toString("latin1"), count);
    return parts.map((part) => bytesToGoString(Buffer.from(part, "latin1")));
  }
  const parts = separator === "" ? Array.from(text) : text.split(separator);
  return count < 0 || parts.length <= count ? parts : [...parts.slice(0, count - 1), parts.slice(count - 1).join(separator)];
}

function replaceText(from: string, to: string, text: string): string {
  if (from !== "") {
    if (!text.includes(from) && !hasInvalidBytes(from)) return text;
    return splitText(text, from).join(to);
  }
  const characters = Array.from(text);
  return to + characters.map((character) => character + to).join("");
}

export function repeatText(text: string, count: number): string {
  if (count < 0) throw new Error("strings: negative Repeat count");
  return text.repeat(count);
}

function indent(count: number, text: string): string {
  const spaces = repeatText(" ", count);
  return spaces + text.replaceAll("\n", `\n${spaces}`);
}

function trimCharacters(characters: string, text: string): string {
  const unwanted = new Set(characters);
  const parts = Array.from(text);
  const start = parts.findIndex((part) => !unwanted.has(part));
  if (start < 0) return "";
  let end = parts.length;
  while (unwanted.has(parts[end - 1] ?? "")) end -= 1;
  return parts.slice(start, end).join("");
}

function abbreviate(text: string, start: number, width: number): string {
  if (text === "" || width < 4) return "";
  const length = goStringLength(text);
  if (length <= width) return text;
  let offset = Math.min(start, length);
  if (length - offset < width - 3) offset = length - (width - 3);
  if (offset <= 4) return `${sliceGoString(text, 0, width - 3)}...`;
  if (width < 7) return "";
  if (offset + width - 3 < length) return `...${abbreviate(sliceGoString(text, offset), 0, width - 3)}`;
  return `...${sliceGoString(text, length - (width - 3))}`;
}

function truncate(count: number, text: string): string {
  const length = goStringLength(text);
  if (count < 0) return length + count > 0 ? sliceGoString(text, length + count) : text;
  return length > count ? sliceGoString(text, 0, count) : text;
}

function getSubstring(start: number, end: number, text: string): string {
  const length = goStringLength(text);
  const first = Math.max(0, start);
  const last = start >= 0 && (end < 0 || end > length) ? length : end;
  checkSliceBounds(first, last, length);
  return sliceGoString(text, first, last);
}

/** Breaks lines at spaces, and long words too if asked to. The length counts bytes. */
function wrapText(text: string, length: number, separator: string, breaksWords: boolean): string {
  const width = Math.max(1, length);
  return onBytes(text, (bytes) => {
    const lineBreak = separator === "" ? "\n" : goStringToBytes(separator).toString("latin1");
    let output = "";
    let offset = 0;
    while (bytes.length - offset > width) {
      if (bytes[offset] === " ") {
        offset += 1;
        continue;
      }
      let end = bytes.lastIndexOf(" ", offset + width);
      let next = end + 1;
      if (end < offset) {
        end = breaksWords ? offset + width : bytes.indexOf(" ", offset + width);
        next = breaksWords ? end : end + 1;
        if (end < 0) break;
      }
      output += bytes.slice(offset, end) + lineBreak;
      offset = next;
    }
    return output + bytes.slice(offset);
  });
}

/** Two functions of the library look at single bytes and read each as a character. */
function getByteCharacters(text: string): string[] {
  return Array.from(goStringToBytes(text), (byte) => String.fromCodePoint(byte));
}

function removeSpaces(text: string): string {
  const characters = getByteCharacters(text);
  const kept = characters.filter((character) => !isGoUnicode17Space(character));
  return kept.length === characters.length ? text : kept.join("");
}

function getInitials(text: string): string {
  const characters = getByteCharacters(text);
  return characters.filter((character, index) => !isGoUnicode17Space(character) && (index === 0 || isGoUnicode17Space(characters[index - 1] ?? ""))).join("");
}

const digits = "0123456789";
const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const visibleCharacters = Array.from({ length: 95 }, (_, index) => String.fromCodePoint(32 + index)).join("");

function createRandomText(count: number, characters: string): string {
  return Array.from({ length: Math.max(0, count) }, () => characters[randomInt(characters.length)]).join("");
}

function shuffle(text: string): string {
  const characters = Array.from(replaceInvalidBytes(text));
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [characters[index], characters[other]] = [characters[other] ?? "", characters[index] ?? ""];
  }
  return characters.join("");
}

function splitToMap(text: string, separator: string, count?: number): object {
  return withType(Object.fromEntries(splitText(text, separator, count).map((part, index) => [`_${index}`, part])), stringMapType);
}

/** The functions for encoded text return the error as their result. */
function decode(text: string, decoder: (source: Buffer) => Buffer): string {
  try {
    return bytesToGoString(decoder(goStringToBytes(text)));
  } catch (error) {
    return errorMessage(error);
  }
}

function getExtension(text: string): string {
  const name = text.slice(text.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot);
}

function getDirectory(text: string): string {
  return cleanGoPath(text.slice(0, text.lastIndexOf("/") + 1));
}

const isPresent = (value: unknown): boolean => value !== null && value !== undefined;
const trimAll = define(["string", "string"], trimCharacters);
const base = define(["string"], goBaseName);
const clean = define(["string"], cleanGoPath);
const dir = define(["string"], getDirectory);
const extension = define(["string"], getExtension);
const isAbsolute = define(["string"], (text) => text.startsWith("/"));

export const textFunctions: Readonly<Record<string, TemplateFunction>> = {
  hello: define([], () => "Hello!"),
  abbrev: define(["int", "string"], (width, text) => width < 4 ? text : abbreviate(text, 0, width)),
  abbrevboth: define(["int", "int", "string"], (left, right, text) => right < 4 || left > 0 && right < 7 ? text : abbreviate(text, left, right)),
  trunc: define(["int", "string"], truncate),
  trim: define(["string"], trimGoSpace),
  upper: define(["string"], (text) => upperGoUnicode17(replaceInvalidBytes(text))),
  lower: define(["string"], (text) => lowerGoUnicode17(replaceInvalidBytes(text))),
  title: define(["string"], capitalizeWords),
  untitle: define(["string"], uncapitalizeWords),
  substr: define(["int", "int", "string"], getSubstring),
  repeat: define(["int", "string"], (count, text) => repeatText(text, count)),
  trimall: trimAll,
  trimAll,
  trimSuffix: define(["string", "string"], (suffix, text) => {
    const [searchable, part] = toSearchable(text, suffix);
    return part !== "" && searchable.endsWith(part) ? sliceGoString(text, 0, goStringLength(text) - goStringLength(suffix)) : text;
  }),
  trimPrefix: define(["string", "string"], (prefix, text) => {
    const [searchable, part] = toSearchable(text, prefix);
    return part !== "" && searchable.startsWith(part) ? sliceGoString(text, goStringLength(prefix)) : text;
  }),
  nospace: define(["string"], removeSpaces),
  initials: define(["string"], getInitials),
  randAlphaNum: define(["int"], (count) => createRandomText(count, digits + letters)),
  randAlpha: define(["int"], (count) => createRandomText(count, letters)),
  randAscii: define(["int"], (count) => createRandomText(count, visibleCharacters)),
  randNumeric: define(["int"], (count) => createRandomText(count, digits)),
  swapcase: define(["string"], swapCase),
  shuffle: define(["string"], shuffle),
  snakecase: define(["string"], (text) => separateWords(text, "_")),
  camelcase: define(["string"], toPascalCase),
  kebabcase: define(["string"], (text) => separateWords(text, "-")),
  wrap: define(["int", "string"], (length, text) => wrapText(text, length, "", false)),
  wrapWith: define(["int", "string", "string"], (length, separator, text) => wrapText(text, length, separator, true)),
  contains: define(["string", "string"], (part, text) => {
    const [searchable, searched] = toSearchable(text, part);
    return searchable.includes(searched);
  }),
  hasPrefix: define(["string", "string"], (prefix, text) => {
    const [searchable, searched] = toSearchable(text, prefix);
    return searchable.startsWith(searched);
  }),
  hasSuffix: define(["string", "string"], (suffix, text) => {
    const [searchable, searched] = toSearchable(text, suffix);
    return searchable.endsWith(searched);
  }),
  quote: defineVariadic([], "any", (...values) => values.filter(isPresent).map((value) => quoteGoString(toText(value))).join(" ")),
  squote: defineVariadic([], "any", (...values) => values.filter(isPresent).map((value) => `'${formatGoValue(value)}'`).join(" ")),
  cat: defineVariadic([], "any", (...values) => values.filter(isPresent).map(formatGoValue).join(" ")),
  indent: define(["int", "string"], indent),
  nindent: define(["int", "string"], (count, text) => `\n${indent(count, text)}`),
  replace: define(["string", "string", "string"], replaceText),
  plural: define(["string", "string", "int"], (one, many, count) => count === 1 ? one : many),
  toString: define(["any"], toText),
  toStrings: define(["any"], (value) => {
    const list = toStringList(value);
    return list === value ? value : createStringList([...list]);
  }),
  join: define(["string", "any"], (separator, value) => toStringList(value).join(separator)),
  split: define(["string", "string"], (separator, text) => splitToMap(text, separator)),
  splitn: define(["string", "int", "string"], (separator, count, text) => splitToMap(text, separator, count)),
  splitList: define(["string", "string"], (separator, text) => createStringList(splitText(text, separator))),
  b64enc: define(["string"], (text) => goStringToBytes(text).toString("base64")),
  b64dec: define(["string"], (text) => decode(text, decodeGoBase64)),
  b32enc: define(["string"], (text) => encodeBase32(goStringToBytes(text))),
  b32dec: define(["string"], (text) => decode(text, decodeGoBase32)),
  base,
  clean,
  dir,
  ext: extension,
  isAbs: isAbsolute,
  osBase: path.sep === "/" ? base : define(["string"], (text) => path.basename(text) || (text === "" ? "." : path.sep)),
  osClean: path.sep === "/" ? clean : define(["string"], (text) => path.normalize(text)),
  osDir: path.sep === "/" ? dir : define(["string"], (text) => path.dirname(text)),
  osExt: extension,
  osIsAbs: path.sep === "/" ? isAbsolute : define(["string"], (text) => path.isAbsolute(text)),
};
