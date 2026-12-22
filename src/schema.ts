import { Ajv, type AnySchema } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as formatsModule from "ajv-formats";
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

const warnedUrnReferences = new Set<string>();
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
    const Validator = schemaUri.includes("2020-12") ? Ajv2020 : schemaUri.includes("2019-09") ? Ajv2019 : Ajv;
    const ajv = new Validator({ allErrors: true, strict: false, multipleOfPrecision: 12, code: { regExp: compileRe2 } });
    const normalizedSchema = isRecord(schema) && /^https:\/\/json-schema\.org\/draft-07\/schema#?$/u.test(schemaUri)
      ? { ...schema, $schema: "http://json-schema.org/draft-07/schema#" }
      : schema;
    const addFormats = formatsModule.default as unknown as (instance: Ajv) => Ajv;
    addFormats(ajv as unknown as Ajv);
    for (const reference of references.urns) ajv.addSchema(true, reference);
    const validator = ajv.compile(normalizedSchema as AnySchema);
    const normalizedValues = normalizeSchemaValue(values) as Values;
    if (validator(normalizedValues)) return { errors: [] };
    return {
      errors: (validator.errors ?? []).map((error) => formatSchemaError(error, normalizedValues)),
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

function formatSchemaError(
  error: NonNullable<ReturnType<Ajv["compile"]>["errors"]>[number],
  values: Values,
): string {
  const instancePath = error.instancePath;
  const params = error.params as Record<string, unknown>;
  if (error.keyword === "required") return `- at '${instancePath}': missing property '${String(params.missingProperty ?? "")}'`;
  if (error.keyword === "minimum" || error.keyword === "maximum") {
    const current = valueAtJsonPointer(values, instancePath);
    return `- at '${instancePath}': ${error.keyword}: got ${String(current)}, want ${String(params.limit)}`;
  }
  if (error.keyword === "additionalProperties") return `- at '${instancePath}': additional property '${String(params.additionalProperty ?? "")}' is not allowed`;
  if (error.keyword === "type") {
    const current = valueAtJsonPointer(values, instancePath);
    return `- at '${instancePath}': got ${schemaValueType(current)}, want ${String(params.type ?? "valid")}`;
  }
  return `- at '${instancePath}': ${error.keyword}: ${error.message ?? "is invalid"}`;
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
