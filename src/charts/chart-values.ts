import type { ChartDependency, ChartMetadata, HelmChart } from "./chart.js";
import { formatGoText, formatGoValue } from "../compat/go-format.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatHelmLog, type HelmLogLevel } from "../helm-log.js";
import { isCompatibleRange } from "../compat/go-semver.js";
import { setField } from "../record.js";
import type { Values } from "../yaml.js";

/*
 * This module follows Helm's pkg/chart/common/util/coalesce.go and pkg/chart/v2/util/dependencies.go
 * function by function, so that defaults, overrides, globals, aliases, conditions and import-values
 * combine exactly as they do in Helm. That includes sharing nested tables between a chart and its
 * dependencies where Helm shares them: a dependency's nested global defaults reach its parent.
 */

export interface ChartValuesOptions {
  readonly onWarning?: (message: string) => void;
}

export interface PreparedChart {
  /** The chart after disabled dependencies were removed, aliases applied and values imported. */
  readonly chart: HelmChart;
  /** The chart's defaults and the given values combined, for the chart and all of its dependencies. */
  readonly values: Values;
}

interface MutableChart extends Omit<HelmChart, "metadata" | "values" | "dependencies"> {
  metadata: ChartMetadata;
  values: Values;
  dependencies: MutableChart[];
}

const globalKey = "global";

/** Processes a chart's dependencies and combines its values, the two steps Helm runs before rendering. */
export function prepareChart(chart: HelmChart, values: Values, options: ChartValuesOptions = {}): PreparedChart {
  const processed = processChartDependencies(chart, values, options);
  return { chart: processed, values: coalesceValues(processed, values, options) };
}

/** Returns a copy of the chart with its dependencies processed. The given chart is not changed. */
export function processChartDependencies(chart: HelmChart, values: Values, options: ChartValuesOptions = {}): HelmChart {
  const copy = copyChart(chart);
  processDependencyEnabled(copy, values, "", options);
  processDependencyImportValues(copy, options);
  return copy;
}

/** Combines chart defaults with values. Null removes a default. */
export function coalesceValues(chart: HelmChart, values: Values, options: ChartValuesOptions = {}): Values {
  return coalesce(chart, copyTable(values), "", false, options);
}

/** Adds the entries of other values that the given ones don't have. A null among the given values removes an entry. */
export function addMissingValues(values: Values, others: Values, options: ChartValuesOptions = {}): Values {
  return coalesceTables(copyTable(values), copyTable(others), "", false, options);
}

/** Combines chart defaults with values and keeps nulls for a later coalesce. */
function mergeValues(chart: HelmChart, values: Values, options: ChartValuesOptions): Values {
  return coalesce(chart, copyTable(values), "", true, options);
}

function coalesce(chart: HelmChart, target: Values, prefix: string, merge: boolean, options: ChartValuesOptions): Values {
  const dependencyPrefix = joinPrefix(prefix, chart.metadata.name);
  coalesceChartDefaults(chart, target, dependencyPrefix, merge, options);
  for (const dependency of chart.dependencies) {
    const name = dependency.metadata.name;
    let dependencyValues = getValue(target, name);
    if (dependencyValues === undefined) {
      dependencyValues = {};
      setField<unknown>(target, name, dependencyValues);
    } else if (!isTable(dependencyValues)) {
      throw new Error(`type mismatch on ${name}: ${formatGoText("%t", [dependencyValues])}`);
    }
    const table = dependencyValues as Values;
    coalesceGlobals(table, target, dependencyPrefix, options);
    coalesce(dependency, table, dependencyPrefix, merge, options);
  }
  return target;
}

/** The standalone helper and chart linter use the renderer's rules without dependency processing. */
export function mergeChartValues(defaults: Values, overrides: Values = {}): Values {
  const target = copyTable(overrides);
  coalesceChartDefaults({ values: defaults, dependencies: [] }, target, "", false, { onWarning: () => {} });
  return target;
}

function coalesceChartDefaults(
  chart: Pick<HelmChart, "values" | "dependencies">, target: Values, chartPrefix: string, merge: boolean, options: ChartValuesOptions,
): void {
  const defaults = copyTable(chart.values);
  for (const [key, defaultValue] of Object.entries(defaults)) {
    if (Object.hasOwn(target, key)) {
      const value = target[key];
      if (value === null && !merge) {
        delete target[key];
      } else if (isTable(value)) {
        if (!isTable(defaultValue)) {
          if (defaultValue !== null) logPrintf(options, `warning: skipped value for ${chartPrefix}.${key}: Not a table.`);
          continue;
        }
        const keepNulls = merge || chart.dependencies.some((dependency) => dependency.metadata.name === key);
        if (!keepNulls) removeNullValues(defaultValue);
        coalesceTables(value, defaultValue, joinPrefix(chartPrefix, key), keepNulls, options);
      }
      continue;
    }
    if (!merge) {
      if (defaultValue === null) continue;
      if (isTable(defaultValue)) removeNullValues(defaultValue);
    }
    setField<unknown>(target, key, defaultValue);
  }
}

/** Copies the parent's globals into a dependency's values. The parent's globals win. */
function coalesceGlobals(target: Values, source: Values, prefix: string, options: ChartValuesOptions): void {
  const targetGlobals = Object.hasOwn(target, globalKey) ? target[globalKey] : {};
  if (!isTable(targetGlobals)) {
    logPrintf(options, `warning: skipping globals because destination ${globalKey} is not a table.`);
    return;
  }
  const sourceGlobals = Object.hasOwn(source, globalKey) ? source[globalKey] : {};
  if (!isTable(sourceGlobals)) {
    logPrintf(options, `warning: skipping globals because source ${globalKey} is not a table.`);
    return;
  }
  for (const [key, value] of Object.entries(sourceGlobals)) {
    const existing = getValue(targetGlobals, key);
    if (isTable(value)) {
      const copy = shallowCopyTable(value);
      if (existing === undefined) setField<unknown>(targetGlobals, key, copy);
      else if (!isTable(existing)) logPrintf(options, `Conflict: cannot merge map onto non-map for ${quoteGoString(key)}. Skipping.`);
      else setField<unknown>(targetGlobals, key, coalesceTables(copy, existing, joinPrefix(prefix, key), true, options));
    } else if (isTable(existing)) {
      logPrintf(options, `key ${key} is table. Skipping`);
    } else {
      setField<unknown>(targetGlobals, key, value);
    }
  }
  setField<unknown>(target, globalKey, targetGlobals);
}

/** Merges source into target in place. The target's values win. */
function coalesceTables(target: Values, source: Values, prefix: string, merge: boolean, options: ChartValuesOptions): Values {
  const sourceEntries = Object.entries(source);
  for (const [key, value] of Object.entries(target)) if (value === null) setField<unknown>(source, key, null);
  for (const [key, sourceValue] of sourceEntries) {
    const path = joinPrefix(prefix, key);
    if (!Object.hasOwn(target, key)) {
      setField<unknown>(target, key, sourceValue);
      continue;
    }
    const targetValue = target[key];
    if (targetValue === null) {
      // A null removes a default that has a value. A null for a default that is itself null stays.
      if (!merge && sourceValue !== null) delete target[key];
    } else if (isTable(sourceValue)) {
      if (isTable(targetValue)) coalesceTables(targetValue, sourceValue, path, merge, options);
      else logPrintf(options, `warning: cannot overwrite table with non table for ${path} (${formatGoValue(sourceValue)})`);
    } else if (isTable(targetValue) && sourceValue !== null) {
      logPrintf(options, `warning: destination for ${path} is a table. Ignoring non-table value (${formatGoValue(sourceValue)})`);
    }
  }
  return target;
}

function removeNullValues(table: Values): void {
  for (const [key, value] of Object.entries(table)) {
    if (value === null) delete table[key];
    else if (isTable(value)) removeNullValues(value);
  }
}

/** Resolves aliases, then removes the dependencies that tags and conditions disable. */
function processDependencyEnabled(chart: MutableChart, values: Values, path: string, options: ChartValuesOptions): void {
  const declarations = declaredDependencies(chart.metadata);
  if (declarations === undefined) return;

  const isDeclared = (dependency: HelmChart, declaration: ChartDependency): boolean =>
    dependency.metadata.name === declaration.name && isCompatibleRange(declaration.version, dependency.metadata.version);
  const dependencies = chart.dependencies.filter((dependency) => !declarations.some((declaration) => isDeclared(dependency, declaration)));
  for (const declaration of declarations) {
    const match = chart.dependencies.find((dependency) => isDeclared(dependency, declaration));
    if (match) {
      const copy = copyChart(match);
      if (declaration.alias) copy.metadata.name = declaration.alias;
      dependencies.push(copy);
    }
    if (declaration.alias) declaration.name = declaration.alias;
    declaration.enabled = true;
  }
  chart.dependencies = dependencies;

  const chartValues = coalesceValues(chart, values, options);
  processDependencyTags(declarations, chartValues, options);
  processDependencyConditions(declarations, chartValues, path, options);
  const disabled = new Set(declarations.filter((declaration) => !declaration.enabled).map((declaration) => declaration.name));
  const enabledDependencies = dependencies.filter((dependency) => !disabled.has(dependency.metadata.name));
  const enabledDeclarations = declarations.filter((declaration) => !disabled.has(declaration.name));
  for (const dependency of enabledDependencies) {
    processDependencyEnabled(dependency, chartValues, `${path}${dependency.metadata.name}.`, options);
  }
  if (enabledDeclarations.length > 0) chart.metadata.dependencies = enabledDeclarations;
  else delete chart.metadata.dependencies;
  chart.dependencies = enabledDependencies;
}

function processDependencyTags(declarations: readonly ChartDependency[], values: Values, options: ChartValuesOptions): void {
  const tags = lookupTable(values, "tags");
  if (typeof tags === "string") return;
  for (const declaration of declarations) {
    let hasTrue = false;
    let hasFalse = false;
    for (const tag of declaration.tags ?? []) {
      if (!Object.hasOwn(tags, tag)) continue;
      if (typeof tags[tag] !== "boolean") warn(options, "returned non-bool value", [["tag", tag], ["chart", declaration.name]]);
      else if (tags[tag]) hasTrue = true;
      else hasFalse = true;
    }
    declaration.enabled = hasTrue || !hasFalse;
  }
}

function processDependencyConditions(
  declarations: readonly ChartDependency[],
  values: Values,
  path: string,
  options: ChartValuesOptions,
): void {
  for (const declaration of declarations) {
    for (const condition of (declaration.condition ?? "").trim().split(",")) {
      if (condition === "") continue;
      const value = lookupPathValue(values, `${path}${condition}`);
      if (value === undefined) continue;
      if (typeof value === "boolean") {
        declaration.enabled = value;
        break;
      }
      warn(options, "returned non-bool value", [["path", condition], ["chart", declaration.name]]);
    }
  }
}

/** Applies import-values, starting with the deepest dependencies. */
function processDependencyImportValues(chart: MutableChart, options: ChartValuesOptions): void {
  for (const dependency of chart.dependencies) processDependencyImportValues(dependency, options);
  const declarations = declaredDependencies(chart.metadata);
  if (declarations === undefined) return;

  const chartValues = mergeValues(chart, {}, options);
  const imported: Values = {};
  for (const declaration of declarations) {
    const definitions = declaration["import-values"] ?? [];
    const normalized: { readonly child: string; readonly parent: string }[] = [];
    for (const definition of definitions) {
      if (typeof definition === "string") {
        const child = `exports.${definition}`;
        normalized.push({ child, parent: "." });
        const table = lookupTable(chartValues, `${declaration.name}.${child}`);
        if (typeof table === "string") warn(options, "ImportValues missing table", [["error", `${quoteGoString(table)} is not a table`]]);
        else coalesceTables(imported, table, "", true, options);
      } else if (isTable(definition)) {
        const child = formatGoValue(getValue(definition, "child"));
        const parent = formatGoValue(getValue(definition, "parent"));
        normalized.push({ child, parent });
        const table = lookupTable(chartValues, `${declaration.name}.${child}`);
        if (typeof table === "string") {
          warn(options, "ImportValues missing table from chart", [["chart", declaration.name], ["error", `${quoteGoString(table)} is not a table`]]);
        } else coalesceTables(imported, pathToTable(parent, table), "", true, options);
      }
    }
    if (normalized.length > 0) declaration["import-values"] = normalized;
    else delete declaration["import-values"];
  }
  chart.values = coalesceTables(copyTable(chartValues), imported, "", true, options);
}

function pathToTable(path: string, table: Values): Values {
  if (path === ".") return table;
  let result = table;
  for (const segment of path.split(".").reverse()) {
    const parent: Values = {};
    setField<unknown>(parent, segment, result);
    result = parent;
  }
  return result;
}

/** Finds a table by its dotted path, or returns the name of the first missing part. */
export function lookupTable(values: Values, path: string): Values | string {
  let table = values;
  for (const segment of path.split(".")) {
    const next = getValue(table, segment);
    if (!isTable(next)) return segment;
    table = next;
  }
  return table;
}

function lookupPathValue(values: Values, path: string): unknown {
  const separator = path.lastIndexOf(".");
  const table = separator < 0 ? values : lookupTable(values, path.slice(0, separator));
  if (typeof table === "string") return undefined;
  const value = getValue(table, path.slice(separator + 1));
  return isTable(value) ? undefined : value;
}

function declaredDependencies(metadata: ChartMetadata): ChartDependency[] | undefined {
  return Array.isArray(metadata.dependencies) ? metadata.dependencies.filter((declaration) => isTable(declaration)) : undefined;
}

function copyChart(chart: HelmChart): MutableChart {
  const metadata = { ...chart.metadata };
  if (Array.isArray(metadata.dependencies)) {
    metadata.dependencies = metadata.dependencies.map((declaration) => isTable(declaration) ? { ...declaration } : declaration);
  }
  return { ...chart, metadata, dependencies: chart.dependencies.map(copyChart) };
}

function copyTable(table: Values): Values {
  const copy: Values = {};
  for (const [key, value] of Object.entries(table)) if (value !== undefined) setField<unknown>(copy, key, copyValue(value));
  return copy;
}

function shallowCopyTable(table: Values): Values {
  const copy: Values = {};
  for (const [key, value] of Object.entries(table)) setField<unknown>(copy, key, value);
  return copy;
}

function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyValue);
  return isTable(value) ? copyTable(value) : value;
}

function getValue(table: Values, key: string): unknown {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Whether a value is a YAML mapping. Wrapped numbers and other class instances are not. */
export function isTable(value: unknown): value is Values {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function joinPrefix(prefix: string, name: string): string {
  return prefix === "" ? name : `${prefix}.${name}`;
}

function warn(options: ChartValuesOptions, message: string, attributes: readonly (readonly [string, string])[]): void {
  emit(options, "WARN", message, attributes);
}

/** Go's log package writes through Helm's logger at the INFO level. */
function logPrintf(options: ChartValuesOptions, message: string): void {
  emit(options, "INFO", message, []);
}

function emit(
  options: ChartValuesOptions,
  level: HelmLogLevel,
  message: string,
  attributes: readonly (readonly [string, string])[],
): void {
  (options.onWarning ?? ((line: string) => process.stderr.write(line)))(formatHelmLog(level, message, attributes));
}
