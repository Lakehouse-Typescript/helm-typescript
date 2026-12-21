import { Scalar, stringify as stringifyYaml } from "yaml";
import { coalesceChartValues } from "./render.js";
import type { ChartDependency, ChartMetadata, HelmChart } from "./chart.js";
import { compareUtf8 } from "./string-order.js";
import { formatReleaseTime, isZeroReleaseTime } from "./release-list.js";
import { TemplateEngine } from "./template-engine.js";
import {
  KubernetesReleaseStorage,
  type HelmReleaseStorageOptions,
  type HelmStoredRelease,
  type HelmStoredReleaseChart,
  type HelmStoredReleaseHook,
  type ReleaseStorage,
} from "./release-storage.js";
import type { Values } from "./yaml.js";

export interface GetReleaseOptions extends Omit<HelmReleaseStorageOptions, "allNamespaces" | "selector"> {
  readonly releaseName: string;
  readonly revision?: number;
}

export interface FormatReleaseValuesOptions {
  readonly allValues?: boolean;
  readonly output?: "table" | "json" | "yaml";
}

export interface HelmReleaseMetadata {
  readonly name: string;
  readonly chart: string;
  readonly version: string;
  readonly appVersion: string;
  readonly annotations?: Readonly<Record<string, string>>;
  readonly labels?: Readonly<Record<string, string>>;
  readonly dependencies?: readonly Readonly<Record<string, unknown>>[];
  readonly namespace: string;
  readonly revision: number;
  readonly status: string;
  readonly deployedAt: string;
  readonly applyMethod?: string;
}

export async function getRelease(options: GetReleaseOptions, storage: ReleaseStorage = new KubernetesReleaseStorage()): Promise<HelmStoredRelease> {
  const releases = await storage.list(options);
  const matches = releases.filter((release) => release.name === options.releaseName);
  const release = options.revision === undefined || options.revision === 0
    ? matches.reduce<HelmStoredRelease | undefined>((latest, candidate) => !latest || candidate.revision > latest.revision ? candidate : latest, undefined)
    : matches.find((candidate) => candidate.revision === options.revision);
  if (!release) throw new Error("release: not found");
  return release;
}

export function getReleaseValues(release: HelmStoredRelease, allValues = false): Values | undefined {
  if (!allValues) return release.config;
  if (!release.chart) return release.config ?? {};
  return coalesceChartValues(asHelmChart(release.chart), release.config ?? {});
}

export function getReleaseMetadata(release: HelmStoredRelease): HelmReleaseMetadata {
  const chartMetadata = release.chart?.metadata;
  const annotations = optionalStringMap(chartMetadata?.annotations);
  const labels = optionalStringMap(release.labels);
  const dependencies = Array.isArray(chartMetadata?.dependencies)
    ? chartMetadata.dependencies.filter(isRecord)
    : undefined;
  return {
    name: release.name,
    chart: release.chartName ?? "",
    version: release.chartVersion ?? "",
    appVersion: release.appVersion ?? "",
    ...(annotations === undefined ? {} : { annotations }),
    ...(labels === undefined ? {} : { labels }),
    ...(dependencies === undefined || dependencies.length === 0 ? {} : { dependencies }),
    namespace: release.namespace,
    revision: release.revision,
    status: release.status,
    deployedAt: formatReleaseTime(isZeroReleaseTime(release.lastDeployed) ? "0001-01-01T00:00:00Z" : release.lastDeployed ?? "", "2006-01-02T15:04:05Z07:00"),
    ...(release.applyMethod ? { applyMethod: release.applyMethod } : {}),
  };
}

export function formatReleaseMetadata(metadata: HelmReleaseMetadata, output: "table" | "json" | "yaml" = "table"): string {
  if (output === "json") return `${JSON.stringify(sortMetadataMaps(metadata))}\n`;
  if (output === "yaml") return encodeReleaseYaml({ ...metadata, deployedAt: quotedYamlString(metadata.deployedAt) });

  const applyMethod = metadata.applyMethod === undefined || metadata.applyMethod === ""
    ? "client-side apply (defaulted)"
    : metadata.applyMethod === "csa"
      ? "client-side apply"
      : metadata.applyMethod === "ssa"
        ? "server-side apply"
        : `unknown (${JSON.stringify(metadata.applyMethod)})`;
  const dependencies = [...(metadata.dependencies ?? [])]
    .map((dependency) => typeof dependency.name === "string" ? dependency.name : "")
    .filter((name) => name !== "")
    .sort(compareUtf8)
    .join(",");
  return [
    `NAME: ${metadata.name}`,
    `CHART: ${metadata.chart}`,
    `VERSION: ${metadata.version}`,
    `APP_VERSION: ${metadata.appVersion}`,
    `ANNOTATIONS: ${formatLabelSet(metadata.annotations ?? {})}`,
    `LABELS: ${formatLabelSet(metadata.labels ?? {})}`,
    `DEPENDENCIES: ${dependencies}`,
    `NAMESPACE: ${metadata.namespace}`,
    `REVISION: ${metadata.revision}`,
    `STATUS: ${metadata.status}`,
    `DEPLOYED_AT: ${metadata.deployedAt}`,
    `APPLY_METHOD: ${applyMethod}`,
  ].join("\n") + "\n";
}

function sortMetadataMaps(metadata: HelmReleaseMetadata): HelmReleaseMetadata {
  const sortedMap = (value: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> | undefined => (
    value === undefined ? undefined : Object.fromEntries(Object.keys(value).sort(compareUtf8).map((key) => [key, value[key] ?? ""]))
  );
  const annotations = sortedMap(metadata.annotations);
  const labels = sortedMap(metadata.labels);
  return {
    ...metadata,
    ...(annotations === undefined ? {} : { annotations }),
    ...(labels === undefined ? {} : { labels }),
  };
}

export function formatReleaseValues(values: Values | undefined, options: FormatReleaseValuesOptions = {}): string {
  const data = sortJsonValue(values ?? null);
  if (options.output === "json") return `${JSON.stringify(data)}\n`;
  const yaml = encodeReleaseYaml(data);
  if (options.output === "yaml") return yaml;
  return `${options.allValues ? "COMPUTED VALUES" : "USER-SUPPLIED VALUES"}:\n${yaml}`;
}

function sortJsonValue(value: unknown): unknown {
  if (value instanceof Scalar) return value;
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort(compareUtf8).map((key) => [key, sortJsonValue(value[key])]));
}

function encodeReleaseYaml(value: unknown): string {
  return stringifyYaml(sortJsonValue(value), { indentSeq: false, lineWidth: 0 });
}

function quotedYamlString(value: string): Scalar<string> {
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function formatLabelSet(labels: Readonly<Record<string, string>>): string {
  return Object.keys(labels).sort(compareUtf8).map((key) => `${key}=${labels[key] ?? ""}`).join(",");
}

function optionalStringMap(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

export function formatReleaseManifest(release: HelmStoredRelease): string {
  return `${release.manifest ?? ""}\n`;
}

export function formatReleaseNotes(release: HelmStoredRelease): string {
  return release.notes ? `NOTES:\n${release.notes}\n` : "";
}

export function formatReleaseHooks(release: HelmStoredRelease): string {
  return (release.hooks ?? []).map((hook) => `---\n# Source: ${hook.path}\n${hook.manifest}\n`).join("");
}

export function formatReleaseAll(release: HelmStoredRelease): string {
  let output = `NAME: ${release.name}\n`;
  if (!isZeroReleaseTime(release.lastDeployed)) {
    output += `LAST DEPLOYED: ${formatReleaseTime(release.lastDeployed ?? "", "Mon Jan _2 15:04:05 2006")}\n`;
  }
  output += `NAMESPACE: ${release.namespace}\n`;
  output += `STATUS: ${release.status}\n`;
  output += `REVISION: ${release.revision}\n`;
  output += `CHART: ${release.chartName ?? ""}\n`;
  output += `VERSION: ${release.chartVersion ?? ""}\n`;
  output += `APP_VERSION: ${release.appVersion ?? ""}\n`;
  output += `DESCRIPTION: ${release.description ?? ""}\n`;
  output += formatReleaseTestSuite(release);
  output += `USER-SUPPLIED VALUES:\n${encodeReleaseYaml(release.config ?? null)}\n`;
  output += `COMPUTED VALUES:\n${encodeReleaseYaml(getReleaseValues(release, true) ?? null)}\n`;
  output += `HOOKS:\n${formatReleaseHooks(release)}`;
  output += `MANIFEST:\n${release.manifest ?? ""}\n`;
  if (release.notes) output += `NOTES:\n${release.notes.trim()}\n`;
  return output;
}

export function formatReleaseAllTemplate(release: HelmStoredRelease, template: string): string {
  const engine = new TemplateEngine({ strictFunctionValidation: true });
  engine.add("get-release", template);
  return engine.render("get-release", { Release: releaseToTemplateData(release) });
}

export function formatReleaseTestSuite(release: HelmStoredRelease): string {
  const testHooks = (release.hooks ?? []).filter((hook) => Array.isArray(hook.events) && hook.events.includes("test"));
  if (testHooks.length === 0) return "TEST SUITE: None\n";
  let output = "";
  for (const hook of testHooks) {
    const lastRun = isRecord(hook.last_run) ? hook.last_run : {};
    const startedAt = typeof lastRun.started_at === "string" ? lastRun.started_at : "";
    if (isZeroReleaseTime(startedAt)) continue;
    const completedAt = typeof lastRun.completed_at === "string" ? lastRun.completed_at : "";
    output += `TEST SUITE:     ${typeof hook.name === "string" ? hook.name : ""}\n`;
    output += `Last Started:   ${formatReleaseTime(startedAt, "Mon Jan _2 15:04:05 2006")}\n`;
    output += `Last Completed: ${formatReleaseTime(isZeroReleaseTime(completedAt) ? "0001-01-01T00:00:00Z" : completedAt, "Mon Jan _2 15:04:05 2006")}\n`;
    output += `Phase:          ${typeof lastRun.phase === "string" ? lastRun.phase : ""}\n\n`;
  }
  return output;
}

function releaseToTemplateData(release: HelmStoredRelease): Record<string, unknown> {
  return {
    Name: release.name,
    Info: {
      Description: release.description ?? "",
      Status: release.status,
      Notes: release.notes ?? "",
      LastDeployed: release.lastDeployed ?? "",
      RollbackRevision: release.rollbackRevision ?? 0,
    },
    ...(release.chart === undefined ? {} : { Chart: templateChartData(release.chart) }),
    Config: release.config ?? {},
    Manifest: release.manifest ?? "",
    Hooks: (release.hooks ?? []).map(templateHookData),
    Version: release.revision,
    Namespace: release.namespace,
    Labels: release.labels,
    ...(release.applyMethod === undefined ? {} : { ApplyMethod: release.applyMethod }),
  };
}

function templateChartData(chart: HelmStoredReleaseChart): Record<string, unknown> {
  const metadata = Object.fromEntries(Object.entries(chart.metadata).map(([key, value]) => [
    goFieldName(key),
    key === "dependencies" && Array.isArray(value) ? value.map((dependency) => isRecord(dependency) ? capitalizeRecordFields(dependency) : dependency) : value,
  ]));
  return {
    Metadata: metadata,
    Values: chart.values,
    Dependencies: chart.dependencies.map(templateChartData),
  };
}

function templateHookData(hook: HelmStoredReleaseHook): Record<string, unknown> {
  return capitalizeRecordFields(hook);
}

function capitalizeRecordFields(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [goFieldName(key), child]));
}

function goFieldName(value: string): string {
  return value.replace(/_([a-z])/gu, (_match, letter: string) => letter.toUpperCase()).replace(/^[a-z]/u, (letter) => letter.toUpperCase());
}

function asHelmChart(chart: HelmStoredReleaseChart): HelmChart {
  const name = typeof chart.metadata.name === "string" ? chart.metadata.name : "";
  const version = typeof chart.metadata.version === "string" ? chart.metadata.version : "";
  const apiVersion = typeof chart.metadata.apiVersion === "string" ? chart.metadata.apiVersion : "v2";
  const dependencies = Array.isArray(chart.metadata.dependencies)
    ? chart.metadata.dependencies.filter(isRecord) as unknown as ChartDependency[]
    : undefined;
  const metadata: ChartMetadata = {
    apiVersion,
    name,
    version,
    ...(dependencies === undefined ? {} : { dependencies }),
  };
  return {
    path: "",
    metadata,
    values: chart.values,
    dependencies: chart.dependencies.map(asHelmChart),
    templates: [],
    files: [],
    raw: new Map(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
