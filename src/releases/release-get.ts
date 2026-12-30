import type { ChartDependency, ChartMetadata, HelmChart } from "../charts/chart.js";
import { coalesceValues } from "../charts/chart-values.js";
import type { ColorMode } from "../cli/environment.js";
import { encodeGoJson, sortKeys } from "../compat/encoding/go-json.js";
import { quoteGoString } from "../compat/go-quote.js";
import { HelmLog } from "../helm-log.js";
import { isRecord } from "../record.js";
import { assertReleaseName } from "./release-names.js";
import { ReleaseReader } from "./release-records.js";
import { formatReleaseReport, type OutputFormat } from "./release-status.js";
import {
  KubernetesReleaseStorage,
  type HelmReleaseStorageOptions,
  type HelmStoredRelease,
  type HelmStoredReleaseChart,
  type ReleaseStorage,
} from "./release-storage.js";
import { formatReleaseTime } from "./release-time.js";
import { compareUtf8 } from "../string-order.js";
import { stringifyYaml, type Values } from "../yaml.js";

export interface GetReleaseOptions extends Omit<HelmReleaseStorageOptions, "allNamespaces" | "selector"> {
  readonly releaseName: string;
  readonly revision?: number;
}

export interface FormatReleaseValuesOptions {
  readonly allValues?: boolean;
  readonly output?: OutputFormat;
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

/** Reads a stored release: the given revision, or the last one. */
export async function getRelease(options: GetReleaseOptions, storage: ReleaseStorage = new KubernetesReleaseStorage()): Promise<HelmStoredRelease> {
  assertReleaseName(options.releaseName, "releaseContent: Release name is invalid");
  return new ReleaseReader(storage, options, new HelmLog(options)).get(options.releaseName, options.revision);
}

export function getReleaseValues(release: HelmStoredRelease, allValues = false): Values | undefined {
  if (!allValues) return release.config;
  if (!release.chart) return release.config ?? {};
  return coalesceValues(asHelmChart(release.chart), release.config ?? {});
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
    deployedAt: formatReleaseTime(release.lastDeployed, "2006-01-02T15:04:05Z07:00"),
    ...(release.applyMethod ? { applyMethod: release.applyMethod } : {}),
  };
}

const applyMethods: ReadonlyMap<string, string> = new Map([
  ["", "client-side apply (defaulted)"],
  ["csa", "client-side apply"],
  ["ssa", "server-side apply"],
]);

export function formatReleaseMetadata(metadata: HelmReleaseMetadata, output: OutputFormat = "table"): string {
  if (output === "json") return `${encodeGoJson({ ...metadata, ...sortKeys({ annotations: metadata.annotations, labels: metadata.labels }) as object })}\n`;
  if (output === "yaml") return stringifyYaml(metadata);

  const { applyMethod = "" } = metadata;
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
    `APPLY_METHOD: ${applyMethods.get(applyMethod) ?? `unknown (${quoteGoString(applyMethod)})`}`,
  ].join("\n") + "\n";
}

export function formatReleaseValues(values: Values | undefined, options: FormatReleaseValuesOptions = {}): string {
  if (options.output === "json") return `${encodeGoJson(sortKeys(values ?? null))}\n`;
  const yaml = stringifyYaml(values ?? null);
  if (options.output === "yaml") return yaml;
  return `${options.allValues ? "COMPUTED VALUES" : "USER-SUPPLIED VALUES"}:\n${yaml}`;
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

/** Shows everything about a release, like "helm get all". */
export function formatReleaseAll(release: HelmStoredRelease, colorMode?: ColorMode): string {
  return formatReleaseReport(release, { colorMode, showChart: true, showDetails: true });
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
    values: chart.values ?? {},
    dependencies: chart.dependencies.map(asHelmChart),
    templates: [],
    files: [],
    raw: new Map(),
  };
}
