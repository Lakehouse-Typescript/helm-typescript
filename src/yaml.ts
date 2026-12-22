import { parseAllDocuments, Scalar, stringify, type Document } from "yaml";

export type Values = Record<string, unknown>;

export interface YamlParserErrorLike {
  readonly code?: string;
  readonly linePos?: readonly { readonly line: number }[];
  readonly message: string;
}

export interface YamlParseOptions {
  readonly preserveFloat64Numbers?: boolean;
}

export function parseHelmYamlDocuments(source: string, preserveLargeIntegers = false): ReturnType<typeof parseAllDocuments> {
  return parseAllDocuments(source.replace(/^\uFEFF/u, ""), {
    uniqueKeys: false,
    intAsBigInt: preserveLargeIntegers,
    version: "1.1",
    customTags: (tags) => tags.filter((tag) => typeof tag === "string" ||
      (tag.format !== "TIME" && tag.tag !== "tag:yaml.org,2002:timestamp")),
  });
}

export function yamlDocumentValue(document: Document, preserveLargeIntegers = false): unknown {
  const value: unknown = document.toJS({ maxAliasCount: 1_000 });
  if (!preserveLargeIntegers) return value;
  const seen = new WeakMap<object, unknown>();
  const normalize = (item: unknown): unknown => {
    if (typeof item === "bigint") return item >= BigInt(Number.MIN_SAFE_INTEGER) && item <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(item) : item;
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return seen.get(item);
    const result: unknown[] | Record<string, unknown> = Array.isArray(item) ? [] : {};
    seen.set(item, result);
    for (const [key, child] of Object.entries(item)) Object.defineProperty(result, key, { value: normalize(child), enumerable: true, writable: true, configurable: true });
    return result;
  };
  return normalize(value);
}

export function formatHelmYamlParserError(error: YamlParserErrorLike): string {
  let line = error.linePos?.[0]?.line ?? 1;
  let reason: string;
  if (error.code === "BAD_INDENT" && /Flow (?:sequence|map)/u.test(error.message)) {
    line = Math.max(1, line - 1);
    const sourceLine = error.message.match(/\n\n([^\n]*)\n\n\^/u)?.[1] ?? "";
    const flowSequenceContent = sourceLine.slice(sourceLine.lastIndexOf("[") + 1).trim();
    reason = /Flow sequence/u.test(error.message) && flowSequenceContent !== "" && !flowSequenceContent.endsWith(",")
      ? "did not find expected ',' or ']'"
      : "did not find expected node content";
  } else if (error.code === "BAD_INDENT") {
    line = Math.max(1, line - 1);
    reason = "did not find expected '-' indicator";
  } else if (error.code === "MISSING_CHAR" && error.message.includes("Implicit map keys")) {
    line += 1;
    reason = "could not find expected ':'";
  } else {
    reason = error.message.trim().split("\n")[0]?.replace(/ at line \d+, column \d+:?$/u, "") ?? "invalid YAML";
  }
  return `yaml: line ${line}: ${reason}`;
}

export function parseYamlDocument(source: string, fileName: string, options: YamlParseOptions = {}): unknown {
  const document = parseHelmYamlDocuments(source)[0];
  if (!document) return null;

  if (document.errors.length > 0) {
    throw new Error(`cannot load ${fileName}: error converting YAML to JSON: ${formatHelmYamlParserError(document.errors[0] ?? { message: "invalid YAML" })}`);
  }

  const value = yamlDocumentValue(document);
  return options.preserveFloat64Numbers ? wrapFloatNumbers(value) : value;
}

function wrapFloatNumbers(value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? new Number(value) : null;
  if (Array.isArray(value)) return value.map(wrapFloatNumbers);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, wrapFloatNumbers(child)]));
  }
  return value;
}

export function parseYamlValues(source: string, fileName: string): Values {
  let values: Values = {};
  for (const document of parseHelmYamlDocuments(source)) {
    if (document.errors.length > 0) {
      throw new Error(`cannot load ${fileName}: error converting YAML to JSON: ${formatHelmYamlParserError(document.errors[0] ?? { message: "invalid YAML" })}`);
    }
    const value = yamlDocumentValue(document);
    if (value === null) continue;
    if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${fileName} must contain a mapping`);
    values = mergeValueDocuments(values, value as Values);
  }
  return values;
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

export function parseYamlMap(source: string, fileName: string, options: YamlParseOptions = {}): Values {
  const value = parseYamlDocument(source, fileName, options);
  const unsupportedNumber = findUnsupportedYamlNumber(value);
  if (unsupportedNumber !== undefined) {
    throw new Error(`cannot load ${fileName}: cannot unmarshal yaml document: error converting YAML to JSON: json: unsupported value: ${unsupportedNumber}`);
  }
  if (value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${fileName} must contain a mapping`);
  }

  return value as Values;
}

function findUnsupportedYamlNumber(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Number.POSITIVE_INFINITY) return "+Inf";
    if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const unsupported = findUnsupportedYamlNumber(item);
      if (unsupported !== undefined) return unsupported;
    }
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      const unsupported = findUnsupportedYamlNumber(item);
      if (unsupported !== undefined) return unsupported;
    }
  }
  return undefined;
}

export function stringifyYaml(value: unknown): string {
  return stringify(value, { version: "1.1" });
}

export function stringifyChartMetadata(metadata: Record<string, unknown>): string {
  return stringify(quoteChartMetadataValues(metadata), { version: "1.1", sortMapEntries: true, indentSeq: false });
}

function quoteChartMetadataValues(value: unknown): unknown {
  if (typeof value === "string" && value.startsWith(">") && !value.includes("\n")) {
    const scalar = new Scalar(value);
    scalar.type = Scalar.QUOTE_SINGLE;
    return scalar;
  }
  if (Array.isArray(value)) return value.map(quoteChartMetadataValues);
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, quoteChartMetadataValues(child)]));
  }
  return value;
}
