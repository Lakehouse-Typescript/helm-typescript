import { gunzipSync, gzipSync } from "node:zlib";
import { sortKeys, stringifyJson } from "../compat/encoding/go-json.js";
import { isRecord } from "../record.js";
import { isZeroReleaseTime } from "./release-time.js";
import type { Values } from "../yaml.js";

/* A release, and the form in which Helm stores it: JSON that is packed with gzip and written as base64. */

export interface HelmStoredReleaseChart extends Readonly<Record<string, unknown>> {
  readonly metadata: Readonly<Record<string, unknown>>;
  /** The defaults of the chart. Null when it has no values.yaml. */
  readonly values: Values | null;
  readonly dependencies: readonly HelmStoredReleaseChart[];
}

export interface HelmStoredReleaseHook extends Readonly<Record<string, unknown>> {
  readonly path: string;
  readonly manifest: string;
}

export interface HelmStoredRelease {
  readonly name: string;
  readonly namespace: string;
  readonly revision: number;
  readonly status: string;
  readonly firstDeployed?: string;
  readonly lastDeployed?: string;
  readonly deleted?: string;
  readonly chartName?: string;
  readonly chartVersion?: string;
  readonly appVersion?: string;
  readonly description?: string;
  readonly rollbackRevision?: number;
  readonly chart?: HelmStoredReleaseChart;
  readonly config?: Values;
  readonly manifest?: string;
  readonly notes?: string;
  readonly hooks?: readonly HelmStoredReleaseHook[];
  readonly applyMethod?: string;
  readonly labels: Readonly<Record<string, string>>;
}

/** What a release storage has to keep. Every `HelmStoredRelease` is one. */
export interface HelmReleaseStorageRecord {
  readonly name: string;
  readonly namespace: string;
  readonly revision: number;
  readonly status: string;
  readonly firstDeployed?: string;
  readonly lastDeployed?: string;
  readonly deleted?: string;
  readonly description?: string;
  readonly rollbackRevision?: number;
  readonly chart?: unknown;
  readonly config?: Values;
  readonly manifest?: string;
  readonly notes?: string;
  readonly resources?: Readonly<Record<string, readonly unknown[]>>;
  readonly hooks?: readonly unknown[];
  readonly applyMethod?: string;
  readonly labels: Readonly<Record<string, string>>;
}

const gzipHeader = Buffer.from([0x1f, 0x8b, 0x08]);

/** The name of the object that holds a release. */
export function helmReleaseStorageKey(name: string, revision: number): string {
  if (name === "") throw new Error("release name must not be empty");
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("release revision must be a positive safe integer");
  return `sh.helm.release.v1.${name}.v${revision}`;
}

export function encodeHelmReleaseRecord(release: HelmReleaseStorageRecord): string {
  return gzipSync(stringifyJson(toReleaseObject(release)), { level: 9 }).toString("base64");
}

/** Reads what `encodeHelmReleaseRecord` or Helm wrote. The labels of a release are stored elsewhere. */
export function decodeReleaseRecord(text: string): HelmStoredRelease {
  const bytes = Buffer.from(text, "base64");
  const content: unknown = JSON.parse((bytes.subarray(0, 3).equals(gzipHeader) ? gunzipSync(bytes) : bytes).toString("utf8"));
  if (!isRecord(content)) throw new Error("a release has to be an object");
  const { info, chart, hooks, config, version } = content;
  const { status, description, notes, first_deployed: firstDeployed, last_deployed: lastDeployed, deleted, rollback_revision: rollbackRevision } = isRecord(info) ? info : {};
  const readTexts = (fields: Readonly<Record<string, unknown>>): Record<string, string> =>
    Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
  const name = typeof content.name === "string" ? content.name : "";
  const revision = Number(version ?? 0);
  if (name === "" || !Number.isSafeInteger(revision)) throw new Error("a release needs a name and a version");
  return withChartFields({
    name,
    namespace: typeof content.namespace === "string" ? content.namespace : "",
    revision,
    status: typeof status === "string" ? status : "",
    description: typeof description === "string" ? description : "",
    ...readTexts({ firstDeployed, lastDeployed, deleted, notes, manifest: content.manifest, applyMethod: content.apply_method }),
    ...(typeof rollbackRevision === "number" && rollbackRevision !== 0 ? { rollbackRevision } : {}),
    ...(isRecord(config) ? { config: config as Values } : {}),
    ...(Array.isArray(hooks) ? { hooks: hooks.filter(isRecord).map((hook) => ({ ...hook, path: String(hook.path ?? ""), manifest: String(hook.manifest ?? "") })) } : {}),
    labels: {},
  }, chart);
}

/** Adds a chart to a release, together with the fields that describe it. */
export function withChartFields(release: Omit<HelmStoredRelease, "chart">, chart: unknown): HelmStoredRelease {
  const stored = readStoredChart(chart);
  if (stored === undefined) return release;
  const { name, version, appVersion } = stored.metadata;
  return {
    ...release,
    chart: stored,
    ...(typeof name === "string" ? { chartName: name } : {}),
    ...(typeof version === "string" ? { chartVersion: version } : {}),
    ...(typeof appVersion === "string" ? { appVersion } : {}),
  };
}

function readStoredChart(chart: unknown): HelmStoredReleaseChart | undefined {
  if (!isRecord(chart) || !isRecord(chart.metadata)) return undefined;
  return {
    ...chart,
    metadata: chart.metadata,
    values: isRecord(chart.values) ? chart.values as Values : null,
    dependencies: Array.isArray(chart.dependencies) ? chart.dependencies.map(readStoredChart).filter((child) => child !== undefined) : [],
  };
}

/** The release as Helm writes it to JSON and YAML. Empty fields are left out. */
export function toReleaseObject(release: HelmReleaseStorageRecord): Record<string, unknown> {
  const { name, namespace, revision, chart, config = {}, manifest, hooks = [], applyMethod, resources = {} } = release;
  const info = {
    first_deployed: readTime(release.firstDeployed),
    last_deployed: readTime(release.lastDeployed),
    deleted: readTime(release.deleted),
    description: release.description,
    status: release.status,
    rollback_revision: release.rollbackRevision,
    notes: release.notes,
    resources: Object.keys(resources).length === 0 ? undefined : resources,
  };
  return dropEmpty({
    name,
    info: dropEmpty(info),
    chart: isRecord(chart) ? toChartObject(chart) : chart,
    config: Object.keys(config).length === 0 ? undefined : sortKeys(config),
    manifest,
    hooks: hooks.length === 0 ? undefined : hooks.filter(isRecord).map(toHookObject),
    version: revision,
    namespace,
    apply_method: applyMethod,
  });
}

/** Helm does not store the subcharts of a chart. Their values and templates are part of the release already. */
function toChartObject(chart: Record<string, unknown>): Record<string, unknown> {
  const { metadata, lock, templates, values, schema, schemamodtime, files, modtime } = chart;
  const readFiles = (value: unknown): unknown => Array.isArray(value) && value.length > 0 ? value : null;
  return {
    metadata: metadata ?? null,
    lock: lock ?? null,
    templates: readFiles(templates),
    values: values ?? null,
    schema: schema === "" ? null : schema ?? null,
    schemamodtime: schemamodtime ?? "0001-01-01T00:00:00Z",
    files: readFiles(files),
    ...(readTime(modtime) === undefined ? {} : { modtime }),
  };
}

function toHookObject(hook: Record<string, unknown>): Record<string, unknown> {
  const { name, kind, path, manifest, events, last_run: lastRun, weight, delete_policies, output_log_policies } = hook;
  const { started_at, completed_at, phase } = isRecord(lastRun) ? lastRun : {};
  return {
    ...dropEmpty({ name, kind, path, manifest, events }),
    last_run: { ...dropEmpty({ started_at: readTime(started_at), completed_at: readTime(completed_at) }), phase: phase ?? "" },
    ...dropEmpty({ weight, delete_policies, output_log_policies }),
  };
}

const readTime = (value: unknown): string | undefined => typeof value === "string" && !isZeroReleaseTime(value) ? value : undefined;

function dropEmpty(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) =>
    value !== undefined && value !== null && value !== "" && value !== 0 && !(Array.isArray(value) && value.length === 0)));
}

// Labels

const systemLabels = ["name", "owner", "status", "version", "createdAt", "modifiedAt"];

/** Leaves out the labels that Helm sets itself on a stored release. */
export function getUserLabels(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).filter(([name]) => !systemLabels.includes(name)));
}

export function validateReleaseLabels(labels: Readonly<Record<string, string>>): void {
  if (!systemLabels.some((label) => Object.hasOwn(labels, label))) return;
  throw new Error(`user supplied labels contains system reserved label name. System labels: [${systemLabels.join(" ")}]`);
}

/** The labels of a stored release: those of the user, and the ones that Helm looks for. */
export function createStorageLabels(release: HelmReleaseStorageRecord, timeLabel: "createdAt" | "modifiedAt"): Record<string, string> {
  return {
    ...release.labels,
    [timeLabel]: String(Math.floor(Date.now() / 1000)),
    name: release.name,
    owner: "helm",
    status: release.status,
    version: String(release.revision),
  };
}
