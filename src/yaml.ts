import { decodeHelmYaml, goAny } from "./compat/encoding/go-decode.js";
import { decodeYaml, yamlToJsonValue } from "./compat/yaml/go-yaml.js";
import { encodeYaml } from "./compat/yaml/go-yaml-emitter.js";
import { trimGoSpace } from "./compat/go-string.js";

export type Values = Record<string, unknown>;

/**
 * Reads the first document of a YAML text the way Helm does (YAML 1.1). An empty text gives null.
 * `fileName` is only used in error messages.
 */
export function parseYamlDocument(source: string, fileName: string): unknown {
  try {
    return yamlToJsonValue(decodeYaml(source));
  } catch (error) {
    throw new Error(`cannot load ${fileName}: error converting YAML to JSON: ${errorText(error)}`, { cause: error });
  }
}

/** Reads the first document of a YAML text, which must be a mapping or empty. */
export function parseYamlMap(source: string, fileName: string): Values {
  const value = parseYamlDocument(source, fileName);
  if (value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${fileName} must contain a mapping`);
  return value as Values;
}

/** Writes a value as YAML with sorted keys, in the same layout as Helm. */
export function stringifyYaml(value: unknown): string {
  return encodeYaml(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mergeValueDocuments(base: Values, overrides: Values): Values {
  const result = { ...base };
  const isMap = (item: unknown): item is Values => item !== null && typeof item === "object" && !Array.isArray(item);
  for (const [key, value] of Object.entries(overrides)) {
    const existing = result[key];
    Object.defineProperty(result, key, {
      value: isMap(existing) && isMap(value) ? mergeValueDocuments(existing, value) : value,
      writable: true, enumerable: true, configurable: true,
    });
  }
  return result;
}

/**
 * Reads a values file like Helm: the text may hold several documents, and a later one overrides an
 * earlier one. Line breaks are normalized, as Helm reads the text line by line.
 */
export function parseHelmValues(source: string): Values {
  let values: Values = {};
  const documents = readYamlDocuments(source);
  while (true) {
    let next: IteratorResult<string, void>;
    try {
      next = documents.next();
    } catch (error) {
      throw new Error(`error reading yaml document: ${errorText(error)}`, { cause: error });
    }
    if (next.done) return values;
    let value: unknown;
    try {
      value = decodeHelmYaml(next.value, { kind: "map", element: goAny, name: "map[string]interface {}" });
    } catch (error) {
      throw new Error(`cannot unmarshal yaml document: ${errorText(error)}`, { cause: error });
    }
    if (value !== undefined) values = mergeValueDocuments(values, value as Values);
  }
}

/**
 * Splits a YAML stream at lines that start with `---`, like the YAMLReader of Kubernetes. A wrong
 * separator is only reported once the documents before it have been read.
 */
export function* readYamlDocuments(source: string): Generator<string, void> {
  let document = "";
  const lines = source.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("---")) {
      const rest = trimGoSpace(line.slice(3));
      if (rest !== "" && !rest.startsWith("#")) throw new Error(`invalid Yaml document separator: ${rest}`);
      if (document !== "") {
        yield document;
        document = "";
        continue;
      }
    }
    document += `${line}\n`;
  }
  if (document !== "") yield document;
}
