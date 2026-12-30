import { decodeGoBase64 } from "./go-encoding.js";
import { errorMessage } from "../go-errors.js";
import { formatGoFloat } from "../go-float.js";
import { decodeYaml, yamlToJsonValue, type YamlValue } from "../yaml/go-yaml.js";
import { quoteGoString } from "../go-quote.js";
import { compareUtf8 } from "../../string-order.js";

/*
 * Decodes YAML into typed fields the way Helm does: YAML becomes JSON, and Go's JSON decoder fills a
 * struct. Numbers and booleans turn into text where the field is a string, field names match in any
 * case, unknown fields are ignored, and the first wrong type is reported with Go's wording.
 */

export type GoType =
  | { readonly kind: "bool" | "any" | "time" | "bytes" }
  | { readonly kind: "string"; readonly name?: string }
  | { readonly kind: "int"; readonly name: string }
  | { readonly kind: "list" | "map"; readonly element: GoType; readonly name: string }
  | GoStructType;

export interface GoStructType {
  readonly kind: "struct";
  readonly name: string;
  readonly type: string;
  readonly fields: Readonly<Record<string, GoType>>;
  /** A struct whose fields count as fields of this one. */
  readonly embedded?: GoStructType;
}

export const goString: GoType = { kind: "string" };
export const goBool: GoType = { kind: "bool" };
export const goAny: GoType = { kind: "any" };
/** A time.Time, kept as its RFC 3339 text. */
export const goTime: GoType = { kind: "time" };
/** A []byte, written as Base64 text and decoded to a Buffer. */
export const goBytes: GoType = { kind: "bytes" };
export const goAnyList: GoType = { kind: "list", element: goAny, name: "[]interface {}" };
export const goStringList: GoType = { kind: "list", element: goString, name: "[]string" };
export const goStringMap: GoType = { kind: "map", element: goString, name: "map[string]string" };

export interface DecodeHelmYamlOptions {
  /** Fields of this earlier result keep their value when the document does not mention them. */
  readonly earlier?: unknown;
  /** Also refuse duplicate keys and unknown fields. */
  readonly strict?: boolean;
  /** Match field names only when the case is the same, as Kubernetes does. */
  readonly caseSensitive?: boolean;
}

/** Decodes the first YAML document. Fields that are missing or null are left out of the result. */
export function decodeHelmYaml(source: string, type: GoType, options: DecodeHelmYamlOptions = {}): unknown {
  let value: YamlValue | undefined;
  try {
    value = decodeYaml(source, { strict: options.strict ?? false });
    if (type.kind === "any") return yamlToJsonValue(value);
    value = convertScalars(value ?? null, type);
  } catch (error) {
    throw new Error(`error converting YAML to JSON: ${errorMessage(error)}`, { cause: error });
  }
  try {
    return decodeJsonValue(value, type, options);
  } catch (error) {
    throw new Error(`error unmarshaling JSON: while decoding JSON: ${errorMessage(error)}`, { cause: error });
  }
}

/** Fills a type from a parsed JSON value. Numbers do not turn into text here. */
export function decodeJsonValue(value: unknown, type: GoType, options: DecodeHelmYamlOptions = {}): unknown {
  const decoder = new GoDecoder(options);
  const result = decoder.decode(value, type, "", [], options.earlier);
  if (decoder.error !== undefined) throw new Error(decoder.error);
  return result;
}

/**
 * Turns numbers and booleans into text where the type wants text, as Helm's YAML package does, and
 * refuses the numbers that JSON does not have.
 */
function convertScalars(value: YamlValue, type: GoType | undefined): YamlValue {
  if (value === null || typeof value === "string") return value;
  if (typeof value !== "object") {
    if (type?.kind === "string") return scalarText(value);
    if (typeof value === "number") yamlToJsonValue(value);
    return value;
  }
  if (Array.isArray(value)) {
    const element = type?.kind === "list" ? type.element : undefined;
    return value.map((item) => convertScalars(item, element));
  }
  const result: Record<string, YamlValue> = {};
  for (const [key, item] of Object.entries(value).sort(([left], [right]) => compareUtf8(left, right))) {
    let itemType: GoType | undefined;
    if (type?.kind === "struct") {
      const field = findField(type, key);
      // Go only looks at the embedded struct as a whole here, and not at its field.
      itemType = field?.embedded ? type.embedded : field?.type;
    } else if (type?.kind === "map") itemType = type.element;
    setField(result, key, convertScalars(item, itemType));
  }
  return result;
}

interface GoField {
  readonly name: string;
  readonly type: GoType;
  readonly embedded: boolean;
}

function findField(struct: GoStructType, key: string, caseSensitive = false): GoField | undefined {
  const own = struct.fields[key];
  if (own !== undefined && Object.hasOwn(struct.fields, key)) return { name: key, type: own, embedded: false };
  const inner = struct.embedded?.fields[key];
  if (inner !== undefined && struct.embedded && Object.hasOwn(struct.embedded.fields, key)) return { name: key, type: inner, embedded: true };
  if (caseSensitive) return undefined;

  const folded = key.toLowerCase();
  for (const [name, type] of Object.entries(struct.fields)) if (name.toLowerCase() === folded) return { name, type, embedded: false };
  for (const [name, type] of Object.entries(struct.embedded?.fields ?? {})) if (name.toLowerCase() === folded) return { name, type, embedded: true };
  return undefined;
}

class GoDecoder {
  /** Go keeps decoding after a wrong type and reports the first one. */
  error: string | undefined;

  constructor(private readonly options: DecodeHelmYamlOptions) {}

  decode(value: unknown, type: GoType, structName: string, path: readonly string[], earlier?: unknown): unknown {
    if (value === null || value === undefined) return type.kind === "list" || type.kind === "map" ? undefined : earlier;
    switch (type.kind) {
      case "any":
        return yamlToJsonValue(value as YamlValue);
      case "string":
        return typeof value === "string" ? value : this.fail(value, type.name ?? "string", structName, path);
      case "bool":
        return typeof value === "boolean" ? value : this.fail(value, "bool", structName, path);
      case "int":
        return typeof value === "bigint" || Number.isInteger(value) ? Number(value) : this.fail(value, type.name, structName, path);
      case "bytes":
        if (typeof value === "string") return this.decodeBase64(value);
        if (!Array.isArray(value)) return this.fail(value, "[]uint8", structName, path);
        // Go also takes a list of numbers.
        return Buffer.from(value.map((item) => Number(this.decode(item, { kind: "int", name: "uint8" }, structName, path) ?? 0)));
      case "time": {
        const problem = typeof value === "string" ? describeInvalidTime(value) : "Time.UnmarshalJSON: input is not a JSON string";
        if (problem === undefined) return value;
        // A time reads itself, and Go stops at once when that fails.
        throw new Error(problem);
      }
      case "list": {
        if (!Array.isArray(value)) return this.fail(value, type.name, structName, path);
        const earlierItems: readonly unknown[] = Array.isArray(earlier) ? earlier : [];
        return value.map((item, index) =>
          (item === null ? undefined : this.decode(item, type.element, structName, path, earlierItems[index])) ?? emptyValue(type.element));
      }
      case "map": {
        if (!isMapping(value)) return this.fail(value, type.name, structName, path);
        const result: Record<string, unknown> = isMapping(earlier) ? { ...earlier } : {};
        for (const [key, item] of Object.entries(value)) {
          setField(result, key, this.decode(item, type.element, structName, path) ?? emptyValue(type.element));
        }
        return result;
      }
      case "struct": {
        if (!isMapping(value)) return this.fail(value, type.type, structName, path);
        const result: Record<string, unknown> = isMapping(earlier) ? { ...earlier } : {};
        for (const [key, item] of Object.entries(value)) {
          const field = findField(type, key, this.options.caseSensitive);
          if (field === undefined) {
            if (this.options.strict) this.error ??= `json: unknown field ${quoteGoString(key)}`;
            continue;
          }
          const fieldPath = field.embedded && type.embedded ? [...path, type.embedded.name, field.name] : [...path, field.name];
          const decoded = this.decode(item, field.type, type.name, fieldPath, result[field.name]);
          if (decoded !== undefined) setField(result, field.name, decoded);
          else delete result[field.name];
        }
        return result;
      }
    }
  }

  private decodeBase64(text: string): Buffer | undefined {
    try {
      return decodeGoBase64(Buffer.from(text));
    } catch (error) {
      this.error ??= errorMessage(error);
      return undefined;
    }
  }

  private fail(value: unknown, type: string, structName: string, path: readonly string[]): undefined {
    const location = path.length === 0 ? "Go value" : `Go struct field ${structName}.${path.join(".")}`;
    this.error ??= `json: cannot unmarshal ${jsonTypeName(value)} into ${location} of type ${type}`;
    return undefined;
  }
}

/** Explains why Go cannot read an RFC 3339 time, or returns undefined when it can. */
function describeInvalidTime(text: string): string | undefined {
  const layout = "2006-01-02T15:04:05Z07:00";
  const steps: readonly (readonly [part: string, pattern: RegExp, minimum?: number, maximum?: number, name?: string])[] = [
    ["2006", /^\d{4}/u], ["-", /^-/u], ["01", /^\d{2}/u, 1, 12, "month"], ["-", /^-/u], ["02", /^\d{2}/u, 1, 31, "day"], ["T", /^T/u],
    ["15", /^\d{1,2}/u, 0, 23, "hour"], [":", /^:/u], ["04", /^\d{2}/u, 0, 59, "minute"], [":", /^:/u],
    ["05", /^\d{2}(?:[.,]\d+)?/u, 0, 59.999_999_999_9, "second"], ["Z07:00", /^(?:Z|[+-]\d{2}:\d{2})/u],
  ];
  let rest = text;
  const numbers: number[] = [];
  let outOfRange: string | undefined;
  for (const [part, pattern, minimum = 0, maximum = Infinity, name] of steps) {
    const match = pattern.exec(rest)?.[0];
    if (match === undefined) return `parsing time ${quoteGoString(text)} as ${quoteGoString(layout)}: cannot parse ${quoteGoString(rest)} as ${quoteGoString(part)}`;
    const number = Number(match.replace(",", "."));
    numbers.push(number);
    if (name !== undefined && (number < minimum || number > maximum)) {
      if (name !== "day") return `parsing time ${quoteGoString(text)}: ${name} out of range`;
      outOfRange = name;
    }
    rest = rest.slice(match.length);
  }
  if (rest !== "") return `parsing time ${quoteGoString(text)}: extra text: ${quoteGoString(rest)}`;
  const [year = 0, , month = 1, , day = 1] = numbers;
  if (outOfRange !== undefined || day > new Date(Date.UTC(2000 + year % 400, month, 0)).getUTCDate()) return `parsing time ${quoteGoString(text)}: day out of range`;
  return undefined;
}

function emptyValue(type: GoType): unknown {
  return type.kind === "string" ? "" : type.kind === "bool" ? false : type.kind === "int" ? 0 : null;
}

function jsonTypeName(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  return typeof value === "number" || typeof value === "bigint" ? "number" : "object";
}

function scalarText(value: number | bigint | boolean): string {
  return typeof value === "number" ? formatGoFloat(value, "g", -1, 32) : String(value);
}

function setField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
