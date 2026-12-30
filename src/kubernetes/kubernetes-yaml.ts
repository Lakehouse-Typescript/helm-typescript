import { decodeHelmYaml, decodeJsonValue, type GoType } from "../compat/encoding/go-decode.js";
import { errorMessage } from "../compat/go-errors.js";
import { encodeGoJson, GoJsonSyntaxError, parseGoJson, scanJsonValue, skipSpace as skipJsonSpace } from "../compat/encoding/go-json.js";
import { trimGoSpaceStart } from "../compat/go-string.js";
import { decodeYaml, yamlToJsonValue, type YamlValue } from "../compat/yaml/go-yaml.js";
import { parseKubernetesJson } from "./kubernetes-json.js";
import { isRecord, setField } from "../record.js";
import { compareUtf8 } from "../string-order.js";
import { readYamlDocuments } from "../yaml.js";

/**
 * Reads the documents of a YAML or JSON stream one by one, like the YAMLOrJSONDecoder of Kubernetes.
 * An empty document gives undefined, and the first wrong one throws.
 */
export function decodeKubernetesDocuments(source: string, type: GoType): Generator<unknown, void> {
  return decodeDocuments(source, {
    fromJson: (text) => decodeJsonValue(parseGoJson(text), type),
    fromYaml: (text) => decodeHelmYaml(text, type),
  });
}

/** Reads the objects of a manifest, each with its JSON text. Empty documents are left out. */
export function* readKubernetesDocuments(source: string): Generator<{ readonly object: unknown; readonly text: string }, void> {
  const documents = decodeDocuments(source, {
    fromJson: (text) => ({ object: parseKubernetesJson(text), text }),
    fromYaml: (text) => {
      const object = parseManifestYaml(text);
      return { object, text: encodeGoJson(object) };
    },
  });
  for (const document of documents) if (document.object !== null) yield document;
}

interface DocumentDecoders<T> {
  readonly fromJson: (text: string) => T;
  readonly fromYaml: (text: string) => T;
}

function* decodeDocuments<T>(source: string, { fromJson, fromYaml }: DocumentDecoders<T>): Generator<T, void> {
  let rest = source;
  let jsonError: unknown;
  if (trimGoSpaceStart(source).startsWith("{")) {
    const bytes = Buffer.from(source);
    let offset = 0;
    for (let count = 0; ; count += 1) {
      // Only inspect the next separator. Decoding the entire unread suffix
      // for every document makes a stream of adjacent objects quadratic.
      if (skipJsonSpace(bytes, offset) === bytes.length) return;
      let end: number;
      let value: T;
      try {
        end = scanJsonValue(bytes, offset);
        value = fromJson(bytes.toString("utf8", offset, end));
      } catch (error) {
        rest = bytes.toString("utf8", offset);
        // The stream also accepts trailing Unicode whitespace outside JSON.
        if (trimGoSpaceStart(rest) === "") return;
        if (count > 1) throw error;
        jsonError = error;
        break;
      }
      yield value;
      offset = end;
    }
    rest = rest.replace(/^[^\S\n]*\n?/u, "");
  }

  const documents = readYamlDocuments(rest);
  while (true) {
    let next: IteratorResult<string, void>;
    let value: T;
    try {
      next = documents.next();
      if (next.done) return;
      value = fromYaml(next.value);
    } catch (error) {
      throw jsonError === undefined ? error : describeJsonError(jsonError);
    }
    // Go keeps the JSON error only for the first document that it reads as YAML.
    jsonError = undefined;
    yield value;
  }
}

/** Unlike most of Helm, manifests keep whole numbers that are too large for a JavaScript number. */
function parseManifestYaml(text: string): unknown {
  try {
    return toManifestValue(decodeYaml(text));
  } catch (error) {
    throw new Error(`error converting YAML to JSON: ${errorMessage(error)}`, { cause: error });
  }
}

function toManifestValue(value: YamlValue | undefined): unknown {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  if (Array.isArray(value)) return value.map(toManifestValue);
  if (!isRecord(value)) return yamlToJsonValue(value);
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort(compareUtf8)) setField(result, key, toManifestValue(value[key] as YamlValue));
  return result;
}

function describeJsonError(error: unknown): Error {
  if (!(error instanceof GoJsonSyntaxError)) return error instanceof Error ? error : new Error(String(error));
  if (error.message === "unexpected end of JSON input") return new Error("unexpected EOF", { cause: error });
  return new Error(`json: offset ${error.offset}: ${error.message}`, { cause: error });
}
