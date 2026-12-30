import { formatGoFloat } from "../go-float.js";
import { quoteGoString } from "../go-quote.js";
import { GoTime, rfc3339Nano } from "../time/go-time.js";
import {
  durationType, getItems, GoComplex, GoFunctionValue, GoStruct, isInteger, isList, isMap, sortedKeys, toBigInt, typeOf,
} from "../go-values.js";

/* A port of the encoder in BurntSushi/toml. */

export function encodeToml(value: unknown): string {
  const encoder = new TomlEncoder();
  try {
    encoder.encode([], value);
  } catch (error) {
    // Go ends the program here.
    throw error instanceof RangeError ? new Error("toml: cannot encode a value that contains itself", { cause: error }) : error;
  }
  return encoder.output;
}

const escapes: Readonly<Record<string, string>> = { "\"": "\\\"", "\\": "\\\\", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };

function quote(text: string): string {
  return `"${text.replace(/["\\\u0000-\u001f\u007f]/gu, (character) => escapes[character] ?? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

function formatKey(key: string): string {
  if (key === "") return "\"\"";
  return /^[\w-]+$/u.test(key) ? key : quote(key);
}

const isNil = (value: unknown): boolean => value === null || value === undefined || typeOf(value)?.isNil === true;

function isTextValue(value: unknown): boolean {
  return value instanceof GoTime || value instanceof GoStruct && value.type.isWrittenAsText === true;
}

function isTable(value: unknown): boolean {
  if (isNil(value)) return false;
  return isMap(value) || value instanceof GoStruct && !isTextValue(value);
}

/** Whether a list becomes a sequence of [[tables]]. */
function isTableList(value: unknown): boolean {
  if (isNil(value) || !isList(value) || value.length === 0) return false;
  let result = true;
  for (const item of getItems(value)) {
    if (isNil(item)) throw new Error("toml: cannot encode array with nil element");
    checkType(item);
    if (isList(item)) isTableList(item);
    if (!isTable(item)) result = false;
  }
  return result;
}

function checkType(value: unknown): void {
  if (value instanceof GoComplex || value instanceof GoFunctionValue) throw new Error(`unsupported type: ${typeOf(value)?.kind}`);
}

class TomlEncoder {
  output = "";

  encode(path: readonly string[], value: unknown): void {
    if (isTextValue(value)) this.writeKeyValue(path, value, false);
    else if (value instanceof GoComplex || value instanceof GoFunctionValue) throw new Error(`unsupported type for key '${path.map(formatKey).join(".")}': ${typeOf(value)?.kind}`);
    else if (isList(value)) {
      if (isTableList(value)) this.writeTableList(path, getItems(value));
      else this.writeKeyValue(path, value, false);
    } else if (isMap(value) || value instanceof GoStruct) {
      if (!isNil(value)) this.writeTable(path, value);
    } else this.writeKeyValue(path, value, false);
  }

  private startLine(): void {
    if (this.output !== "") this.output += "\n";
  }

  private indentOf(path: readonly string[]): string {
    return "  ".repeat(path.length - 1);
  }

  private writeTableList(path: readonly string[], items: readonly unknown[]): void {
    if (path.length === 0) throw new Error("toml: top-level values must be Go maps or structs");
    for (const item of items) {
      this.startLine();
      this.output += `${this.indentOf(path)}[[${path.map(formatKey).join(".")}]]`;
      this.startLine();
      this.writeEntries(path, item, false);
    }
  }

  private writeTable(path: readonly string[], value: unknown): void {
    if (path.length === 1) this.startLine();
    if (path.length > 0) {
      this.output += `${this.indentOf(path)}[${path.map(formatKey).join(".")}]`;
      this.startLine();
    }
    this.writeEntries(path, value, false);
  }

  /** Writes simple values first and then the tables, because what follows a table belongs to it. */
  private writeEntries(path: readonly string[], value: unknown, isInline: boolean): void {
    const isStruct = value instanceof GoStruct;
    const entries: readonly (readonly [string, unknown])[] = isStruct
      ? (value.type.fields ?? []).filter(({ name }) => /^\p{Lu}/u.test(name)).map(({ name }) => [name, value.fields[name]])
      : isMap(value) ? sortedKeys(value).map((key) => [key, value[key]]) : [];
    const simple: (readonly [string, unknown])[] = [];
    const tables: (readonly [string, unknown])[] = [];
    for (const entry of entries) {
      if (!isNil(entry[1])) checkType(entry[1]);
      if (isTable(entry[1]) || isTableList(entry[1])) tables.push(entry);
      else simple.push(entry);
    }
    if (isInline) this.output += "{";
    for (const [group, others] of [[simple, tables.length], [tables, 0]] as const) {
      for (const [index, [key, item]] of group.entries()) {
        if (isNil(item)) continue;
        if (!isInline) this.encode([...path, key], item);
        else {
          this.writeKeyValue([key], item, true);
          if (others > 0 || index < group.length - 1) this.output += ", ";
        }
      }
    }
    if (isInline) this.output += "}";
  }

  private writeKeyValue(path: readonly string[], value: unknown, isInline: boolean): void {
    if (path.length > 0) this.output += `${this.indentOf(path)}${formatKey(path.at(-1) ?? "")} = `;
    this.writeElement(value);
    if (path.length > 0 && !isInline) this.startLine();
  }

  private writeElement(value: unknown): void {
    if (typeof value === "string") this.output += quote(value);
    else if (typeof value === "boolean") this.output += String(value);
    else if (typeof value === "number") this.output += formatNumber(value);
    else if (isInteger(value)) {
      this.output += typeOf(value) === durationType ? quote(durationType.toText?.(value as never) ?? "") : toBigInt(value).toString();
    } else if (value instanceof GoTime) this.output += value.format(rfc3339Nano);
    else if (isTextValue(value)) this.output += quote(typeOf(value)?.toText?.(value as never) ?? "");
    else if (isList(value)) {
      this.output += "[";
      for (const [index, item] of getItems(value).entries()) {
        if (index > 0) this.output += ", ";
        this.writeElement(item);
      }
      this.output += "]";
    } else if (isMap(value) || value instanceof GoStruct) this.writeEntries([], value, true);
    else throw new Error(`unexpected type: ${quoteGoString(typeOf(value)?.name ?? "nil")}`);
  }
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value < 0 ? "-inf" : "inf";
  const text = formatGoFloat(value);
  return /[.e]/u.test(text) ? text : `${text}.0`;
}
