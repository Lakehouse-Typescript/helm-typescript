import { errorMessage } from "../go-errors.js";
import { fromDayNumber } from "../time/go-calendar.js";
import { goStringToBytes, hasInvalidBytes, replaceInvalidBytes } from "../go-string.js";
import { GoTime, rfc3339Nano } from "../time/go-time.js";
import {
  durationType, getItems, GoComplex, GoFunctionValue, GoInteger, GoStruct, isList, sortedKeys, typeOf, type GoMap, type GoType,
} from "../go-values.js";
import { encodeYaml, encodeYamlPretty, PlainYamlText } from "../yaml/go-yaml-emitter.js";

/* Writes template values as JSON and YAML like the encoders that Helm uses. */

type Format = "json" | "yaml";

/** Replaces a value by the one that stands for it in a document. A struct becomes a Map, and items stay as they are. */
function simplify(value: unknown, format: Format): unknown {
  if (value === null || value === undefined) return null;
  const type = typeOf(value);
  if (typeof value !== "object") {
    if (format === "json" && typeof value === "number" && !Number.isFinite(value)) throw new Error(`json: unsupported value: ${Number.isNaN(value) ? "NaN" : value > 0 ? "+Inf" : "-Inf"}`);
    return value;
  }
  if (value instanceof GoInteger) return format === "yaml" && type === durationType ? durationType.toText?.(value as never) : value.value;
  if (value instanceof GoComplex || value instanceof GoFunctionValue) {
    throw new Error(format === "json" ? `json: unsupported type: ${type?.name}` : `cannot marshal type: ${type?.name}`);
  }
  if (value instanceof GoTime) return simplifyTime(value, format);
  if (value instanceof GoStruct) return type?.isWrittenAsText ? type.toText?.(value as never) : getFields(value, format);
  if (isList(value)) {
    if (format === "json" && type?.isNil) return null;
    return format === "json" && value instanceof Uint8Array ? Buffer.from(value).toString("base64") : getItems(value);
  }
  return format === "json" && type?.isNil ? null : value;
}

function simplifyTime(time: GoTime, format: Format): unknown {
  const text = time.format(rfc3339Nano);
  if (format === "yaml") return new PlainYamlText(text);
  const { year } = fromDayNumber(time.local.days);
  if (year < 0 || year > 9999) {
    throw new Error("json: error calling MarshalJSON for type time.Time: Time.MarshalJSON: year outside of range [0,9999]");
  }
  return text;
}

function getFields({ type, fields }: GoStruct, format: Format): ReadonlyMap<string, unknown> {
  const result = new Map<string, unknown>();
  for (const { name, json, omitEmpty } of type.fields ?? []) {
    if (!/^\p{Lu}/u.test(name) || format === "json" && omitEmpty && fields[name] === "") continue;
    result.set(format === "json" ? json ?? name : name.toLowerCase(), fields[name]);
  }
  return result;
}

/** Remembers the lists and maps around a value, to notice one that contains itself. */
class Ancestors {
  private readonly values = new Set<object>();

  enter<T>(value: object, type: GoType | undefined, action: () => T): T {
    if (this.values.has(value)) throw new Error(`json: unsupported value: encountered a cycle via ${type?.name ?? "interface {}"}`);
    this.values.add(value);
    const result = action();
    this.values.delete(value);
    return result;
  }
}

/** Turns typed values into those that the YAML encoder knows. */
function toPlainValue(value: unknown, format: Format, ancestors: Ancestors): unknown {
  const simple = simplify(value, format);
  if (typeof simple === "string" && hasInvalidBytes(simple)) {
    return format === "json" ? replaceInvalidBytes(simple) : new PlainYamlText(`!!binary ${goStringToBytes(simple).toString("base64")}`);
  }
  if (simple === null || typeof simple !== "object" || simple instanceof PlainYamlText) return simple;
  return ancestors.enter(value as object, typeOf(value), () => {
    if (Array.isArray(simple)) return simple.map((item) => toPlainValue(item, format, ancestors));
    if (simple instanceof Map) {
      const entries = Array.from(simple as ReadonlyMap<string, unknown>, ([name, item]) => [name, toPlainValue(item, format, ancestors)] as const);
      // The keys of JSON lose their order on the way to YAML.
      return format === "json" ? Object.fromEntries(entries) : new Map(entries);
    }
    const entries = Object.entries(simple).map(([key, item]) => [format === "json" ? replaceInvalidBytes(key) : key, toPlainValue(item, format, ancestors)] as const);
    return Object.fromEntries(entries);
  });
}

/** Encodes a value like json.Marshal, or like json.MarshalIndent with two spaces. */
export function encodeTemplateJson(value: unknown, options: { readonly indent?: boolean; readonly keepsHtml?: boolean } = {}): string {
  const ancestors = new Ancestors();
  const writeText = (text: string): string => {
    let quoted = JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
    // JavaScript escapes an invalid byte as the half of a character that stands for it.
    if (hasInvalidBytes(text)) quoted = quoted.replace(/\\(?:udc[89a-f][\da-f]|.)/gu, (escape) => escape.length > 2 ? "\\ufffd" : escape);
    return options.keepsHtml ? quoted : quoted.replace(/[<>&]/gu, (character) => `\\u00${character.charCodeAt(0).toString(16)}`);
  };
  const writeGroup = (parts: readonly string[], [open, close]: readonly [string, string], indent: string): string => {
    if (parts.length === 0) return open + close;
    return options.indent ? `${open}\n${indent}  ${parts.join(`,\n${indent}  `)}\n${indent}${close}` : `${open}${parts.join(",")}${close}`;
  };
  const write = (item: unknown, indent: string): string => {
    const simple = simplify(item, "json");
    if (typeof simple === "string") return writeText(simple);
    if (Object.is(simple, -0)) return "-0";
    if (simple === null || typeof simple !== "object") return String(simple);
    return ancestors.enter(item as object, typeOf(item), () => {
      const inner = `${indent}  `;
      if (Array.isArray(simple)) return writeGroup(simple.map((child) => write(child, inner)), ["[", "]"], indent);
      const entries: readonly (readonly [string, unknown])[] = simple instanceof Map ? Array.from(simple as ReadonlyMap<string, unknown>)
        : sortedKeys(simple as GoMap).map((key) => [key, (simple as GoMap)[key]]);
      const separator = options.indent ? ": " : ":";
      return writeGroup(entries.map(([key, child]) => writeText(key) + separator + write(child, inner)), ["{", "}"], indent);
    });
  };
  return write(value, "");
}

/** Encodes a value like Helm's toYaml, which goes through JSON. */
export function encodeTemplateYaml(value: unknown): string {
  let plain: unknown;
  try {
    plain = toPlainValue(value, "json", new Ancestors());
  } catch (error) {
    throw new Error(`error marshaling into JSON: ${errorMessage(error)}`, { cause: error });
  }
  return encodeYaml(plain).replace(/\n$/u, "");
}

/** Encodes a value like Helm's toYamlPretty, which uses go-yaml v3 without JSON. */
export function encodeTemplateYamlPretty(value: unknown): string {
  return encodeYamlPretty(toPlainValue(value, "yaml", new Ancestors())).replace(/\n$/u, "");
}

