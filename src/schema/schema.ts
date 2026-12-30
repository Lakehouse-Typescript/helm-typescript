import type { HelmChart } from "../charts/chart.js";
import { isTable } from "../charts/chart-values.js";
import { errorMessage } from "../compat/go-errors.js";
import { typeName } from "../compat/go-format.js";
import { formatHelmLog } from "../helm-log.js";
import { parseJsonWithNumbers } from "./json-number.js";
import { JsonSchemaCompiler, type JsonSchema } from "./json-schema-compiler.js";
import { validateJsonSchema } from "./json-schema-validator.js";
import type { Values } from "../yaml.js";

export type SingleSchemaValidation =
  | { readonly errors: readonly string[] }
  | { readonly error: string; readonly errorType: "parse" | "validate" | "external" };

export interface SchemaValidationOptions {
  readonly onWarning?: (message: string) => void;
  /** Receives the steps that "--debug" shows. */
  readonly onDebug?: (line: string) => void;
}

const schemaUrl = "file:///values.schema.json";
const warnedUrns = new Set<string>();

export function validateSingleSchema(schema: Buffer, values: Values, options: SchemaValidationOptions = {}): SingleSchemaValidation {
  let content: unknown;
  try {
    content = parseJsonWithNumbers(schema);
  } catch (error) {
    return { error: errorMessage(error), errorType: "parse" };
  }
  options.onDebug?.(formatHelmLog("DEBUG", "unmarshalled JSON schema", [["schema", schema.toString("utf8")]]));

  let isExternal = false;
  // A schema from a chart must not make Helm read files or send requests.
  const load = (url: string): unknown => {
    const scheme = /^[^:]*/u.exec(url)?.[0] ?? "";
    if (scheme === "urn") {
      warnAboutUrn(url, options);
      return true;
    }
    isExternal = true;
    if (["file", "http", "https"].includes(scheme)) throw new Error(`external schema $ref resolution is not supported: ${url}`);
    throw new Error(`no URLLoader registered for ${JSON.stringify(url)}`);
  };
  try {
    const compiler = new JsonSchemaCompiler(load);
    compiler.add(schemaUrl, content);
    const compiled: JsonSchema = compiler.compile(schemaUrl);
    const problem = validateJsonSchema(compiled, values);
    return { errors: problem === undefined ? [] : problem.replace(`jsonschema validation failed with '${schemaUrl}#'\n`, "").split("\n") };
  } catch (error) {
    return { error: errorMessage(error), errorType: isExternal ? "external" : "validate" };
  }
}

function warnAboutUrn(urn: string, options: SchemaValidationOptions): void {
  if (warnedUrns.has(urn)) return;
  warnedUrns.add(urn);
  const line = formatHelmLog("WARN", "unresolved URN reference ignored; using permissive schema", [["urn", urn]]);
  if (options.onWarning) options.onWarning(line);
  else process.stderr.write(line);
}

/** Checks the combined values of a chart and its dependencies. Pass a chart from prepareChart. */
export function validateChartSchemas(chart: HelmChart, values: Values, options: SchemaValidationOptions = {}): string | undefined {
  const messages: string[] = [];
  const validateChart = (currentChart: HelmChart, currentValues: Values): void => {
    const { name } = currentChart.metadata;
    const schema = currentChart.raw.get("values.schema.json");
    if (schema) {
      options.onDebug?.(formatHelmLog("DEBUG", "chart name", [["chart-name", name]]));
      const validation = validateSingleSchema(schema, currentValues, options);
      if ("error" in validation) messages.push(`${name}:\n${validation.error}`);
      else if (validation.errors.length > 0) messages.push(`${name}:\n${validation.errors.join("\n")}\n`);
    }

    options.onDebug?.(formatHelmLog("DEBUG", "number of dependencies in the chart", [["chart", name], ["dependencies", currentChart.dependencies.length]]));
    for (const dependency of currentChart.dependencies) {
      const { name: dependencyName } = dependency.metadata;
      const dependencyValues = Object.hasOwn(currentValues, dependencyName) ? currentValues[dependencyName] : null;
      if (isTable(dependencyValues)) validateChart(dependency, dependencyValues);
      else if (dependencyValues !== null && dependencyValues !== undefined) {
        messages.push(`${dependencyName}:\ninvalid type for values: expected object (map), got ${typeName(dependencyValues)}\n`);
      }
    }
  };

  validateChart(chart, values);
  if (messages.length === 0) return undefined;
  return `values don't meet the specifications of the schema(s) in the following chart(s):\n${messages.join("")}`;
}
