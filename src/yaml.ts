import { parseDocument, Scalar, stringify } from "yaml";

export type Values = Record<string, unknown>;

export interface YamlParserErrorLike {
  readonly code?: string;
  readonly linePos?: readonly { readonly line: number }[];
  readonly message: string;
}

export interface YamlParseOptions {
  readonly preserveFloat64Numbers?: boolean;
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
  const document = parseDocument(source.replace(/^\uFEFF/, ""), {
    uniqueKeys: false,
    version: "1.2",
  });

  if (document.errors.length > 0) {
    throw new Error(`cannot load ${fileName}: error converting YAML to JSON: ${formatHelmYamlParserError(document.errors[0] ?? { message: "invalid YAML" })}`);
  }

  return document.toJS(options.preserveFloat64Numbers
    ? { reviver: (_key, value: unknown) => typeof value === "number" ? Number.isFinite(value) ? new Number(value) : null : value }
    : undefined);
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
  return stringify(value);
}

export function stringifyChartMetadata(metadata: Record<string, unknown>): string {
  return stringify(quoteChartMetadataValues(metadata), { sortMapEntries: true, indentSeq: false });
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
