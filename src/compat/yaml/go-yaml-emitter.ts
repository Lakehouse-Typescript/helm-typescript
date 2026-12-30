/**
 * Writes YAML the way Helm's Go libraries do: `encodeYaml` follows sigs.k8s.io/yaml (built on go-yaml v2) and
 * `encodeYamlPretty` follows go-yaml v3 with an indent of two.
 */
import { formatGoFloat } from "../go-float.js";
import { decodeYaml, isPlainYamlString } from "./go-yaml.js";
import { compareUtf8 } from "../../string-order.js";

type ScalarStyle = "plain" | "single" | "double" | "literal";

/** Where a node sits, which decides its indentation. */
export type NodePlace = "root" | "item" | "key" | "value" | "explicit-value";

interface EmitterRules {
  /** Lines longer than this are folded at the next space. */
  readonly width: number;
  readonly version: 2 | 3;
}

export interface ScalarAnalysis {
  readonly multiline: boolean;
  readonly plainAllowed: boolean;
  readonly singleAllowed: boolean;
  readonly literalAllowed: boolean;
}

export const INDENT = 2;
export const MAX_SIMPLE_KEY_BYTES = 128;
export const LINE_BREAK = /[\n\r\u0085\u2028\u2029]/u;
const UNPRINTABLE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ud800-\udfff\ufeff\ufffe\uffff\u{10000}-\u{10ffff}]/u;
const DOUBLE_QUOTED_ESCAPE = /[\u0000-\u001f"\\\u007f-\u009f\u2028\u2029\ud800-\udfff\ufeff\ufffe\uffff\u{10000}-\u{10ffff}]/u;
const NEEDS_JSON_ROUND_TRIP = /[\u007f-\u009f\ud800-\udfff\ufeff\ufffe\uffff]/u;
/** Text that needs quotes only when it is a word such as "true". */
const SIMPLE_TEXT = /^[A-Za-z][\w./-]*$/u;
const MAX_DIRECT_KEY_LENGTH = 1000;

/** Text that is written without quotes, such as a time. */
export class PlainYamlText {
  constructor(readonly text: string) {}
}

/** Encodes a value like `yaml.Marshal` of sigs.k8s.io/yaml, which goes through JSON first. */
export function encodeYaml(value: unknown): string {
  const direct = needsJsonRoundTrip(value) ? decodeYaml(toGoJson(value)) ?? null : value;
  return new YamlEmitter({ width: 80, version: 2 }).emitDocument(direct);
}

/** Encodes a value like the go-yaml v3 encoder with `SetIndent(2)`. */
export function encodeYamlPretty(value: unknown): string {
  return new YamlEmitter({ width: Number.POSITIVE_INFINITY, version: 3 }).emitDocument(value);
}

/** Some characters change when Go writes JSON and reads it back as YAML. */
function needsJsonRoundTrip(value: unknown): boolean {
  if (typeof value === "string") return NEEDS_JSON_ROUND_TRIP.test(value);
  if (Array.isArray(value)) return value.some(needsJsonRoundTrip);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) =>
    key.length > MAX_DIRECT_KEY_LENGTH || NEEDS_JSON_ROUND_TRIP.test(key) || needsJsonRoundTrip(item));
}

function toGoJson(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value.replace(/[\ud800-\udfff]/gu, "\ufffd")).replace(/[\u2028\u2029]/gu, (character) => character === "\u2028" ? "\\u2028" : "\\u2029");
  }
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return `[${value.map(toGoJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => compareUtf8(left, right));
    return `{${entries.flatMap(([key, item]) => item === undefined ? [] : [`${toGoJson(key)}:${toGoJson(item)}`]).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`json: unsupported value: ${formatInfinity(value, "+Inf", "-Inf", "NaN")}`);
  return value === undefined ? "null" : JSON.stringify(value);
}

function formatInfinity(value: number, positive: string, negative: string, notANumber: string): string {
  if (Number.isNaN(value)) return notANumber;
  return value > 0 ? positive : negative;
}

export class YamlEmitter {
  protected output = "";
  protected column = 0;
  /** The last character written was white space. */
  protected whitespace = true;
  /** Only white space and indicators such as "-" were written on this line. */
  protected indention = true;
  /** The indentation of a comment below a node; an empty line follows it when the next line has the same. */
  protected footIndent = -1;

  constructor(private readonly rules: EmitterRules) {}

  emitDocument(value: unknown): string {
    this.emitNode(value, -1, "root");
    this.writeIndent(0);
    return this.output;
  }

  private emitNode(value: unknown, indent: number, place: NodePlace): void {
    if (Array.isArray(value)) this.emitSequence(value, indent, place);
    else if (value instanceof Map) this.emitMapping(value as ReadonlyMap<string, unknown>, indent, place);
    else if (value !== null && typeof value === "object" && !(value instanceof PlainYamlText)) this.emitMapping(this.sortFields(value as Record<string, unknown>), indent, place);
    else this.emitScalar(value, indent, place);
  }

  private emitSequence(items: readonly unknown[], indent: number, place: NodePlace): void {
    if (items.length === 0) {
      this.writeIndicator("[", true, true, false);
      this.writeIndicator("]", false, false, false);
      return;
    }
    const indentless = this.rules.version === 2 && (place === "value" || place === "explicit-value") && !this.indention;
    const itemIndent = indentless ? indent : this.nextIndent(indent, place);
    for (const item of items) {
      this.writeIndent(itemIndent);
      this.writeIndicator("-", true, false, true);
      this.emitNode(item, itemIndent, "item");
    }
  }

  /** Go sorts the keys of a map, and writes the fields of a struct (here a Map) in their own order. */
  private sortFields(value: Readonly<Record<string, unknown>>): ReadonlyMap<string, unknown> {
    const isLess = this.rules.version === 2 ? isKeyLessV2 : isKeyLessV3;
    const keys = Object.keys(value).filter((key) => value[key] !== undefined);
    keys.sort((left, right) => isLess(left, right) ? -1 : isLess(right, left) ? 1 : 0);
    return new Map(keys.map((key) => [key, value[key]]));
  }

  private emitMapping(fields: ReadonlyMap<string, unknown>, indent: number, place: NodePlace): void {
    if (fields.size === 0) {
      this.writeIndicator("{", true, true, false);
      this.writeIndicator("}", false, false, false);
      return;
    }
    const keyIndent = this.nextIndent(indent, place);
    for (const [key, value] of fields) {
      this.writeIndent(keyIndent);
      if (!LINE_BREAK.test(key) && Buffer.byteLength(key) <= MAX_SIMPLE_KEY_BYTES) {
        this.emitScalar(key, keyIndent, "key");
        this.writeIndicator(":", false, false, false);
        this.emitNode(value, keyIndent, "value");
      } else {
        this.writeIndicator("?", true, false, true);
        this.emitScalar(key, keyIndent, "explicit-value");
        this.writeIndent(keyIndent);
        this.writeIndicator(":", true, false, true);
        this.emitNode(value, keyIndent, "explicit-value");
      }
    }
  }

  protected nextIndent(indent: number, place: NodePlace, scalar = false): number {
    if (indent < 0) return scalar ? INDENT : 0;
    if (this.rules.version === 2 || place === "item") return indent + INDENT;
    return INDENT * Math.trunc((indent + INDENT) / INDENT);
  }

  private emitScalar(value: unknown, indent: number, place: NodePlace): void {
    const scalarIndent = this.nextIndent(indent, place, true);
    if (typeof value !== "string") {
      this.writePlain(this.formatPlainValue(value), scalarIndent, true);
      return;
    }
    const isKey = place === "key";
    switch (this.selectStyle(value, isKey)) {
      case "plain": return this.writePlain(value, scalarIndent, !isKey);
      case "single": return this.writeSingleQuoted(value, scalarIndent, !isKey);
      case "double": return this.writeDoubleQuoted(value, scalarIndent, !isKey);
      case "literal": return this.writeLiteral(value, scalarIndent);
    }
  }

  private formatPlainValue(value: unknown): string {
    switch (typeof value) {
      case "boolean": return value ? "true" : "false";
      case "bigint": return value.toString();
      case "number": return this.formatNumber(value);
      default: return value instanceof PlainYamlText ? value.text : "null";
    }
  }

  private formatNumber(value: number): string {
    if (!Number.isFinite(value)) {
      if (this.rules.version === 2) throw new Error(`json: unsupported value: ${formatInfinity(value, "+Inf", "-Inf", "NaN")}`);
      return formatInfinity(value, ".inf", "-.inf", ".nan");
    }
    if (this.rules.version === 2 && Number.isInteger(value) && value > -(2 ** 63) - 1 && value < 2 ** 64) {
      // JSON has no separate type for whole numbers, so Go reads them back as integers.
      return Object.is(value, -0) ? "0" : BigInt(goJsonInteger(value)).toString();
    }
    return Object.is(value, -0) ? "-0" : formatGoFloat(value);
  }

  private selectStyle(value: string, isKey: boolean): ScalarStyle {
    if (SIMPLE_TEXT.test(value)) return isPlainYamlString(value, this.rules.version) ? "plain" : "double";
    const analysis = analyzeScalar(value, this.rules.version);
    if (isKey && analysis.multiline) return "double";
    if (value.includes("\n")) return analysis.literalAllowed && !isKey ? "literal" : "double";
    if (!isPlainYamlString(value, this.rules.version)) return "double";
    if (analysis.plainAllowed) return "plain";
    return analysis.singleAllowed ? "single" : "double";
  }

  protected writeIndent(indent: number): void {
    if (!this.indention || this.column > indent || (this.column === indent && !this.whitespace)) this.writeLineBreak();
    if (this.footIndent === indent) this.writeLineBreak();
    this.footIndent = -1;
    if (this.column < indent) {
      this.output += " ".repeat(indent - this.column);
      this.column = indent;
    }
    this.whitespace = true;
    this.indention = true;
  }

  protected writeIndicator(indicator: string, needsSpace: boolean, isWhitespace: boolean, isIndention: boolean): void {
    if (needsSpace && !this.whitespace) this.write(" ");
    this.write(indicator);
    this.whitespace = isWhitespace;
    this.indention = this.indention && isIndention;
  }

  protected write(text: string): void {
    this.output += text;
    this.column += countCharacters(text);
  }

  protected writeLineBreak(character = "\n"): void {
    this.output += character;
    this.column = 0;
    this.indention = true;
  }

  protected writePlain(value: string, indent: number, allowBreaks: boolean): void {
    if (!this.whitespace) this.write(" ");
    this.writeFolded(value, indent, allowBreaks, "plain");
    this.whitespace = false;
    this.indention = false;
  }

  protected writeSingleQuoted(value: string, indent: number, allowBreaks: boolean): void {
    this.writeIndicator("'", true, false, false);
    this.writeFolded(value, indent, allowBreaks, "single");
    this.writeIndicator("'", false, false, false);
  }

  protected writeDoubleQuoted(value: string, indent: number, allowBreaks: boolean): void {
    this.writeIndicator('"', true, false, false);
    this.writeFolded(value, indent, allowBreaks, "double");
    this.writeIndicator('"', false, false, false);
  }

  /** Writes the text of a flow scalar, folding long lines at single spaces. */
  private writeFolded(value: string, indent: number, allowBreaks: boolean, style: "plain" | "single" | "double"): void {
    const needsEscapes = style === "double" ? DOUBLE_QUOTED_ESCAPE.test(value) : style === "single" && value.includes("'");
    const hasBreaks = style !== "double" && LINE_BREAK.test(value);
    if (!needsEscapes && !hasBreaks && (!allowBreaks || this.column + value.length <= this.rules.width)) {
      this.write(value);
      return;
    }
    // Go looks at the first character of the text, not the current one, when it looks for a byte order mark.
    const escapeAll = value.startsWith("\ufeff");
    const characters = Array.from(value);
    let afterSpace = false;
    let afterBreak = false;
    for (const [index, character] of characters.entries()) {
      if (style === "double" && (escapeAll || DOUBLE_QUOTED_ESCAPE.test(character))) {
        this.write(escapeCharacter(character));
        afterSpace = false;
      } else if (character === " ") {
        const nextIsSpace = characters[index + 1] === " ";
        const isInner = style === "plain" || (index > 0 && index < characters.length - 1);
        if (allowBreaks && !afterSpace && this.column > this.rules.width && isInner && (style === "double" || !nextIsSpace)) {
          this.writeIndent(indent);
          if (nextIsSpace) this.write("\\");
        } else {
          this.write(" ");
        }
        afterSpace = true;
      } else if (style !== "double" && LINE_BREAK.test(character)) {
        if (!afterBreak && character === "\n") this.writeLineBreak();
        this.writeLineBreak(character);
        afterBreak = true;
      } else {
        if (afterBreak) this.writeIndent(indent);
        this.write(style === "single" && character === "'" ? "''" : character);
        this.indention = false;
        afterSpace = false;
        afterBreak = false;
      }
    }
  }

  protected writeLiteral(value: string, indent: number): void {
    this.writeBlockScalarHeader("|", value, indent);
    let afterBreak = true;
    for (const part of value.split(/([\n\r\u0085\u2028\u2029])/u)) {
      if (part === "") continue;
      if (LINE_BREAK.test(part)) {
        this.writeLineBreak(part);
        afterBreak = true;
      } else {
        if (afterBreak) this.writeIndent(indent);
        this.write(part);
        this.indention = false;
        afterBreak = false;
      }
    }
  }

  protected writeBlockScalarHeader(indicator: "|" | ">", value: string, indent: number): void {
    this.writeIndicator(indicator, true, false, false);
    const characters = Array.from(value);
    if (characters[0] === " " || LINE_BREAK.test(characters[0] ?? "")) this.writeIndicator(String(INDENT), false, false, false);
    const endsWithBreak = LINE_BREAK.test(characters.at(-1) ?? "");
    if (!endsWithBreak) this.writeIndicator("-", false, false, false);
    else if (characters.length === 1 || LINE_BREAK.test(characters.at(-2) ?? "")) this.writeIndicator("+", false, false, false);
    this.endBlockScalarHeader(indent);
    this.whitespace = true;
  }

  protected endBlockScalarHeader(_indent: number): void {
    this.writeLineBreak();
  }
}

function goJsonInteger(value: number): string {
  // Below 1e21 both Go and JavaScript write whole numbers with their shortest digits padded by zeros.
  return JSON.stringify(value);
}

function countCharacters(text: string): number {
  let count = text.length;
  if (/[\ud800-\udbff]/.test(text)) count -= (text.match(/[\ud800-\udbff][\udc00-\udfff]/g) ?? []).length;
  return count;
}

export function analyzeScalar(value: string, version: 2 | 3): ScalarAnalysis {
  if (value === "") return { multiline: false, plainAllowed: true, singleAllowed: true, literalAllowed: false };
  const hasTab = version === 3 && value.includes("\t");
  const isSpecial = UNPRINTABLE.test(hasTab ? value.replaceAll("\t", "") : value);
  const multiline = LINE_BREAK.test(value);
  const spaceBeforeBreak = multiline && / [\n\r\u0085\u2028\u2029]/u.test(value);
  const spaceAfterBreak = multiline && /[\n\r\u0085\u2028\u2029] /u.test(value);
  const startsOrEndsBlank = /^[ \n\r\u0085\u2028\u2029]|[ \n\r\u0085\u2028\u2029]$/u.test(value);
  const hasIndicator = /^(?:---|\.\.\.|[#,[\]{}&*!|>'"%@`]|[-?:](?:[ \t]|$))|:(?:[ \t]|$)|[ \t\n\r\u0085\u2028\u2029\0]#/u.test(value);
  const singleAllowed = !spaceAfterBreak && !spaceBeforeBreak && !isSpecial && !hasTab;
  return {
    multiline,
    plainAllowed: singleAllowed && !multiline && !startsOrEndsBlank && !hasIndicator,
    singleAllowed,
    literalAllowed: !value.endsWith(" ") && !spaceBeforeBreak && !isSpecial,
  };
}

const NAMED_ESCAPES: Readonly<Record<string, string>> = {
  "\0": "\\0", "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", "\x1b": "\\e",
  '"': '\\"', "\\": "\\\\", "\u0085": "\\N", "\u00a0": "\\_", "\u2028": "\\L", "\u2029": "\\P",
};

function escapeCharacter(character: string): string {
  const named = NAMED_ESCAPES[character];
  if (named !== undefined) return named;
  const code = character.codePointAt(0) ?? 0;
  const hex = code.toString(16).toUpperCase();
  if (code <= 0xff) return `\\x${hex.padStart(2, "0")}`;
  return code <= 0xffff ? `\\u${hex.padStart(4, "0")}` : `\\U${hex.padStart(8, "0")}`;
}

function isKeyLessV2(left: string, right: string): boolean {
  return isKeyLess(left, right, false);
}

function isKeyLessV3(left: string, right: string): boolean {
  return isKeyLess(left, right, true);
}

/** Go's key order: letters after other characters, and numbers inside keys by value. */
function isKeyLess(left: string, right: string, lettersFirstAfterDigits: boolean): boolean {
  let same = 0;
  while (same < left.length && left.charCodeAt(same) === right.charCodeAt(same)) same++;
  if (isAsciiLetter(left.charCodeAt(same)) && isAsciiLetter(right.charCodeAt(same))) return left.charCodeAt(same) < right.charCodeAt(same);
  const a = Array.from(left);
  const b = Array.from(right);
  let afterDigit = false;
  for (let index = 0; index < a.length && index < b.length; index++) {
    const x = a[index] ?? "";
    const y = b[index] ?? "";
    if (x === y) {
      afterDigit = isDigit(x);
      continue;
    }
    const xIsLetter = /^\p{L}$/u.test(x);
    const yIsLetter = /^\p{L}$/u.test(y);
    if (xIsLetter && yIsLetter) return codePoint(x) < codePoint(y);
    if (xIsLetter || yIsLetter) return lettersFirstAfterDigits && afterDigit ? xIsLetter : yIsLetter;
    let start = 0n;
    if (x === "0" || y === "0") {
      for (let before = index - 1; before >= 0 && isDigit(a[before]); before--) {
        if (a[before] !== "0") {
          start = 1n;
          break;
        }
      }
    }
    const [xNumber, xEnd] = readNumber(a, index, start);
    const [yNumber, yEnd] = readNumber(b, index, start);
    if (xNumber !== yNumber) return xNumber < yNumber;
    if (xEnd !== yEnd) return xEnd < yEnd;
    return codePoint(x) < codePoint(y);
  }
  return a.length < b.length;
}

function isAsciiLetter(code: number): boolean {
  return code >= 65 && code <= 90 || code >= 97 && code <= 122;
}

function readNumber(characters: readonly string[], start: number, initial: bigint): [value: bigint, end: number] {
  let value = initial;
  let end = start;
  while (isDigit(characters[end])) {
    value = BigInt.asIntN(64, value * 10n + BigInt(codePoint(characters[end] ?? "") - 48));
    end++;
  }
  return [value, end];
}

function isDigit(character: string | undefined): boolean {
  return character !== undefined && /^\p{Nd}$/u.test(character);
}

function codePoint(character: string): number {
  return character.codePointAt(0) ?? 0;
}
