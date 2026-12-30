import { errorMessage } from "../compat/go-errors.js";
import { createRequire } from "node:module";
import type { TomlDate } from "smol-toml";
import { decodeHelmYaml, decodeJsonValue, goAnyList, type GoType } from "../compat/encoding/go-decode.js";
import { checkJsonNumbers, parseGoJson } from "../compat/encoding/go-json.js";
import { encodeTemplateJson, encodeTemplateYaml, encodeTemplateYamlPretty } from "../compat/encoding/go-serialize.js";
import { replaceInvalidBytes, toValidText } from "../compat/go-string.js";
import { GoTime, parseGoTime } from "../compat/time/go-time.js";
import { createFixedZone, getLocalZone, utc } from "../compat/time/go-time-zone.js";
import { encodeToml } from "../compat/encoding/go-toml.js";
import { listType, mapListType, mapType, nilOf, setEntry, withType, type GoMap } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { define, requireValue } from "./template-function.js";

/* The functions that write and read JSON, YAML and TOML. */

const require = createRequire(import.meta.url);
const goAnyMap: GoType = { kind: "map", element: { kind: "any" }, name: "map[string]interface {}" };

function getMessage(error: unknown): string {
  return errorMessage(error);
}

/** The functions without "must" in their name return an empty text if something can't be written. */
function orEmpty(encode: (value: unknown) => string): (value: unknown) => string {
  return (value) => {
    try {
      return encode(value);
    } catch {
      return "";
    }
  };
}

/** Reads a map. Errors become an entry of the result. */
function readMap(read: () => unknown): unknown {
  try {
    return read();
  } catch (error) {
    return { Error: getMessage(error) };
  }
}

function readList(read: () => unknown): unknown {
  try {
    return read();
  } catch (error) {
    return [getMessage(error)];
  }
}

function readJson(source: string, type: GoType): unknown {
  const text = replaceInvalidBytes(source);
  const value = decodeJsonValue(parseGoJson(text), type);
  checkJsonNumbers(text);
  return value;
}

function readToml(source: string): unknown {
  const { parse, TomlError } = require("smol-toml") as typeof import("smol-toml");
  try {
    const tables = new Set(Array.from(source.matchAll(/^[ \t]*\[\[(.+)\]\]/gmu), (match) => findKeys(parse(`${match[1]} = 1`)).join("\0")));
    return convertToml(parse(source, { integersAsBigInt: true }), [], tables);
  } catch (error) {
    if (error instanceof TomlError) throw new Error(`toml: line ${error.line}: ${error.message.split("\n", 1)[0]?.replace(/^Invalid TOML document: /u, "") ?? ""}`, { cause: error });
    throw error;
  }
}

/** Reads the parts of a dotted key from a document with nothing else in it. */
function findKeys(value: unknown): string[] {
  const [entry] = value !== null && typeof value === "object" ? Object.entries(value) : [];
  return entry ? [entry[0], ...findKeys(entry[1])] : [];
}

function convertToml(value: unknown, path: readonly string[], tables: ReadonlySet<string>): unknown {
  if (typeof value === "bigint") {
    if (value !== BigInt.asIntN(64, value)) throw new Error(`toml: ${value} is out of range for int64`);
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => convertToml(item, path, tables));
    return tables.has(path.join("\0")) ? withType(items, mapListType) : items;
  }
  if (value instanceof Date) return convertTomlDate(value as TomlDate);
  if (value === null || typeof value !== "object") return value;
  const result: GoMap = {};
  for (const [key, item] of Object.entries(value)) setEntry(result, key, convertToml(item, [...path, key], tables));
  return result;
}

/** Times without a zone get the local offset of today, and a zone whose name tells what was missing. */
function convertTomlDate(date: TomlDate): GoTime {
  const text = date.toISOString();
  const { offset } = getLocalZone().lookup(Math.floor(Date.now() / 1000));
  if (date.isDate()) return parseGoTime("2006-01-02", text, createFixedZone("date-local", offset));
  if (date.isTime()) return parseGoTime("15:04:05.999999999", text, createFixedZone("time-local", offset));
  if (date.isLocal()) return parseGoTime("2006-01-02T15:04:05.999999999", text, createFixedZone("datetime-local", offset));
  return parseGoTime("2006-01-02T15:04:05.999999999Z07:00", text, utc);
}

const strictJsonFunctions: Readonly<Record<string, TemplateFunction>> = {
  mustToJson: define(["any"], (value) => encodeTemplateJson(value)),
  mustToPrettyJson: define(["any"], (value) => encodeTemplateJson(value, { indent: true })),
  mustToRawJson: define(["any"], (value) => encodeTemplateJson(value, { keepsHtml: true })),
  mustFromJson: define(["string"], (source) => readJson(source, { kind: "any" })),
};

/** Sprig's functions for JSON. */
export const jsonFunctions: Readonly<Record<string, TemplateFunction>> = {
  ...strictJsonFunctions,
  toJson: define(["any"], orEmpty(encodeTemplateJson)),
  toPrettyJson: define(["any"], orEmpty((value) => encodeTemplateJson(value, { indent: true }))),
  toRawJson: define(["any"], (value) => encodeTemplateJson(value, { keepsHtml: true })),
  fromJson: define(["string"], (source) => {
    try {
      return readJson(source, { kind: "any" });
    } catch {
      return null;
    }
  }),
};

/** Helm's own functions for documents, some of which replace those of sprig. */
export const documentFunctions: Readonly<Record<string, TemplateFunction>> = {
  fromJson: define(["string"], (source) => readMap(() => readJson(source, goAnyMap) ?? nilOf(mapType))),
  fromJsonArray: define(["string"], (source) => readList(() => readJson(source, goAnyList) ?? nilOf(listType))),
  toYaml: define(["any"], orEmpty(encodeTemplateYaml)),
  mustToYaml: define(["any"], encodeTemplateYaml),
  toYamlPretty: define(["any"], orEmpty(encodeTemplateYamlPretty)),
  fromYaml: define(["string"], (source) => readMap(() => decodeHelmYaml(toValidText(source), goAnyMap) ?? {})),
  fromYamlArray: define(["string"], (source) => readList(() => decodeHelmYaml(toValidText(source), goAnyList) ?? [])),
  toToml: define(["any"], (value) => {
    requireValue(value);
    try {
      return encodeToml(value);
    } catch (error) {
      return getMessage(error);
    }
  }),
  mustToToml: define(["any"], (value) => {
    requireValue(value);
    return encodeToml(value);
  }),
  fromToml: define(["string"], (source) => readMap(() => readToml(toValidText(source)))),
};
