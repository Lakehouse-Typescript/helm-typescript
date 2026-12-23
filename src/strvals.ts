import type { Values } from "./yaml.js";
import { equalFoldGoUnicode17Ascii, isGoUnicode17Printable } from "./go-unicode.js";

const MAX_STRVAL_INDEX = 65_536;
const MIN_GO_INT64 = -(1n << 63n);
const MAX_GO_INT64 = (1n << 63n) - 1n;

export type StrvalsMode = "typed" | "string" | "file" | "json" | "literal";
export type StrvalsFileReader = (filePath: string) => Promise<string>;

export async function parseStrvalsInto(
  destination: Values,
  source: string,
  mode: StrvalsMode,
  readFileValue?: StrvalsFileReader,
): Promise<void> {
  const goSource = normalizeGoString(source);
  if (mode === "json") {
    const trimmedSource = trimGoSpace(goSource);
    if (trimmedSource.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = normalizeGoJsonValue(JSON.parse(trimmedSource) as unknown);
      } catch {
        throw new Error(`failed parsing --set-json data JSON: ${source}`);
      }
      if (findOverflowingJsonNumber(trimmedSource) !== undefined) {
        throw new Error(`failed parsing --set-json data JSON: ${source}`);
      }
      if (!isRecord(parsed)) throw new Error(`failed parsing --set-json data JSON: ${source}`);
      mergeMaps(destination, parsed);
      return;
    }
  }

  if (mode === "file" && readFileValue === undefined) {
    throw new Error("--set-file requires a file reader");
  }

  await new StrvalsParser(goSource, destination, mode, readFileValue).parse();
}

class StrvalsParser {
  private position = 0;

  constructor(
    private readonly source: string,
    private readonly destination: Values,
    private readonly mode: StrvalsMode,
    private readonly readFileValue?: StrvalsFileReader,
  ) {}

  async parse(): Promise<void> {
    while (true) {
      if (await this.parseKey(this.destination, 0) === "end") return;
    }
  }

  private async parseKey(data: Record<string, unknown>, nestedNameLevel: number): Promise<"continue" | "end"> {
    const keyStops = this.mode === "literal" ? ["=", "[", "."] : ["=", "[", ",", "."];
    const key = this.readUntil(new Set(keyStops), this.mode !== "literal");
    if (key.end) {
      if (key.value === "") return "end";
      throw new Error(`key ${JSON.stringify(key.value)} has no value`);
    }

    if (key.stop === "=") {
      const parsed = this.mode === "json"
        ? this.readJsonValue()
        : await this.readValue();
      setValue(data, key.value, parsed.value);
      if (this.mode === "literal" && key.value === "") return "continue";
      if (this.mode === "literal" || this.mode === "json") return "continue";
      return parsed.end && parsed.empty ? "end" : "continue";
    }

    if (key.stop === ",") {
      setValue(data, key.value, "");
      throw new Error(`key ${JSON.stringify(key.value)} has no value (cannot end with ,)`);
    }

    if (key.stop === ".") {
      nestedNameLevel += 1;
      if (nestedNameLevel > 30) {
        throw new Error("value name nested level is greater than maximum supported nested level of 30");
      }
      const inner = this.getOrCreateMapping(data, key.value);
      try {
        const result = await this.parseKey(inner, nestedNameLevel);
        if (result === "continue" && Object.keys(inner).length === 0) {
          throw new Error(`key map ${JSON.stringify(key.value)} has no value`);
        }
        if (Object.keys(inner).length > 0) setValue(data, key.value, inner);
        return result;
      } catch (error) {
        if (Object.keys(inner).length > 0) setValue(data, key.value, inner);
        throw error;
      }
    }

    if (key.stop === "[") {
      const index = this.readIndex();
      if (index === undefined) return "end";
      const list = this.getOrCreateList(data, key.value);
      try {
        const parsed = await this.readListItem(list, index, nestedNameLevel);
        setValue(data, key.value, parsed.value);
        return parsed.end ? "end" : "continue";
      } catch (error) {
        setValue(data, key.value, list);
        throw error;
      }
    }

    throw new Error(`unable to parse key ${JSON.stringify(key.value)}`);
  }

  private async readListItem(
    list: unknown[],
    index: bigint,
    nestedNameLevel: number,
  ): Promise<{ value: unknown[]; end: boolean }> {
    if (index < 0n) throw new Error(`negative ${index} index not allowed`);

    const item = this.readUntil(new Set(["[", ".", "="]), this.mode !== "literal");
    if (item.value !== "") {
      throw new Error(`unexpected data at end of array index: ${formatGoRuneSlice(item.value)}`);
    }
    if (item.end) return { value: list, end: true };

    if (item.stop === "=") {
      const parsed = this.mode === "json"
        ? this.readJsonValue()
        : await this.readValue();
      setIndex(list, index, parsed.value);
      return { value: list, end: false };
    }

    if (item.stop === ".") {
      let inner: Record<string, unknown> = {};
      if (index < BigInt(list.length)) {
        const existingIndex = Number(index);
        if (isRecord(list[existingIndex])) inner = list[existingIndex] as Record<string, unknown>;
        else list[existingIndex] = inner;
      }
      const result = await this.parseKey(inner, nestedNameLevel);
      if (result === "continue") setIndex(list, index, inner);
      return { value: list, end: result === "end" };
    }

    if (item.stop === "[") {
      const nestedIndex = this.readIndex();
      if (nestedIndex === undefined) return { value: list, end: true };
      let nestedList: unknown[] = [];
      if (index < BigInt(list.length)) {
        const existing = list[Number(index)];
        if (existing !== null && existing !== undefined) {
          if (!Array.isArray(existing)) {
            throw new Error(`unable to parse key: interface conversion: interface {} is ${goDynamicType(existing)}, not []interface {}`);
          }
          nestedList = existing;
        }
      }
      const parsed = await this.readListItem(nestedList, nestedIndex, nestedNameLevel);
      if (!parsed.end) setIndex(list, index, parsed.value);
      return { value: list, end: parsed.end };
    }

    throw new Error("unexpected token after array index");
  }

  private async readValue(): Promise<{ value: unknown; end: boolean; empty: boolean }> {
    if (this.mode === "literal") {
      const literal = this.readUntil(new Set(), false);
      return { value: literal.value, end: true, empty: false };
    }

    if (this.mode !== "json" && this.peek() === "{") {
      return { value: await this.readValueList(), end: false, empty: false };
    }

    if (this.mode === "file" && this.position === this.source.length) {
      return { value: "", end: true, empty: true };
    }

    const raw = this.readUntil(new Set([","]), true);
    return { value: await this.convertValue(raw.value), end: raw.end, empty: raw.value === "" };
  }

  private async readValueList(): Promise<unknown[]> {
    this.readCharacter();
    const result: unknown[] = [];
    while (true) {
      const item = this.readUntil(new Set([",", "}"]), true);
      if (item.end) throw new Error("list must terminate with '}'");
      result.push(await this.convertValue(item.value));
      if (item.stop === "}") {
        if (this.peek() === ",") this.readCharacter();
        return result;
      }
    }
  }

  private async convertValue(value: string): Promise<unknown> {
    if (this.mode === "string") return value;
    if (this.mode === "file") return this.readFileValue?.(value) ?? value;
    return parseTypedValue(value);
  }

  private readJsonValue(): { value: unknown; end: boolean; empty: boolean } {
    while (this.peek() !== undefined && isWhitespace(this.peek() ?? "")) this.readCharacter();
    if (this.peek() === undefined) return { value: null, end: true, empty: true };
    if (this.peek() === ",") {
      this.readCharacter();
      return { value: null, end: false, empty: false };
    }

    const start = this.position;
    const end = findJsonValueEnd(this.source, start);
    const sourceValue = end === undefined
      ? this.readInvalidJsonValue()
      : this.source.slice(start, end);
    let value: unknown;
    try {
      value = normalizeGoJsonValue(JSON.parse(sourceValue) as unknown);
    } catch {
      throw new Error(`invalid JSON value ${JSON.stringify(sourceValue)}`);
    }
    const overflowingNumber = findOverflowingJsonNumber(sourceValue);
    if (overflowingNumber !== undefined) {
      throw new Error(`json: cannot unmarshal number ${overflowingNumber} into Go value of type float64`);
    }

    if (end !== undefined) this.position = end;
    while (this.peek() !== undefined && isWhitespace(this.peek() ?? "")) this.readCharacter();
    if (this.peek() === ",") {
      this.readCharacter();
      return { value, end: false, empty: false };
    }
    return { value, end: this.peek() === undefined, empty: false };
  }

  private readInvalidJsonValue(): string {
    const start = this.position;
    const first = this.peek() ?? "";
    if (first === '"') {
      this.readCharacter();
      let escaped = false;
      while (this.peek() !== undefined) {
        const character = this.readCharacter() ?? "";
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') break;
      }
    } else if (first === "{" || first === "[") {
      const closers: string[] = [first === "{" ? "}" : "]"];
      this.readCharacter();
      let inString = false;
      let escaped = false;
      while (this.peek() !== undefined && closers.length > 0) {
        const character = this.readCharacter() ?? "";
        if (inString) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') inString = false;
        } else if (character === '"') inString = true;
        else if (character === "{") closers.push("}");
        else if (character === "[") closers.push("]");
        else if (character === "}" || character === "]") closers.pop();
      }
    } else {
      while (this.peek() !== undefined && this.peek() !== "," && !isWhitespace(this.peek() ?? "")) this.readCharacter();
    }
    return this.source.slice(start, this.position);
  }

  private readIndex(): bigint | undefined {
    const raw = this.readUntil(new Set(["]"]), false);
    if (raw.stop !== "]") return undefined;
    if (!/^[+-]?\d+$/u.test(raw.value)) {
      throw new Error(`error parsing index: strconv.Atoi: parsing ${quoteGoString(raw.value)}: invalid syntax`);
    }
    const index = BigInt(raw.value);
    if (index < MIN_GO_INT64 || index > MAX_GO_INT64) {
      throw new Error(`error parsing index: strconv.Atoi: parsing ${quoteGoString(raw.value)}: value out of range`);
    }
    return index;
  }

  private getOrCreateMapping(data: Record<string, unknown>, key: string): Record<string, unknown> {
    if (!Object.hasOwn(data, key)) return {};
    const existing = data[key];
    if (!isRecord(existing)) {
      throw new Error(`unable to parse key: interface conversion: interface {} is ${goDynamicType(existing)}, not map[string]interface {}`);
    }
    return existing;
  }

  private getOrCreateList(data: Record<string, unknown>, key: string): unknown[] {
    if (!Object.hasOwn(data, key)) return [];
    const existing = data[key];
    if (!Array.isArray(existing)) {
      throw new Error(`unable to parse key: interface conversion: interface {} is ${goDynamicType(existing)}, not []interface {}`);
    }
    return existing;
  }

  private readUntil(stops: ReadonlySet<string>, unescape: boolean): { value: string; stop?: string; end: boolean } {
    let value = "";
    while (this.peek() !== undefined) {
      const character = this.readCharacter() ?? "";
      if (unescape && character === "\\") {
        const escaped = this.readCharacter();
        if (escaped === undefined) return { value, end: true };
        value += escaped;
      } else if (stops.has(character)) {
        return { value, stop: character, end: false };
      } else {
        value += character;
      }
    }
    return { value, end: true };
  }

  private peek(): string | undefined {
    if (this.position >= this.source.length) return undefined;
    return String.fromCodePoint(this.source.codePointAt(this.position) ?? 0);
  }

  private readCharacter(): string | undefined {
    const character = this.peek();
    if (character === undefined) return undefined;
    this.position += character.length;
    return character;
  }
}

function parseTypedValue(value: string): unknown {
  if (equalFoldGoUnicode17Ascii(value, "true")) return true;
  if (equalFoldGoUnicode17Ascii(value, "false")) return false;
  if (equalFoldGoUnicode17Ascii(value, "null")) return null;
  if (value === "0") return 0n;
  if (value !== "" && value[0] !== "0" && /^[+-]?\d+$/u.test(value)) {
    try {
      const parsed = BigInt(value);
      if (parsed >= -(1n << 63n) && parsed <= (1n << 63n) - 1n) return parsed;
    } catch {
      // Values outside int64 remain strings, as in Helm's strvals parser.
    }
  }
  return value;
}

function setValue(data: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== "") Object.defineProperty(data, key, { value, writable: true, configurable: true, enumerable: true });
}

function setIndex(list: unknown[], index: bigint, value: unknown): void {
  if (index < 0n) throw new Error(`negative ${index} index not allowed`);
  if (index > BigInt(MAX_STRVAL_INDEX)) {
    throw new Error(`index of ${index} is greater than maximum supported index of ${MAX_STRVAL_INDEX}`);
  }
  const numericIndex = Number(index);
  while (list.length <= numericIndex) list.push(null);
  list[numericIndex] = value;
}

function mergeMaps(destination: Values, overrides: Record<string, unknown>): void {
  for (const [key, override] of Object.entries(overrides)) {
    const existing = Object.hasOwn(destination, key) ? destination[key] : undefined;
    if (isRecord(existing) && isRecord(override)) mergeMaps(existing, override);
    else setValue(destination, key, structuredClone(override));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

function goDynamicType(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (Array.isArray(value)) return "[]interface {}";
  if (isRecord(value)) return "map[string]interface {}";
  if (typeof value === "bigint") return "int64";
  if (typeof value === "number") return "float64";
  if (typeof value === "boolean") return "bool";
  return typeof value;
}

function isWhitespace(value: string): boolean {
  return isGoSpace(value.codePointAt(0) ?? -1);
}

function trimGoSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const codePoint = value.codePointAt(start);
    if (codePoint === undefined || !isGoSpace(codePoint)) break;
    start += codePoint > 0xffff ? 2 : 1;
  }
  while (end > start) {
    const codePoint = value.codePointAt(end - 1);
    if (codePoint === undefined || !isGoSpace(codePoint)) break;
    end -= 1;
  }
  return value.slice(start, end);
}

function isGoSpace(codePoint: number): boolean {
  return codePoint >= 0x09 && codePoint <= 0x0d
    || codePoint === 0x20
    || codePoint === 0x85
    || codePoint === 0xa0
    || codePoint === 0x1680
    || codePoint >= 0x2000 && codePoint <= 0x200a
    || codePoint === 0x2028
    || codePoint === 0x2029
    || codePoint === 0x202f
    || codePoint === 0x205f
    || codePoint === 0x3000;
}

function findJsonValueEnd(source: string, start: number): number | undefined {
  const first = source[start];
  if (first === '"') {
    let escaped = false;
    for (let index = start + 1; index < source.length; index += 1) {
      const character = source[index];
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') return index + 1;
    }
    return undefined;
  }

  if (first === "{" || first === "[") {
    const closers: string[] = [first === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    for (let index = start + 1; index < source.length; index += 1) {
      const character = source[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "{") closers.push("}");
      else if (character === "[") closers.push("]");
      else if (character === "}" || character === "]") {
        if (closers.at(-1) !== character) return index + 1;
        closers.pop();
        if (closers.length === 0) return index + 1;
      }
    }
    return undefined;
  }

  for (const literal of ["true", "false", "null"]) {
    if (source.startsWith(literal, start)) return start + literal.length;
  }

  const numberMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(source.slice(start));
  const number = numberMatch?.[0];
  if (number === undefined) return undefined;
  const end = start + number.length;
  const next = source[end];
  const hasFraction = number.includes(".");
  const hasExponent = number.includes("e") || number.includes("E");
  if ((next === "." && !hasFraction && !hasExponent)
    || ((next === "e" || next === "E") && !hasExponent)) return undefined;
  return end;
}

function findOverflowingJsonNumber(source: string): string | undefined {
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character !== "-" && !(character !== undefined && character >= "0" && character <= "9")) continue;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(source.slice(index));
    const number = match?.[0];
    if (number === undefined) continue;
    if (!Number.isFinite(Number(number))) return number;
    index += number.length - 1;
  }
  return undefined;
}

function normalizeGoJsonValue(value: unknown): unknown {
  if (typeof value === "string") return normalizeGoJsonString(value);
  if (Array.isArray(value)) return value.map(normalizeGoJsonValue);
  if (!isRecord(value)) return value;

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    setValue(result, normalizeGoJsonString(key), normalizeGoJsonValue(item));
  }
  return result;
}

function normalizeGoJsonString(value: string): string {
  return normalizeGoString(value);
}

function normalizeGoString(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
        result += value.slice(index, index + 2);
        index += 1;
      } else {
        result += "\ufffd";
      }
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      result += "\ufffd";
    } else {
      result += value[index] ?? "";
    }
  }
  return result;
}

function formatGoRuneSlice(value: string): string {
  return `[${Array.from(value, (character) => `'${escapeGoQuotedRune(character, "'")}'`).join(" ")}]`;
}

function quoteGoString(value: string): string {
  return `"${Array.from(value, (character) => escapeGoQuotedRune(character, '"')).join("")}"`;
}

function escapeGoQuotedRune(character: string, quote: "'" | '"'): string {
  if (character === "\\") return "\\\\";
  if (character === quote) return `\\${character}`;
  const escapedControl = new Map([
    ["\u0007", "\\a"],
    ["\b", "\\b"],
    ["\t", "\\t"],
    ["\n", "\\n"],
    ["\v", "\\v"],
    ["\f", "\\f"],
    ["\r", "\\r"],
  ]).get(character);
  if (escapedControl !== undefined) return escapedControl;

  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint < 0x20 || codePoint === 0x7f) return `\\x${codePoint.toString(16).padStart(2, "0")}`;
  if (character !== " " && (!isGoUnicode17Printable(character) || /^\p{Z}$/u.test(character))) {
    const digits = codePoint.toString(16).padStart(codePoint <= 0xffff ? 4 : 8, "0");
    return codePoint <= 0xffff ? `\\u${digits}` : `\\U${digits}`;
  }
  return character;
}
