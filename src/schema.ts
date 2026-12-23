import { Ajv, type AnySchema, type AnySchemaObject } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as formatsModule from "ajv-formats";
import { createRequire } from "node:module";
import { RE2JS } from "re2js";
import type { HelmChart } from "./chart.js";
import { enabledChartDependencies } from "./render.js";
import type { Values } from "./yaml.js";

export type SingleSchemaValidation =
  | { readonly errors: readonly string[] }
  | { readonly error: string; readonly errorType: "parse" | "validate" | "external" };

export interface SchemaValidationOptions {
  readonly onWarning?: (message: string) => void;
}

const require = createRequire(import.meta.url);
const AjvDraft04 = require("ajv-draft-04") as typeof Ajv;
const warnedUrnReferences = new Set<string>();
const draft6MetaSchema = require("ajv/dist/refs/json-schema-draft-06.json") as AnySchemaObject;
const compileRe2 = Object.assign((pattern: string, _flags: string) => {
  const expression = RE2JS.compile(pattern);
  return { test: (value: string) => expression.test(value), toString: () => pattern };
}, { code: "compileRe2" });

export function validateSingleSchema(
  schemaBuffer: Buffer,
  values: Values,
  options: SchemaValidationOptions = {},
): SingleSchemaValidation {
  let schema: unknown;
  try {
    schema = JSON.parse(schemaBuffer.toString("utf8")) as unknown;
  } catch (error) {
    return { error: errorMessage(error), errorType: "parse" };
  }

  const references = findSchemaReferences(schema);
  if (references.external !== undefined) {
    return {
      error: `failing loading ${JSON.stringify(references.external)}: external schema $ref resolution is not supported: ${references.external}`,
      errorType: "external",
    };
  }
  for (const reference of references.urns) {
    if (warnedUrnReferences.has(reference)) continue;
    warnedUrnReferences.add(reference);
    (options.onWarning ?? ((message) => process.stderr.write(message)))(
      `level=WARN msg="unresolved URN reference ignored; using permissive schema" urn=${reference}\n`,
    );
  }

  try {
    const schemaUri = isRecord(schema) && typeof schema.$schema === "string" ? schema.$schema : "";
    const draft = schemaUri === "" ? "draft-2020-12" : schemaDraftFromUri(schemaUri);
    const ajvOptions = {
      allErrors: true,
      strict: false,
      multipleOfPrecision: 12,
      validateFormats: draft === "draft-04" || draft === "draft-06" || draft === "draft-07",
      verbose: true,
      code: { regExp: compileRe2 },
    };
    let ajv: Ajv;
    if (draft === "draft-04") ajv = new AjvDraft04(ajvOptions);
    else if (draft === "draft-06") {
      ajv = new Ajv({ ...ajvOptions, meta: false });
      ajv.addMetaSchema(draft6MetaSchema);
    } else if (draft === "draft-2019-09") ajv = new Ajv2019(ajvOptions);
    else if (draft === "draft-2020-12") ajv = new Ajv2020(ajvOptions);
    else ajv = new Ajv(ajvOptions);
    const normalizedSchema = isRecord(schema) && draft !== undefined && schemaUri !== ""
      ? { ...schema, $schema: schemaDraftUri(draft) }
      : schema;
    const addFormats = formatsModule.default as unknown as (instance: Ajv) => Ajv;
    addFormats(ajv as unknown as Ajv);
    for (const reference of references.urns) ajv.addSchema(true, reference);
    const validator = ajv.compile(normalizedSchema as AnySchema);
    const normalizedValues = normalizeSchemaValue(values) as Values;
    if (validator(normalizedValues)) return { errors: [] };
    return {
      errors: formatSchemaErrors(validator.errors ?? [], normalizedValues),
    };
  } catch (error) {
    return { error: errorMessage(error), errorType: "validate" };
  }
}

export function validateChartSchemas(
  chart: HelmChart,
  values: Values,
  options: SchemaValidationOptions = {},
): string | undefined {
  const messages: string[] = [];
  const validateChart = (currentChart: HelmChart, currentValues: Values): void => {
    const schema = currentChart.raw.get("values.schema.json");
    if (schema) {
      const validation = validateSingleSchema(schema, currentValues, options);
      if ("error" in validation) {
        const detail = validation.errorType === "external"
          ? validation.error
          : `unable to validate schema: ${validation.error}`;
        messages.push(`${currentChart.metadata.name}:\n${detail}\n`);
      } else if (validation.errors.length > 0) {
        messages.push(`${currentChart.metadata.name}:\n${validation.errors.join("\n")}\n`);
      }
    }

    for (const dependency of enabledChartDependencies(currentChart, currentValues)) {
      const dependencyValues = currentValues[dependency.name];
      validateChart(dependency.chart, isRecord(dependencyValues) ? dependencyValues : {});
    }
  };

  validateChart(chart, values);
  if (messages.length === 0) return undefined;
  return `values don't meet the specifications of the schema(s) in the following chart(s):\n${messages.join("")}`;
}

type JsonSchemaDraft = "draft-04" | "draft-06" | "draft-07" | "draft-2019-09" | "draft-2020-12";

function schemaDraftFromUri(schemaUri: string): JsonSchemaDraft | undefined {
  const normalizedUri = schemaUri.replace(/^https?:\/\//u, "http://").replace(/#$/u, "");
  switch (normalizedUri) {
    case "http://json-schema.org/draft-04/schema": return "draft-04";
    case "http://json-schema.org/draft-06/schema": return "draft-06";
    case "http://json-schema.org/draft-07/schema": return "draft-07";
    case "http://json-schema.org/draft/2019-09/schema": return "draft-2019-09";
    case "http://json-schema.org/draft/2020-12/schema": return "draft-2020-12";
    default: return undefined;
  }
}

function schemaDraftUri(draft: JsonSchemaDraft): string {
  switch (draft) {
    case "draft-04": return "http://json-schema.org/draft-04/schema#";
    case "draft-06": return "http://json-schema.org/draft-06/schema#";
    case "draft-07": return "http://json-schema.org/draft-07/schema#";
    case "draft-2019-09": return "https://json-schema.org/draft/2019-09/schema";
    case "draft-2020-12": return "https://json-schema.org/draft/2020-12/schema";
  }
}

function findSchemaReferences(schema: unknown): { readonly external?: string; readonly urns: readonly string[] } {
  const urns = new Set<string>();
  let external: string | undefined;
  const visit = (value: unknown): void => {
    if (external !== undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") {
        const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/u.exec(child)?.[1]?.toLowerCase();
        if (scheme === "file" || scheme === "http" || scheme === "https") {
          external = child;
          return;
        }
        if (scheme === "urn") urns.add(child);
      }
      visit(child);
      if (external !== undefined) return;
    }
  };
  visit(schema);
  return { ...(external === undefined ? {} : { external }), urns: [...urns] };
}

type SchemaError = NonNullable<ReturnType<Ajv["compile"]>["errors"]>[number];

function formatSchemaErrors(errors: readonly SchemaError[], values: Values, indent = ""): string[] {
  const consumed = new Set<SchemaError>();
  const blocks: { readonly index: number; readonly lines: readonly string[] }[] = [];

  errors.forEach((error, index) => {
    if (error.keyword !== "anyOf" && error.keyword !== "oneOf" && error.keyword !== "contains") return;
    const children = errors.filter((candidate) => candidate !== error
      && !consumed.has(candidate)
      && (candidate.instancePath === error.instancePath || candidate.instancePath.startsWith(`${error.instancePath}/`))
      && candidate.schemaPath.startsWith(`${error.schemaPath}/`));
    children.forEach((child) => consumed.add(child));
    consumed.add(error);
    const passingSchemas = (error.params as Record<string, unknown>).passingSchemas;
    const summary = error.keyword === "contains"
      ? "no items match contains schema"
      : error.keyword === "oneOf" && Array.isArray(passingSchemas) && passingSchemas.length > 0
        ? `'oneOf' failed, subschemas ${passingSchemas.slice(0, 2).join(", ")} matched`
        : error.keyword === "oneOf" ? "'oneOf' failed, none matched" : "'anyOf' failed";
    const childIndexes = children.map((child) => errors.indexOf(child));
    blocks.push({
      index: Math.min(index, ...childIndexes),
      lines: [formatErrorAt(error.instancePath, summary, indent), ...formatSchemaErrors(children, values, `${indent}  `)],
    });
  });

  const allOfGroups = new Map<string, { readonly basePath: string; readonly instancePath: string; readonly entries: SchemaError[]; firstIndex: number }>();
  errors.forEach((error, index) => {
    if (consumed.has(error)) return;
    const allOfIndex = error.schemaPath.indexOf("/allOf/");
    if (allOfIndex < 0) return;
    const basePath = error.schemaPath.slice(0, allOfIndex);
    const key = `${error.instancePath}\u0000${basePath}`;
    const group = allOfGroups.get(key) ?? { basePath, instancePath: error.instancePath, entries: [], firstIndex: index };
    group.entries.push(error);
    group.firstIndex = Math.min(group.firstIndex, index);
    allOfGroups.set(key, group);
  });
  for (const group of allOfGroups.values()) {
    const entries = group.entries.filter((error) => !consumed.has(error));
    if (entries.length === 0) continue;
    entries.forEach((error) => consumed.add(error));
    const nestedEntries = entries.map((error) => ({
      ...error,
      schemaPath: `${group.basePath}${error.schemaPath.slice(group.basePath.length).replace(/^\/allOf\/\d+/u, "")}`,
    }));
    blocks.push({
      index: group.firstIndex,
      lines: [formatErrorAt(group.instancePath, "'allOf' failed", indent), ...formatSchemaErrors(nestedEntries, values, `${indent}  `)],
    });
  }

  errors.forEach((error, index) => {
    if (consumed.has(error)) return;
    if (error.keyword === "if") {
      consumed.add(error);
      return;
    }
    if (error.keyword === "required" || error.keyword === "additionalProperties") {
      const group = errors.filter((candidate) => !consumed.has(candidate)
        && candidate.keyword === error.keyword
        && candidate.instancePath === error.instancePath
        && candidate.schemaPath === error.schemaPath);
      group.forEach((candidate) => consumed.add(candidate));
      const params = group.map((candidate) => candidate.params as Record<string, unknown>);
      const names = params.map((item) => String(item.missingProperty ?? item.additionalProperty ?? ""));
      if (error.keyword === "additionalProperties") names.sort();
      const details = error.keyword === "required"
        ? names.length === 1 ? `missing property ${quoteSchemaString(names[0] ?? "")}` : `missing properties ${names.map(quoteSchemaString).join(", ")}`
        : `additional properties ${names.map(quoteSchemaString).join(", ")} not allowed`;
      blocks.push({ index, lines: [formatErrorAt(error.instancePath, details, indent)] });
      return;
    }
    consumed.add(error);
    blocks.push({ index, lines: [formatSchemaError(error, values, indent)] });
  });

  return blocks.sort((left, right) => left.index - right.index).flatMap((block) => block.lines);
}

function formatSchemaError(error: SchemaError, values: Values, indent: string): string {
  const instancePath = error.instancePath;
  const params = error.params as Record<string, unknown>;
  const current = valueAtJsonPointer(values, instancePath);
  let message: string;
  switch (error.keyword) {
    case "type": {
      const expected = Array.isArray(params.type) ? params.type.join(" or ") : String(params.type ?? "valid");
      message = `got ${schemaValueType(current)}, want ${expected}`;
      break;
    }
    case "enum": message = formatEnumMessage(current, params.allowedValues); break;
    case "const": message = formatConstMessage(current, params.allowedValue); break;
    case "minimum":
    case "maximum": {
      const exclusive = params.comparison === (error.keyword === "minimum" ? ">" : "<");
      const keyword = exclusive ? (error.keyword === "minimum" ? "exclusiveMinimum" : "exclusiveMaximum") : error.keyword;
      message = `${keyword}: got ${String(current)}, want ${String(params.limit)}`;
      break;
    }
    case "exclusiveMinimum":
    case "exclusiveMaximum": message = `${error.keyword}: got ${String(current)}, want ${String(params.limit)}`; break;
    case "multipleOf": message = `multipleOf: got ${String(current)}, want ${String(params.multipleOf)}`; break;
    case "minProperties":
    case "maxProperties": message = `${error.keyword}: got ${isRecord(current) ? Object.keys(current).length : 0}, want ${String(params.limit)}`; break;
    case "minItems":
    case "maxItems": message = `${error.keyword}: got ${Array.isArray(current) ? current.length : 0}, want ${String(params.limit)}`; break;
    case "minLength":
    case "maxLength": message = `${error.keyword}: got ${typeof current === "string" ? [...current].length : 0}, want ${String(params.limit)}`; break;
    case "pattern": message = `${quoteSchemaString(String(current ?? ""))} does not match pattern ${quoteSchemaString(String(params.pattern ?? ""))}`; break;
    case "uniqueItems": {
      const indexes = [Number(params.i ?? 0), Number(params.j ?? 0)].sort((left, right) => left - right);
      message = `items at ${String(indexes[0])} and ${String(indexes[1])} are equal`;
      break;
    }
    case "contains": message = "no items match contains schema"; break;
    case "not": message = "'not' failed"; break;
    case "false schema": message = "false schema"; break;
    case "format": message = formatSchemaFormatError(current, params.format); break;
    default: message = `${error.keyword}: ${error.message ?? "is invalid"}`;
  }
  return formatErrorAt(instancePath, message, indent);
}

function formatEnumMessage(value: unknown, allowedValues: unknown): string {
  if (!Array.isArray(allowedValues)) return "'enum' failed";
  if (allowedValues.some((item) => item !== null && typeof item === "object")) return "'enum' failed";
  const formattedValues = allowedValues.map(displaySchemaValue);
  if (formattedValues.length === 1) return `value must be ${formattedValues[0]}`;
  return `value must be one of ${formattedValues.join(", ")}`;
}

function formatConstMessage(_value: unknown, allowedValue: unknown): string {
  if (allowedValue !== null && typeof allowedValue === "object") return "'const' failed";
  return `value must be ${displaySchemaValue(allowedValue)}`;
}

function displaySchemaValue(value: unknown): string {
  if (typeof value === "string") return quoteSchemaString(value);
  if (value !== null && typeof value === "object") return "value";
  return String(value);
}

function quoteSchemaString(value: string): string {
  const encoded = JSON.stringify(value);
  return `'${(encoded?.slice(1, -1) ?? value).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;
}

function formatSchemaFormatError(value: unknown, format: unknown): string {
  const stringValue = String(value ?? "");
  const formatName = String(format ?? "");
  let reason = "invalid value";
  if (formatName === "uri" || formatName === "uri-reference") {
    try {
      new URL(stringValue);
      reason = "invalid url";
    } catch {
      reason = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(stringValue) ? "invalid url" : "relative url";
    }
  } else if (formatName === "email") {
    reason = stringValue.includes("@") ? "invalid email" : "missing @";
  }
  return `${quoteSchemaString(stringValue)} is not valid ${formatName}: ${reason}`;
}

function formatErrorAt(instancePath: string, message: string, indent: string): string {
  return `${indent}- at ${quoteSchemaString(instancePath)}: ${message}`;
}

function valueAtJsonPointer(value: unknown, pointer: string): unknown {
  let current = value;
  for (const segment of pointer.split("/").slice(1).map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function schemaValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "bigint" || value instanceof Number) return "number";
  if (isRecord(value)) return "object";
  if (typeof value === "number") return "number";
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

function normalizeSchemaValue(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Number) return value.valueOf();
  if (Array.isArray(value)) return value.map(normalizeSchemaValue);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeSchemaValue(child)]));
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
