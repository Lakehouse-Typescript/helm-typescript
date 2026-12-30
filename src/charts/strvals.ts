import { errorMessage } from "../compat/go-errors.js";
import { typeName } from "../compat/go-format.js";
import { checkJsonNumbers, parseGoJson, parseGoJsonPrefix, scanJsonValue } from "../compat/encoding/go-json.js";
import { parseGoDecimalInteger } from "../compat/go-parse.js";
import { quoteGoRune, quoteGoString } from "../compat/go-quote.js";
import { trimGoSpace, trimGoSpaceStart } from "../compat/go-string.js";
import { equalFoldGoUnicode17Ascii } from "../compat/go-unicode.js";
import { isRecord, setField } from "../record.js";
import { mergeUserValues } from "./values.js";
import type { Values } from "../yaml.js";

/* A port of Helm's strvals package, which reads the values of --set and the flags like it. */

export type StrvalsMode = "typed" | "string" | "file" | "json" | "literal";
export type StrvalsFileReader = (filePath: string) => Promise<string>;

const maxIndex = 65_536n;
const maxNestedNameLevel = 30;

/** Thrown where the text ends. It stops the parser, but what was read until then counts. */
class EndOfText extends Error {}

/** Adds what a flag sets to the values, which keep the changes that come before an error. */
export async function parseStrvalsInto(destination: Values, source: string, mode: StrvalsMode, readFile?: StrvalsFileReader): Promise<void> {
  const text = source.toWellFormed();
  if (mode === "json" && trimGoSpace(text).startsWith("{")) {
    const values = parseGoJson(trimGoSpace(text)) as Values;
    checkJsonNumbers(text);
    for (const [key, value] of Object.entries(mergeUserValues(destination, values))) setField(destination, key, value);
    return;
  }
  if (mode === "file" && readFile === undefined) throw new Error("--set-file requires a file reader");

  const parser = new StrvalsParser(text, mode, async (value) => {
    if (mode === "file") return readFile?.(value);
    return mode === "string" ? value : parseTypedValue(value);
  });
  try {
    while (true) await parser.readKey(destination, 0);
  } catch (error) {
    if (!(error instanceof EndOfText)) throw error;
  }
}

class StrvalsParser {
  private offset = 0;

  constructor(private readonly source: string, private readonly mode: StrvalsMode, private readonly convert: (value: string) => Promise<unknown>) {}

  /** Reads a key and its value. */
  async readKey(data: Values, nestedNameLevel: number): Promise<void> {
    const { text: key, stop } = this.readUntil(this.mode === "literal" ? "=[." : "=[,.");
    switch (stop) {
      case undefined:
        if (key === "") throw new EndOfText();
        throw new Error(`key ${quoteGoString(key)} has no value`);
      case ",":
        setValue(data, key, "");
        throw new Error(`key ${quoteGoString(key)} has no value (cannot end with ,)`);
      case "=": {
        const isLast = this.offset === this.source.length;
        await this.readValue((value) => setValue(data, key, value));
        if (isLast && this.mode !== "json" && this.mode !== "literal") throw new EndOfText();
        return;
      }
      case "[": {
        const index = this.readIndex();
        const list = Object.hasOwn(data, key) ? data[key] : [];
        if (!Array.isArray(list)) throw new Error(`unable to parse key: ${describeConversion(list, "[]interface {}")}`);
        try {
          await this.readListItem(list, index, nestedNameLevel);
        } finally {
          setValue(data, key, list);
        }
        return;
      }
      default: {
        const level = nestedNameLevel + 1;
        if (level > maxNestedNameLevel) throw new Error(`value name nested level is greater than maximum supported nested level of ${maxNestedNameLevel}`);
        const inner = Object.hasOwn(data, key) ? data[key] : {};
        if (!isRecord(inner)) throw new Error(`unable to parse key: ${describeConversion(inner, "map[string]interface {}")}`);
        try {
          await this.readKey(inner, level);
        } finally {
          if (Object.keys(inner).length > 0) setValue(data, key, inner);
        }
        if (Object.keys(inner).length === 0) throw new Error(`key map ${quoteGoString(key)} has no value`);
      }
    }
  }

  /** Reads what comes after an index, and changes the list. */
  private async readListItem(list: unknown[], index: bigint, nestedNameLevel: number): Promise<void> {
    if (index < 0n) throw new Error(`negative ${index} index not allowed`);
    const { text, stop } = this.readUntil("[.=");
    if (text !== "") throw new Error(`unexpected data at end of array index: [${Array.from(text, (character) => quoteGoRune(character.codePointAt(0) ?? 0)).join(" ")}]`);
    const existing = index < BigInt(list.length) ? list[Number(index)] : undefined;
    switch (stop) {
      case undefined: throw new EndOfText();
      case "=":
        await this.readValue((value) => setIndex(list, index, value));
        return;
      case "[": {
        const nestedIndex = this.readIndex();
        if (existing !== undefined && existing !== null && !Array.isArray(existing)) {
          throw new Error(`unable to parse key: ${describeConversion(existing, "[]interface {}")}`);
        }
        const nestedList: unknown[] = existing ?? [];
        await this.readListItem(nestedList, nestedIndex, nestedNameLevel);
        setIndex(list, index, nestedList);
        return;
      }
      default: {
        const inner = isRecord(existing) ? existing : {};
        if (index < BigInt(list.length)) list[Number(index)] = inner;
        await this.readKey(inner, nestedNameLevel);
        setIndex(list, index, inner);
      }
    }
  }

  /** Reads a value and passes it on, also if it is empty because the text ends. */
  private async readValue(set: (value: unknown) => void): Promise<void> {
    if (this.mode === "json") {
      set(this.skipSeparator() ? null : this.readJson());
      return;
    }
    if (this.mode === "literal") {
      set(this.readUntil("").text);
      return;
    }
    if (this.offset === this.source.length) {
      set("");
      return;
    }
    if (this.source[this.offset] !== "{") {
      set(await this.convert(this.readUntil(",").text));
      return;
    }
    set(await this.readList());
  }

  private async readList(): Promise<unknown[]> {
    this.offset += 1;
    const list: unknown[] = [];
    while (true) {
      const { text, stop } = this.readUntil(",}");
      if (stop === undefined) throw new Error("list must terminate with '}'");
      if (stop === "}" && this.source[this.offset] === ",") this.offset += 1;
      list.push(await this.convert(text));
      if (stop === "}") return list;
    }
  }

  private readJson(): unknown {
    const bytes = Buffer.from(this.source.slice(this.offset));
    const value = parseGoJsonPrefix(bytes);
    const text = bytes.toString("utf8", 0, scanJsonValue(bytes, 0));
    checkJsonNumbers(text);
    this.offset += text.length;
    this.skipSeparator();
    return value;
  }

  /** Skips spaces and one comma. Returns whether there was a comma, or nothing more. */
  private skipSeparator(): boolean {
    this.offset = this.source.length - trimGoSpaceStart(this.source.slice(this.offset)).length;
    if (this.offset === this.source.length) return true;
    if (this.source[this.offset] !== ",") return false;
    this.offset += 1;
    return true;
  }

  private readIndex(): bigint {
    const { text, stop } = this.readUntil("]");
    if (stop === undefined) throw new EndOfText();
    try {
      return parseGoDecimalInteger(text);
    } catch (error) {
      throw new Error(`error parsing index: ${errorMessage(error)}`, { cause: error });
    }
  }

  /** Reads up to one of the characters. A backslash takes away the meaning of the character after it, but not in a literal. */
  private readUntil(stops: string): { readonly text: string; readonly stop: string | undefined } {
    let text = "";
    while (this.offset < this.source.length) {
      let character = this.source[this.offset] ?? "";
      this.offset += 1;
      if (stops.includes(character)) return { text, stop: character };
      if (character === "\\" && this.mode !== "literal") {
        character = this.source[this.offset] ?? "";
        this.offset += 1;
      }
      text += character;
    }
    return { text, stop: undefined };
  }
}

function parseTypedValue(value: string): unknown {
  if (equalFoldGoUnicode17Ascii(value, "true")) return true;
  if (equalFoldGoUnicode17Ascii(value, "false")) return false;
  if (equalFoldGoUnicode17Ascii(value, "null")) return null;
  if (value === "0") return 0n;
  if (value.startsWith("0")) return value;
  try {
    return parseGoDecimalInteger(value);
  } catch {
    return value;
  }
}

function setValue(data: Values, key: string, value: unknown): void {
  if (key !== "") setField(data, key, value);
}

function setIndex(list: unknown[], index: bigint, value: unknown): void {
  if (index > maxIndex) throw new Error(`index of ${index} is greater than maximum supported index of ${maxIndex}`);
  while (list.length <= Number(index)) list.push(null);
  list[Number(index)] = value;
}

function describeConversion(value: unknown, wanted: string): string {
  return `interface conversion: interface {} is ${value === null ? "nil" : typeName(value)}, not ${wanted}`;
}
