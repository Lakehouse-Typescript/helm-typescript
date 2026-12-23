import { satisfiesHelmVersion, validHelmConstraint } from "./helm-constraints.js";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { randomInt } from "node:crypto";
import { lookup as lookupHost } from "node:dns/promises";
import path from "node:path";
import semver from "semver";
import { HELM_VERSION_INFO, parseHelmVersion } from "./helm-version.js";
import type { ChartDependency, ChartFile, ChartMetadata, HelmChart } from "./chart.js";
import { mergeChartValues } from "./values.js";
import type { Values } from "./yaml.js";
import { markGoStruct, TemplateEngine, TemplateExecutionError, TemplateParseError, formatRequiredTemplateString, stringifyHelmYaml, type AsyncTemplateFunction, type TemplateEngineOptions } from "./template-engine.js";
import { parseYamlDocument } from "./yaml.js";
import { compareUtf8 } from "./string-order.js";

export interface RenderOptions {
  readonly name?: string;
  readonly nameTemplate?: string;
  readonly namespace?: string;
  readonly service?: string;
  readonly revision?: number;
  readonly isInstall?: boolean;
  readonly isUpgrade?: boolean;
  readonly values?: Values;
  readonly kubeVersion?: string;
  readonly apiVersions?: readonly string[];
  readonly serverApiVersions?: readonly string[];
  readonly includeCrds?: boolean;
  readonly strict?: boolean;
  readonly lintMode?: boolean;
  readonly functions?: TemplateEngineOptions["functions"];
}

export interface AsyncRenderOptions extends RenderOptions {
  readonly enableDNS?: boolean;
  readonly lookup?: AsyncTemplateFunction;
}

export interface RenderNameTemplateAsyncOptions {
  readonly functions?: Readonly<Record<string, AsyncTemplateFunction>>;
}

export interface WriteRenderedChartOptions {
  readonly outputDir: string;
  readonly releaseName?: string;
  readonly useReleaseName?: boolean;
  readonly skipHooks?: boolean;
  readonly skipTests?: boolean;
}

interface ChartTemplateEntry {
  readonly file: ChartFile;
  readonly name: string;
  readonly basePath: string;
  readonly data: Record<string, unknown>;
  readonly renderable: boolean;
}

interface RenderedManifestDocument {
  readonly source: string;
  readonly text: string;
  readonly kind: string;
  readonly name: string;
  readonly hook: boolean;
  readonly testHook: boolean;
  readonly crd: boolean;
}

export async function renderNameTemplate(
  nameTemplate: string,
  functions: TemplateEngineOptions["functions"] = {},
): Promise<string> {
  return renderNameTemplateAsync(nameTemplate, { functions });
}

export async function renderNameTemplateAsync(
  nameTemplate: string,
  options: RenderNameTemplateAsyncOptions = {},
): Promise<string> {
  const functions: Record<string, AsyncTemplateFunction> = { ...options.functions };
  if (options.functions?.getHostByName === undefined) functions.getHostByName = resolveHostByName;
  const engine = new TemplateEngine({ strictFunctionValidation: true, functions });
  try {
    engine.add("name-template", nameTemplate);
    return await engine.renderAsync("name-template", null, { functions });
  } catch (error) {
    throw normalizeNameTemplateError(error, nameTemplate);
  }
}

function normalizeNameTemplateError(error: unknown, nameTemplate: string): unknown {
  if (error instanceof TemplateParseError) {
    const detail = error.detail === "unclosed template action" ? "unclosed action" : error.detail;
    return new Error(`template: name-template:${error.line}: ${detail}`, { cause: error });
  }
  if (error instanceof TemplateExecutionError) {
    const missingFunction = /^function "([^"]+)" not defined$/u.exec(error.detail);
    if (missingFunction) {
      return new Error(`template: name-template:${error.line}: function "${missingFunction[1]}" not defined`, { cause: error });
    }
    const functionFailure = error.functionName === undefined ? "" : `error calling ${error.functionName}: `;
    const detail = error.operation === "nil" && error.detail === "invalid value; expected string"
      ? "cannot assign nil to string"
      : error.detail;
    return new Error(
      `template: name-template:${error.line}:${error.column}: executing "${error.executionName ?? "name-template"}" at <${error.operation}>: ${functionFailure}${detail}`,
      { cause: error },
    );
  }
  if (error instanceof Error && error.message === "unclosed template action") {
    const open = nameTemplate.lastIndexOf("{{");
    const line = nameTemplate.slice(0, open).split("\n").length;
    return new Error(`template: name-template:${line}: unclosed action`, { cause: error });
  }
  return error;
}

export function renderChart(chart: HelmChart, options: AsyncRenderOptions = {}): Promise<Map<string, string>> {
  return renderChartAsync(chart, options);
}

export async function renderChartAsync(chart: HelmChart, options: AsyncRenderOptions = {}): Promise<Map<string, string>> {
  const functions: Record<string, AsyncTemplateFunction> = {};
  if (options.enableDNS && options.functions?.getHostByName === undefined) functions.getHostByName = resolveHostByName;
  if (options.lookup && options.functions?.lookup === undefined) functions.lookup = options.lookup;
  let resolvedOptions = options;
  if (options.nameTemplate) {
    if (options.name !== undefined) throw new Error("cannot set --name-template and also specify a name");
    const nameTemplateFunctions = { ...options.functions, ...functions };
    const name = await renderNameTemplateAsync(options.nameTemplate, { functions: nameTemplateFunctions });
    const { nameTemplate: _nameTemplate, ...withoutNameTemplate } = options;
    resolvedOptions = { ...withoutNameTemplate, name };
  }
  const plan = prepareChartRender(chart, resolvedOptions, Object.keys(functions));
  const renderedByName = new Map<string, string>();
  const entriesInExecutionOrder = [...plan.templateEntries].sort(compareTemplateRegistrationOrder);
  for (const entry of entriesInExecutionOrder) {
    if (!entry.renderable || path.posix.basename(entry.file.name).startsWith("_")) continue;
    entry.data.Template = { Name: entry.name, BasePath: entry.basePath };
    try {
      const output = await plan.engine.renderAsync(entry.name, entry.data, Object.keys(functions).length === 0 ? {} : { functions });
      renderedByName.set(entry.name, output.replaceAll("<no value>", ""));
    } catch (error) {
      if (error instanceof TemplateExecutionError) throw error;
      throw new Error(`rendering template ${entry.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const rendered = new Map<string, string>();
  for (const entry of plan.templateEntries) {
    const output = renderedByName.get(entry.name);
    if (output !== undefined) rendered.set(entry.name, output);
  }
  if (options.includeCrds) collectChartCrds(chart, plan.values, chart.metadata.name, rendered);
  return rendered;
}

interface ChartRenderPlan {
  readonly engine: TemplateEngine;
  readonly templateEntries: ChartTemplateEntry[];
  readonly values: Values;
}

function prepareChartRender(chart: HelmChart, options: RenderOptions, additionalFunctionNames: readonly string[] = []): ChartRenderPlan {
  const kubeVersion = normalizeKubeVersion(options.kubeVersion ?? "v1.37.0");
  validateKubeVersion(chart, kubeVersion);
  const values = wrapTemplateFloat64Values(coalesceChartValues(chart, options.values ?? {})) as Values;
  const releaseName = options.name ?? "release-name";
  const commonContext = {
    Capabilities: makeCapabilities(kubeVersion, options.apiVersions, options.serverApiVersions),
    Release: {
      Name: releaseName,
      Namespace: options.namespace ?? "default",
      IsUpgrade: options.isUpgrade ?? false,
      IsInstall: options.isInstall ?? true,
      Revision: options.revision ?? 1,
      Service: options.service ?? "Helm",
    },
  };

  const functionsForParsing: Record<string, (...args: unknown[]) => unknown> = { ...options.functions };
  for (const name of additionalFunctionNames) {
    if (!Object.hasOwn(functionsForParsing, name)) functionsForParsing[name] = () => undefined;
  }
  const engineOptions: TemplateEngineOptions = {
    strictFunctionValidation: true,
    ...(options.strict === undefined ? {} : { strict: options.strict }),
    ...(options.lintMode === undefined ? {} : { lintMode: options.lintMode }),
    functions: functionsForParsing,
  };
  const engine = new TemplateEngine(engineOptions);
  const templateEntries: ChartTemplateEntry[] = [];
  collectChartTemplates(chart, values, chart.metadata.name, undefined, commonContext, templateEntries);
  const templatesForEngine = [...templateEntries].sort(compareTemplateRegistrationOrder);
  for (const entry of templatesForEngine) engine.add(entry.name, entry.file.data.toString("utf8"));
  return { engine, templateEntries, values };
}

async function resolveHostByName(host: unknown): Promise<string> {
  const hostName = formatRequiredTemplateString(host);
  const addresses = await lookupHost(hostName, { all: true, verbatim: true }).catch(() => {
    throw new Error("invalid argument to Intn");
  });
  if (addresses.length === 0) throw new Error("invalid argument to Intn");
  return addresses[randomInt(addresses.length)]?.address ?? "";
}

function compareTemplateRegistrationOrder(
  left: { readonly name: string },
  right: { readonly name: string },
): number {
  const leftDepth = left.name.split("/").length - 1;
  const rightDepth = right.name.split("/").length - 1;
  if (leftDepth !== rightDepth) return rightDepth - leftDepth;
  return compareUtf8(right.name, left.name);
}

function collectChartTemplates(
  chart: HelmChart,
  values: Values,
  fullPath: string,
  alias: string | undefined,
  commonContext: Record<string, unknown>,
  output: ChartTemplateEntry[],
): Record<string, unknown> {
  const metadata = alias ? { ...chart.metadata, name: alias } : chart.metadata;
  const basePath = `${fullPath}/templates`;
  const subcharts = Object.create(null) as Record<string, unknown>;
  const chartContext: Record<string, unknown> = {
    Chart: metadataToTemplateMap({ ...chart, metadata }, values, fullPath === chart.metadata.name),
    Capabilities: commonContext.Capabilities,
    Files: makeFilesObject(chart.files),
    Release: commonContext.Release,
    Values: values,
    Subcharts: subcharts,
  };
  const ownEntries: ChartTemplateEntry[] = [];
  const dependencyEntries: ChartTemplateEntry[] = [];
  const isLibrary = typeof metadata.type === "string" && metadata.type.toLowerCase() === "library";
  for (const file of [...chart.templates].sort((left, right) => compareUtf8(left.name, right.name))) {
    if (isLibrary && !path.posix.basename(file.name).startsWith("_")) continue;
    const relativeName = file.name.slice("templates/".length);
    const name = `${basePath}/${relativeName}`;
    ownEntries.push({
      file,
      name,
      basePath,
      data: chartContext,
      renderable: !isLibrary,
    });
  }

  for (const resolved of resolveChartDependencies(chart)) {
    const dependency = resolved.chart;
    const declaration = resolved.declaration;
    if (declaration && !dependencyEnabled(declaration, values)) continue;
    const dependencyName = resolved.name;
    const override = getOwnRecordValue(values, dependencyName);
    if (override !== undefined && !isRecord(override)) {
      throw new Error(`type mismatch on chart dependency ${JSON.stringify(dependencyName)}: expected a mapping`);
    }
    const childOverrides = isRecord(override) ? override : {};
    const childContext = collectChartTemplates(
      dependency,
      childOverrides,
      `${fullPath}/charts/${dependencyName}`,
      declaration?.alias,
      commonContext,
      dependencyEntries,
    );
    setOwnRecordValue(subcharts, dependencyName, childContext);
  }

  output.push(...ownEntries, ...dependencyEntries);
  return chartContext;
}

export function getChartCrds(chart: HelmChart, values: Values): ReadonlyMap<string, string> {
  const crds = new Map<string, string>();
  collectChartCrds(chart, values, chart.metadata.name, crds);
  return crds;
}

function collectChartCrds(chart: HelmChart, values: Values, fullPath: string, output: Map<string, string>): void {
  for (const file of chart.files.filter((entry) => entry.name.startsWith("crds/") && /\.(?:yaml|yml|json)$/iu.test(entry.name))) {
    output.set(`${fullPath}/${file.name}`, file.data.toString("utf8"));
  }

  for (const resolved of resolveChartDependencies(chart)) {
    const declaration = resolved.declaration;
    if (declaration && !dependencyEnabled(declaration, values)) continue;
    const dependencyName = resolved.name;
    const overrides = getOwnRecordValue(values, dependencyName);
    if (overrides !== undefined && !isRecord(overrides)) {
      throw new Error(`type mismatch on chart dependency ${JSON.stringify(dependencyName)}: expected a mapping`);
    }
    collectChartCrds(
      resolved.chart,
      isRecord(overrides) ? overrides : {},
      `${fullPath}/charts/${dependencyName}`,
      output,
    );
  }
}

interface ResolvedChartDependency {
  readonly chart: HelmChart;
  readonly declaration?: ChartDependency;
  readonly name: string;
}

export function coalesceChartValues(chart: HelmChart, overrides: Values): Values {
  const defaults = prepareChartDefaults(chart, {}, overrides, {}, {});
  return coalescePreparedChartValues(chart, defaults, overrides, {}, true);
}

interface PreparedChartDefaults {
  readonly values: Values;
  readonly defaultKeys: ReadonlySet<string>;
  readonly dependencies: ReadonlyMap<string, PreparedChartDefaults>;
}

function prepareChartDefaults(
  chart: HelmChart,
  parentDefaults: Values,
  activationOverrides: Values,
  inheritedDefaultGlobal: Values,
  inheritedActivationGlobal: Values,
): PreparedChartDefaults {
  let defaults = mergeChartValues(withoutNullValues(chart.values), parentDefaults);
  if (Object.keys(inheritedDefaultGlobal).length > 0) {
    defaults.global = mergeChartValues(isRecord(defaults.global) ? defaults.global : {}, inheritedDefaultGlobal);
  }
  const defaultKeys = new Set(Object.keys(defaults));
  const activation = mergeChartValues(defaults, activationOverrides);
  if (Object.keys(inheritedActivationGlobal).length > 0) {
    activation.global = mergeChartValues(isRecord(activation.global) ? activation.global : {}, inheritedActivationGlobal);
  }

  const dependencies = new Map<string, PreparedChartDefaults>();
  for (const resolved of resolveChartDependencies(chart)) {
    const declaration = resolved.declaration;
    const dependencyName = resolved.name;
    const activationChild = getOwnRecordValue(activation, dependencyName);
    if (activationChild !== undefined && !isRecord(activationChild)) {
      throw new Error(`type mismatch on chart dependency ${JSON.stringify(dependencyName)}: expected a mapping`);
    }
    if (declaration && !dependencyEnabled(declaration, activation)) continue;

    const defaultChild = getOwnRecordValue(defaults, dependencyName);
    if (defaultChild !== undefined && !isRecord(defaultChild)) {
      throw new Error(`type mismatch on chart dependency ${JSON.stringify(dependencyName)}: expected a mapping`);
    }
    const childDefaults = prepareChartDefaults(
      resolved.chart,
      isRecord(defaultChild) ? defaultChild : {},
      isRecord(activationChild) ? activationChild : {},
      isRecord(defaults.global) ? defaults.global : {},
      isRecord(activation.global) ? activation.global : {},
    );
    setOwnRecordValue(defaults, dependencyName, childDefaults.values);
    dependencies.set(dependencyName, childDefaults);
    if (declaration) {
      const importedValues = importDependencyValues(declaration, childDefaults.values);
      if (Object.keys(importedValues).length > 0) {
        defaults = mergeChartValues(importedValues, defaults);
        for (const key of Object.keys(importedValues)) defaultKeys.add(key);
      }
    }
  }

  return { values: defaults, defaultKeys, dependencies };
}

function coalescePreparedChartValues(
  chart: HelmChart,
  preparedDefaults: PreparedChartDefaults,
  overrides: Values,
  inheritedGlobal: Values,
  isRoot = false,
): Values {
  const values = mergeChartValues(preparedDefaults.values, overrides);
  if (!isRoot || Object.keys(inheritedGlobal).length > 0) {
    values.global = mergeChartValues(isRecord(values.global) ? values.global : {}, inheritedGlobal);
  }

  for (const resolved of resolveChartDependencies(chart)) {
    const declaration = resolved.declaration;
    const dependencyName = resolved.name;
    if (declaration && !dependencyEnabled(declaration, values)) continue;
    const userValue = getOwnRecordValue(overrides, dependencyName);
    const currentValue = getOwnRecordValue(values, dependencyName);
    const defaultedNullOverride = userValue === null && preparedDefaults.defaultKeys.has(dependencyName);
    if ((userValue !== undefined && !defaultedNullOverride && !isRecord(userValue)) || (currentValue !== undefined && !isRecord(currentValue))) {
      throw new Error(`type mismatch on chart dependency ${JSON.stringify(dependencyName)}: expected a mapping`);
    }
    const childDefaults = preparedDefaults.dependencies.get(dependencyName);
    if (!childDefaults) continue;
    const parentGlobal = isRecord(values.global) ? values.global : {};
    setOwnRecordValue(values, dependencyName, coalescePreparedChartValues(
      resolved.chart,
      childDefaults,
      isRecord(userValue) ? userValue : {},
      parentGlobal,
    ));
  }

  return values;
}

export function enabledChartDependencies(chart: HelmChart, values: Values): ResolvedChartDependency[] {
  return resolveChartDependencies(chart).filter(({ declaration }) => !declaration || dependencyEnabled(declaration, values));
}

function resolveChartDependencies(chart: HelmChart): ResolvedChartDependency[] {
  const dependencies: ResolvedChartDependency[] = [];
  const matched = new Set<number>();
  const declarations = Array.isArray(chart.metadata.dependencies)
    ? chart.metadata.dependencies.filter(isChartDependency)
    : [];
  for (const declaration of declarations) {
    const index = chart.dependencies.findIndex((dependency) => {
      const actualVersion = parseHelmVersion(dependency.metadata.version);
      return dependency.metadata.name === declaration.name &&
        validHelmConstraint(declaration.version) &&
        actualVersion !== undefined &&
        satisfiesHelmVersion(actualVersion, declaration.version);
    });
    if (index < 0) continue;
    const dependency = chart.dependencies[index];
    if (!dependency) continue;
    matched.add(index);
    dependencies.push({ chart: dependency, declaration, name: declaration.alias || dependency.metadata.name });
  }
  chart.dependencies.forEach((dependency, index) => {
    if (!matched.has(index)) dependencies.push({ chart: dependency, name: dependency.metadata.name });
  });
  return dependencies;
}

function importDependencyValues(dependency: ChartDependency, childValues: Values): Values {
  const imports = dependency["import-values"];
  if (!Array.isArray(imports)) return {};
  let result: Values = {};
  for (const definition of imports) {
    let imported: Values | undefined;
    if (typeof definition === "string") {
      const value = lookupValuePath(childValues, `exports.${definition}`);
      if (isRecord(value)) imported = value;
    } else if (isRecord(definition) && typeof definition.child === "string" && typeof definition.parent === "string") {
      const value = lookupValuePath(childValues, definition.child);
      if (isRecord(value)) imported = pathToMap(definition.parent, value);
    }
    if (imported) result = mergeChartValues(imported, result);
  }
  return result;
}

function pathToMap(valuePath: string, value: Values): Values {
  if (valuePath === ".") return value;
  const segments = valuePath.split(".");
  let result = value;
  for (const segment of [...segments].reverse()) result = { [segment]: result };
  return result;
}

function dependencyEnabled(dependency: ChartDependency, values: Values): boolean {
  let enabled = true;
  if (dependency.tags?.length && isRecord(values.tags)) {
    const tags = values.tags;
    const tagValues = dependency.tags.filter((tag) => typeof tags[tag] === "boolean").map((tag) => tags[tag]);
    const hasTrue = tagValues.includes(true);
    const hasFalse = tagValues.includes(false);
    if (!hasTrue && hasFalse) enabled = false;
    else if (hasTrue || !hasFalse) enabled = true;
  }
  if (dependency.condition) {
    for (const pathValue of dependency.condition.split(",").map((entry) => entry.trim()).filter(Boolean)) {
      const candidate = lookupValuePath(values, pathValue);
      if (typeof candidate === "boolean") {
        enabled = candidate;
        break;
      }
    }
  }
  return enabled;
}

function lookupValuePath(values: Values, pathValue: string): unknown {
  let current: unknown = values;
  for (const segment of pathValue.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function isRecord(value: unknown): value is Values {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

function wrapTemplateFloat64Values(value: unknown): unknown {
  if (typeof value === "number") return new Number(value);
  if (Array.isArray(value)) return value.map(wrapTemplateFloat64Values);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, wrapTemplateFloat64Values(child)]));
  return value;
}

function withoutNullValues(values: Values): Values {
  const result: Values = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === null) continue;
    setOwnRecordValue(result, key, isRecord(value) ? withoutNullValues(value) : Array.isArray(value) ? value.map((item) => isRecord(item) ? withoutNullValues(item) : item) : structuredClone(value));
  }
  return result;
}

function getOwnRecordValue(record: Values, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwnRecordValue(record: Values, key: string, value: unknown): void {
  Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
}

function isChartDependency(value: unknown): value is ChartDependency {
  return isRecord(value) && typeof value.name === "string" && typeof value.version === "string";
}

export function selectRenderedTemplates(
  rendered: ReadonlyMap<string, string>,
  patterns: readonly string[],
  options: { skipHooks?: boolean; skipTests?: boolean } = {},
): { readonly rendered: Map<string, string>; readonly missingPatterns: string[] } {
  const files = [...rendered];
  const selected = new Map<string, string>();
  const missingPatterns: string[] = [];
  for (const pattern of patterns) {
    const matches = files.filter(([source]) => {
      if (path.posix.basename(source) === "NOTES.txt") return false;
      const renderedFile = rendered.get(source) ?? "";
      if (renderedFile.trim() === "" || !hasIncludedManifest(renderedFile, options)) return false;
      const separator = source.indexOf("/");
      const chartRelativePath = separator < 0 ? source : source.slice(separator + 1);
      return matchHelmTemplatePath(pattern, chartRelativePath);
    });
    if (matches.length === 0) {
      missingPatterns.push(pattern);
      continue;
    }
    for (const [source, content] of matches) if (!selected.has(source)) selected.set(source, content);
  }
  return { rendered: selected, missingPatterns };
}

export function selectRenderedManifestOutput(
  manifest: string,
  patterns: readonly string[],
): { readonly output: string; readonly missingPatterns: string[] } {
  const documents = manifest.split(/(?=^---[ \t]*\r?\n# Source: )/mu).filter((document) => document.trim() !== "");
  const output: string[] = [];
  const missingPatterns: string[] = [];
  for (const pattern of patterns) {
    const matches = documents.filter((document) => {
      const source = /^---[ \t]*\r?\n# Source: ([^\r\n]+)/u.exec(document)?.[1];
      if (source === undefined) return false;
      const separator = source.indexOf("/");
      const chartRelativePath = separator < 0 ? source : source.slice(separator + 1);
      return matchHelmTemplatePath(pattern, chartRelativePath);
    });
    if (matches.length === 0) missingPatterns.push(pattern);
    else output.push(...matches);
  }
  return { output: output.length === 0 ? "\n" : output.join(""), missingPatterns };
}

function hasIncludedManifest(renderedFile: string, options: { skipHooks?: boolean; skipTests?: boolean }): boolean {
  const parts = renderedFile.split(/^---\s*$/mu).map((part) => part.replace(/^\s+/u, "")).filter((part) => part.trim() !== "");
  return parts.some((part) => {
    const parsed = parseManifestHeader(part);
    return !(options.skipHooks && parsed.hook) && !(options.skipTests && parsed.testHook);
  });
}

export function formatRenderedChart(
  rendered: ReadonlyMap<string, string>,
  options: { includeNotes?: boolean; skipHooks?: boolean; skipTests?: boolean; showOnly?: readonly string[]; releaseManifest?: boolean } = {},
): string {
  const documents = collectRenderedDocuments(rendered, options.includeNotes ?? false);
  const sortedFiles = [...rendered].sort(([left], [right]) => compareUtf8(left, right));

  if (options.showOnly && options.showOnly.length > 0) {
    let output = "";
    const finalRegularManifest = documents
      .filter((document) => !document.crd && !document.hook)
      .sort(compareRenderedManifests)
      .at(-1);
    for (const pattern of options.showOnly) {
      const matchingSources = new Set(sortedFiles.flatMap(([source]) => {
        if (path.posix.basename(source) === "NOTES.txt" || (rendered.get(source) ?? "").trim() === "") return [];
        const separator = source.indexOf("/");
        const chartRelativePath = separator < 0 ? source : source.slice(separator + 1);
        return matchHelmTemplatePath(pattern, chartRelativePath) ? [source] : [];
      }));
      const matches = documents.filter((document) => matchingSources.has(document.source) &&
        !(options.skipHooks && document.hook) && !(options.skipTests && document.testHook));
      matches.sort(compareRenderedManifests);
      output += matches.map((document) => {
        const isFinalRegularManifest = document === finalRegularManifest;
        const body = isFinalRegularManifest ? document.text.trimEnd() : document.text;
        return `---\n# Source: ${document.source}\n${body}\n\n`;
      }).join("");
    }
    return output === "" ? "\n" : output;
  }

  const included = documents.filter((document) => !(options.skipHooks && document.hook) && !(options.skipTests && document.testHook));
  included.sort((left, right) => {
    if (left.crd !== right.crd) return left.crd ? -1 : 1;
    if (left.hook !== right.hook) return left.hook ? 1 : -1;
    const kindOrder = kindRank(left.kind) - kindRank(right.kind);
    return kindOrder || (kindRank(left.kind) === installOrder.length ? compareUtf8(left.kind, right.kind) : 0);
  });

  const manifests = included.filter((document) => !document.hook)
    .map(({ source, text }) => `---\n# Source: ${source}\n${text}\n`).join("");
  const hooks = included.filter((document) => document.hook)
    .map(({ source, text }) => `---\n# Source: ${source}\n${text}\n`).join("");
  if (options.releaseManifest) return `${manifests}${hooks}`;
  if (manifests === "" && hooks === "") return "\n";
  if (hooks !== "") return `${manifests.trimEnd()}\n${hooks}`;
  return `${manifests.trimEnd()}\n`;
}

export function getRenderedChartNotes(
  rendered: ReadonlyMap<string, string>,
  rootChartName: string,
  renderSubchartNotes = false,
): string {
  const rootNotesPath = `${rootChartName}/templates/NOTES.txt`;
  let notes = "";
  for (const [source, content] of rendered) {
    if (!source.endsWith("NOTES.txt")) continue;
    if (!renderSubchartNotes && source !== rootNotesPath) continue;
    if (notes.length > 0) notes += "\n";
    notes += content;
  }
  return notes;
}

function collectRenderedDocuments(rendered: ReadonlyMap<string, string>, includeNotes: boolean): RenderedManifestDocument[] {
  const documents: RenderedManifestDocument[] = [];
  const sortedFiles = [...rendered].sort(([left], [right]) => compareUtf8(left, right));
  for (const [source, renderedFile] of sortedFiles) {
    if (!includeNotes && path.posix.basename(source) === "NOTES.txt") continue;
    if (renderedFile.trim() === "") continue;
    const parts = renderedFile.split(/^---\s*$/mu).map((part) => part.replace(/^\s+/u, "")).filter((part) => part.trim() !== "");
    for (const part of parts) {
      const parsed = parseManifestHeader(part);
      documents.push({
        source,
        text: part,
        kind: parsed.kind,
        name: parsed.name,
        hook: parsed.hook,
        testHook: parsed.testHook,
        crd: /^[^/]+\/(?:charts\/[^/]+\/)*crds\//u.test(source),
      });
    }
  }
  return documents;
}

export async function writeRenderedChart(
  rendered: ReadonlyMap<string, string>,
  options: WriteRenderedChartOptions,
): Promise<string[]> {
  const requestedRoot = path.resolve(options.outputDir);
  await mkdir(requestedRoot, { recursive: true });
  const outputRoot = await realpath(requestedRoot);
  const releaseRoot = options.useReleaseName
    ? path.resolve(outputRoot, options.releaseName ?? "release-name")
    : outputRoot;
  ensurePathWithin(outputRoot, releaseRoot);

  const documents = collectRenderedDocuments(rendered, false)
    .filter((document) => !(options.skipHooks && document.hook) && !(options.skipTests && document.testHook))
    .sort(compareRenderedManifests);
  const writtenFiles = new Set<string>();
  const outputPaths: string[] = [];
  for (const document of documents) {
    const base = document.crd ? outputRoot : releaseRoot;
    const outputPath = path.resolve(base, ...document.source.split("/"));
    ensurePathWithin(base, outputPath);
    await mkdir(path.dirname(outputPath), { recursive: true });
    const realParent = await realpath(path.dirname(outputPath));
    ensurePathWithin(outputRoot, realParent);
    try {
      if ((await lstat(outputPath)).isSymbolicLink()) {
        throw new Error(`render output target ${outputPath} is a symbolic link`);
      }
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }

    let append = writtenFiles.has(outputPath);
    if (!append && document.hook) {
      try {
        await lstat(outputPath);
        append = true;
      } catch (error) {
        if (!isMissingPath(error)) throw error;
      }
    }
    await writeFile(outputPath, `---\n# Source: ${document.source}\n${document.text}\n`, { flag: append ? "a" : "w" });
    writtenFiles.add(outputPath);
    outputPaths.push(path.join(document.crd ? options.outputDir : options.useReleaseName
      ? path.join(options.outputDir, options.releaseName ?? "release-name")
      : options.outputDir, ...document.source.split("/")));
  }
  return outputPaths;
}

function ensurePathWithin(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`render output path ${JSON.stringify(target)} is outside ${JSON.stringify(root)}`);
  }
}

function isMissingPath(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function compareRenderedManifests(
  left: { readonly crd: boolean; readonly hook: boolean; readonly kind: string; readonly source: string },
  right: { readonly crd: boolean; readonly hook: boolean; readonly kind: string; readonly source: string },
): number {
  if (left.crd !== right.crd) return left.crd ? -1 : 1;
  if (left.hook !== right.hook) return left.hook ? 1 : -1;
  const kindOrder = kindRank(left.kind) - kindRank(right.kind);
  return kindOrder || (kindRank(left.kind) === installOrder.length ? compareUtf8(left.kind, right.kind) : 0) || compareUtf8(left.source, right.source);
}

function metadataToTemplateMap(chart: HelmChart, values: Values, isRoot: boolean): Record<string, unknown> {
  const metadata = chart.metadata;
  const result: Record<string, unknown> = {
    APIVersion: metadata.apiVersion,
    Annotations: metadata.annotations === undefined
      ? null
      : Object.fromEntries(Object.entries(metadata.annotations).sort(([left], [right]) => compareUtf8(left, right))),
    AppVersion: metadata.appVersion ?? "",
    Condition: metadata.condition ?? "",
    Dependencies: (metadata.dependencies ?? [])
      .filter(isChartDependency)
      .filter((dependency) => dependencyEnabled(dependency, values))
      .map(templateDependencyMetadata),
    Deprecated: metadata.deprecated ?? false,
    Description: metadata.description ?? "",
    Home: metadata.home ?? "",
    Icon: metadata.icon ?? "",
    IsRoot: isRoot,
    Keywords: metadata.keywords ?? [],
    KubeVersion: metadata.kubeVersion ?? "",
    Maintainers: (metadata.maintainers ?? []).map((maintainer) => ({
      Email: maintainer.email ?? "",
      Name: maintainer.name ?? "",
      URL: maintainer.url ?? "",
    })),
    Name: metadata.name,
    Sources: metadata.sources ?? [],
    Tags: metadata.tags ?? "",
    Type: metadata.type ?? "",
    Version: metadata.version,
  };
  return result;
}

function templateDependencyMetadata(dependency: ChartDependency): Record<string, unknown> {
  const importValues = (dependency["import-values"] ?? []).flatMap((definition): Record<string, string>[] => {
    if (typeof definition === "string") return [{ child: `exports.${definition}`, parent: "." }];
    if (isRecord(definition)) {
      return [{
        child: formatDependencyImportValue(definition.child),
        parent: formatDependencyImportValue(definition.parent),
      }];
    }
    return [];
  });
  return {
    Alias: dependency.alias ?? "",
    Condition: dependency.condition ?? "",
    Enabled: true,
    ImportValues: importValues,
    Name: dependency.alias || dependency.name,
    Repository: dependency.repository ?? "",
    Tags: dependency.tags ?? [],
    Version: dependency.version ?? "",
  };
}

function formatDependencyImportValue(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (Array.isArray(value)) return `[${value.map(formatDependencyImportValue).join(" ")}]`;
  if (isRecord(value)) {
    return `map[${Object.keys(value).sort().map((key) => `${key}:${formatDependencyImportValue(value[key])}`).join(" ")}]`;
  }
  return String(value);
}

function makeCapabilities(
  kubeVersion: string,
  additionalVersions: readonly string[] = [],
  serverVersions?: readonly string[],
): Record<string, unknown> {
  const version = semver.parse(parseHelmVersion(kubeVersion) ?? "");
  if (!version) throw new Error(`invalid Kubernetes version ${JSON.stringify(kubeVersion)}`);
  const defaultVersions = [
    "v1",
    "admissionregistration.k8s.io/v1",
    "admissionregistration.k8s.io/v1alpha1",
    "admissionregistration.k8s.io/v1beta1",
    "internal.apiserver.k8s.io/v1alpha1",
    "apps/v1",
    "apps/v1beta1",
    "apps/v1beta2",
    "authentication.k8s.io/v1",
    "authentication.k8s.io/v1alpha1",
    "authentication.k8s.io/v1beta1",
    "authorization.k8s.io/v1",
    "authorization.k8s.io/v1beta1",
    "autoscaling/v1",
    "autoscaling/v2",
    "batch/v1",
    "batch/v1beta1",
    "certificates.k8s.io/v1",
    "certificates.k8s.io/v1beta1",
    "certificates.k8s.io/v1alpha1",
    "coordination.k8s.io/v1alpha2",
    "coordination.k8s.io/v1beta1",
    "coordination.k8s.io/v1",
    "discovery.k8s.io/v1",
    "discovery.k8s.io/v1beta1",
    "events.k8s.io/v1",
    "events.k8s.io/v1beta1",
    "extensions/v1beta1",
    "flowcontrol.apiserver.k8s.io/v1",
    "flowcontrol.apiserver.k8s.io/v1beta1",
    "flowcontrol.apiserver.k8s.io/v1beta2",
    "flowcontrol.apiserver.k8s.io/v1beta3",
    "lifecycle.k8s.io/v1alpha1",
    "networking.k8s.io/v1",
    "networking.k8s.io/v1beta1",
    "node.k8s.io/v1",
    "node.k8s.io/v1alpha1",
    "node.k8s.io/v1beta1",
    "policy/v1",
    "policy/v1beta1",
    "rbac.authorization.k8s.io/v1",
    "rbac.authorization.k8s.io/v1beta1",
    "rbac.authorization.k8s.io/v1alpha1",
    "resource.k8s.io/v1",
    "resource.k8s.io/v1beta2",
    "resource.k8s.io/v1beta1",
    "resource.k8s.io/v1alpha3",
    "scheduling.k8s.io/v1alpha3",
    "scheduling.k8s.io/v1beta1",
    "scheduling.k8s.io/v1",
    "storage.k8s.io/v1beta1",
    "storage.k8s.io/v1",
    "storage.k8s.io/v1alpha1",
    "storagemigration.k8s.io/v1",
    "storagemigration.k8s.io/v1beta1",
    "apiextensions.k8s.io/v1beta1",
    "apiextensions.k8s.io/v1",
  ];
  const versions = [
    ...(serverVersions ?? defaultVersions),
    ...additionalVersions,
  ];
  const normalizedVersion = kubeVersion.split(/[-+]/u, 1)[0] ?? kubeVersion;
  const kubeVersionValue = markGoStruct({
    Version: kubeVersion.startsWith("v") ? kubeVersion : `v${kubeVersion}`,
    GitVersion: kubeVersion.startsWith("v") ? kubeVersion : `v${kubeVersion}`,
    String: normalizedVersion,
    Major: String(version.major),
    Minor: String(version.minor),
  }, [
    ["Version", "Version", "version"],
    ["Major", "Major", "major"],
    ["Minor", "Minor", "minor"],
  ], `{${kubeVersion} ${normalizedVersion} ${version.major} ${version.minor}}`);
  const helmVersion = markGoStruct({ ...HELM_VERSION_INFO }, [
    ["Version", "version", "version", true],
    ["GitCommit", "git_commit", "gitcommit", true],
    ["GitTreeState", "git_tree_state", "gittreestate", true],
    ["GoVersion", "go_version", "goversion", true],
    ["KubeClientVersion", "kube_client_version", "kubeclientversion"],
  ]);
  return markGoStruct({
    KubeVersion: kubeVersionValue,
    APIVersions: Object.assign(versions, {
      __templateMethods: { Has: (args: unknown[]) => versions.includes(String(args[0] ?? "")) },
    }),
    HelmVersion: helmVersion,
  }, [
    ["KubeVersion", "KubeVersion", "kubeversion"],
    ["APIVersions", "APIVersions", "apiversions"],
    ["HelmVersion", "HelmVersion", "helmversion"],
  ]);
}

function makeFilesObject(files: readonly ChartFile[]): Record<string, unknown> {
  return makeFilesObjectFromMap(new Map(files.map((file) => [file.name, file.data])));
}

function makeFilesObjectFromMap(fileMap: ReadonlyMap<string, Buffer>): Record<string, unknown> {
  const files = Object.fromEntries(fileMap) as Record<string, unknown>;
  const methods = {
    Get: (args: unknown[]) => fileMap.get(String(args[0] ?? ""))?.toString("utf8") ?? "",
    GetBytes: (args: unknown[]) => fileMap.get(String(args[0] ?? "")) ?? Buffer.alloc(0),
    Glob: (args: unknown[]) => {
      const pattern = String(args[0] ?? "");
      try {
        return makeFilesObjectFromMap(new Map([...fileMap].filter(([name]) => globMatch(pattern, name))));
      } catch {
        return makeFilesObjectFromMap(fileMap);
      }
    },
    AsConfig: (args: unknown[]) => {
      const glob = args[0] === undefined ? "**" : String(args[0]);
      const config: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [name, data] of fileMap) if (globMatch(glob, name)) config[path.posix.basename(name)] = data.toString("utf8");
      return stringifyHelmYaml(config);
    },
    AsSecrets: (args: unknown[]) => {
      const glob = args[0] === undefined ? "**" : String(args[0]);
      const secrets: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [name, data] of fileMap) if (globMatch(glob, name)) secrets[path.posix.basename(name)] = data.toString("base64");
      return stringifyHelmYaml(secrets);
    },
    Lines: (args: unknown[]) => {
      const data = fileMap.get(String(args[0] ?? ""));
      if (!data?.length) return [];
      const text = data.toString("utf8");
      return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
    },
  };
  Object.defineProperty(files, "__templateMethods", { value: methods, enumerable: false });
  return files;
}

function globMatch(pattern: string, name: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("**", "\u0000")
    .replaceAll("*", "[^/]*")
    .replaceAll("\u0000", ".*")
    .replaceAll("?", "[^/]");
  return new RegExp(`^${escaped}$`, "u").test(name);
}

function normalizeKubeVersion(version: string): string {
  const normalized = parseHelmVersion(version);
  if (!normalized) throw new Error(`invalid Kubernetes version ${JSON.stringify(version)}`);
  return version.startsWith("v") ? version : `v${version}`;
}

function validateKubeVersion(chart: HelmChart, kubeVersion: string): void {
  const constraint = chart.metadata.kubeVersion;
  if (!constraint) return;
  if (!validHelmConstraint(constraint)) throw new Error(`chart Kubernetes version constraint ${JSON.stringify(constraint)} is invalid`);
  if (!satisfiesHelmVersion(kubeVersion, constraint)) {
    throw new Error(`chart requires Kubernetes version ${constraint}, but ${kubeVersion} is configured`);
  }
}

function parseManifestHeader(source: string): { kind: string; name: string; hook: boolean; testHook: boolean } {
  try {
    const parsed = parseYamlDocument(source, "rendered manifest");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const document = parsed as Record<string, unknown>;
      const metadata = document.metadata;
      const name = metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
        ? String((metadata as Record<string, unknown>).name ?? "")
        : "";
      const annotations = metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>).annotations
        : undefined;
      const hook = annotations !== null && typeof annotations === "object" && !Array.isArray(annotations) &&
        typeof (annotations as Record<string, unknown>)["helm.sh/hook"] === "string";
      const hookEvents = hook ? String((annotations as Record<string, unknown>)["helm.sh/hook"]).split(",").map((entry) => entry.trim().toLowerCase()) : [];
      const testHook = hookEvents.some((event) => event === "test" || event === "test-success");
      return { kind: String(document.kind ?? ""), name, hook, testHook };
    }
  } catch {
    const kind = /^\s*kind:\s*([^\s#]+)/mu.exec(source)?.[1] ?? "";
    const name = /^\s*name:\s*([^\s#]+)/mu.exec(source)?.[1] ?? "";
    const hook = /helm\.sh\/hook\s*:/u.test(source);
    const testHook = /helm\.sh\/hook\s*:\s*["']?(?:test|test-success)(?:\s*,|["']?\s*$)/mu.test(source);
    return { kind, name, hook, testHook };
  }
  return { kind: "", name: "", hook: false, testHook: false };
}

function matchHelmTemplatePath(pattern: string, source: string): boolean {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "\\") {
      const escaped = pattern[index + 1];
      if (escaped === undefined) return false;
      expression += escaped.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      index += 1;
    } else if (character === "*") expression += "[^/]*";
    else if (character === "?") expression += "[^/]";
    else if (character === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close < 0) return false;
      const classContents = pattern.slice(index + 1, close);
      expression += `[${classContents.startsWith("!") ? `^${classContents.slice(1)}` : classContents}]`;
      index = close;
    } else expression += character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`${expression}$`, "u").test(source);
}

const installOrder = [
  "PriorityClass", "Namespace", "NetworkPolicy", "ResourceQuota", "LimitRange", "PodSecurityPolicy",
  "PodDisruptionBudget", "ServiceAccount", "Secret", "SecretList", "ConfigMap", "StorageClass",
  "PersistentVolume", "PersistentVolumeClaim", "CustomResourceDefinition", "ClusterRole", "ClusterRoleList",
  "ClusterRoleBinding", "ClusterRoleBindingList", "Role", "RoleList", "RoleBinding", "RoleBindingList",
  "Service", "DaemonSet", "Pod", "ReplicationController", "ReplicaSet", "Deployment", "HorizontalPodAutoscaler",
  "StatefulSet", "Job", "CronJob", "IngressClass", "Ingress", "APIService", "MutatingWebhookConfiguration",
  "ValidatingWebhookConfiguration",
];
const installRank = new Map(installOrder.map((kind, index) => [kind, index]));

function kindRank(kind: string): number {
  return installRank.get(kind) ?? installOrder.length;
}
