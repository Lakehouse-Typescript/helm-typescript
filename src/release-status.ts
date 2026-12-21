import { KubernetesObjectApi, VersionApi } from "@kubernetes/client-node";
import { Scalar, parseAllDocuments, stringify as stringifyYaml } from "yaml";
import { compareUtf8 } from "./string-order.js";
import { formatReleaseTime, isZeroReleaseTime } from "./release-list.js";
import { formatReleaseTestSuite, getRelease } from "./release-get.js";
import {
  createHelmKubeConfig,
  getKubernetesServerVersion,
  getHelmKubeGroups,
  getHelmKubeRateLimitOptions,
  installHelmKubeTransport,
  type HelmReleaseStorageOptions,
  type HelmStoredReleaseChart,
  type HelmStoredRelease,
  type HelmStoredReleaseHook,
  type ReleaseStorage,
  KubernetesReleaseStorage,
} from "./release-storage.js";

export interface ReleaseStatusOptions extends Omit<HelmReleaseStorageOptions, "allNamespaces" | "selector"> {
  readonly releaseName: string;
  readonly revision?: number;
  readonly output?: "table" | "json" | "yaml";
  readonly colorMode?: "never" | "auto" | "always";
}

export type HelmReleaseStatusResources = Readonly<Record<string, readonly unknown[]>>;

export async function getReleaseStatus(
  options: ReleaseStatusOptions,
  storage: ReleaseStorage = new KubernetesReleaseStorage(),
): Promise<{ readonly release: HelmStoredRelease; readonly resources: HelmReleaseStatusResources }> {
  const kubeConfig = createHelmKubeConfig(options);
  const groups = getHelmKubeGroups(options);
  const versionApi = kubeConfig.makeApiClient(VersionApi);
  installHelmKubeTransport(versionApi, { groups, ...getHelmKubeRateLimitOptions(options) });
  await getKubernetesServerVersion(versionApi, kubeConfig);

  const release = await getRelease(options, storage);
  const objectApi = KubernetesObjectApi.makeApiClient(kubeConfig);
  const tableResources = options.output === undefined || options.output === "table";
  let rawResourceResponse: unknown;
  installHelmKubeTransport(objectApi, {
    groups,
    ...getHelmKubeRateLimitOptions(options),
    tableResources,
    onResponse: (requestUrl, body) => {
      if (!isKubernetesObjectUrl(requestUrl)) return;
      try {
        rawResourceResponse = JSON.parse(body) as unknown;
      } catch {
        rawResourceResponse = undefined;
      }
    },
  });
  const resources: Record<string, unknown[]> = {};
  const documents = parseAllDocuments(release.manifest ?? "");

  for (const document of documents) {
    if (document.errors.length > 0) throw document.errors[0];
    const value = document.toJSON();
    if (!isRecord(value)) continue;
    const apiVersion = typeof value.apiVersion === "string" && value.apiVersion !== "" ? value.apiVersion : "v1";
    const kind = typeof value.kind === "string" ? value.kind : "";
    const metadata = isRecord(value.metadata) ? value.metadata : {};
    const name = typeof metadata.name === "string" ? metadata.name : "";
    if (kind === "" || name === "") throw new Error("unable to recognize release manifest resource");
    const namespace = typeof metadata.namespace === "string" && metadata.namespace !== "" ? metadata.namespace : release.namespace;
    rawResourceResponse = undefined;
    const object = await readReleaseResource(objectApi, { apiVersion, kind, metadata: { name, namespace } });
    if (object === undefined) continue;
    const key = `${apiVersion}/${kind}`;
    (resources[key] ??= []).push(rawResourceResponse ?? object);
  }

  return { release, resources };
}

export function formatReleaseStatus(
  release: HelmStoredRelease,
  resources: HelmReleaseStatusResources = {},
  output: "table" | "json" | "yaml" = "table",
  colorMode?: "never" | "auto" | "always",
): string {
  if (output === "json") return `${JSON.stringify(statusObject(release, resources, false))}\n`;
  if (output === "yaml") return stringifyYaml(sortJsonValue(statusObject(release, resources, true), true), { indentSeq: false, lineWidth: 0 });

  let result = `NAME: ${release.name}\n`;
  if (!isZeroReleaseTime(release.lastDeployed)) {
    result += `LAST DEPLOYED: ${formatReleaseTime(release.lastDeployed ?? "", "Mon Jan _2 15:04:05 2006")}\n`;
  }
  const color = shouldColorize(colorMode);
  result += `NAMESPACE: ${color ? `\u001b[36m${release.namespace}\u001b[0m` : release.namespace}\n`;
  result += `STATUS: ${colorizeStatus(release.statusMissing ? "" : release.status, color)}\n`;
  result += `REVISION: ${release.revision}\n`;
  result += `DESCRIPTION: ${release.description ?? ""}\n`;
  result += formatStatusResources(resources);
  result += formatReleaseTestSuite(release);
  if (release.notes) result += `NOTES:\n${release.notes.trim()}\n`;
  return result;
}

export function formatHelmReleaseOutput(release: HelmStoredRelease, output: "json" | "yaml"): string {
  const info: Record<string, unknown> = {};
  if (!isZeroReleaseTime(release.firstDeployed)) info.first_deployed = release.firstDeployed;
  if (!isZeroReleaseTime(release.lastDeployed)) info.last_deployed = release.lastDeployed;
  if (!isZeroReleaseTime(release.deleted)) info.deleted = release.deleted;
  if (release.description) info.description = release.description;
  if (release.status && !release.statusMissing) info.status = release.status;
  if (release.rollbackRevision) info.rollback_revision = release.rollbackRevision;
  if (release.notes) info.notes = release.notes;

  const result: Record<string, unknown> = {};
  if (release.name) result.name = release.name;
  result.info = info;
  if (release.chart) result.chart = helmReleaseChartObject(release.chart);
  if (release.config && Object.keys(release.config).length > 0) result.config = release.config;
  if (release.manifest) result.manifest = release.manifest;
  if (release.hooks && release.hooks.length > 0) result.hooks = release.hooks.map(helmReleaseHookObject);
  if (release.revision !== 0) result.version = release.revision;
  if (release.namespace) result.namespace = release.namespace;
  if (release.applyMethod) result.apply_method = release.applyMethod;

  if (output === "json") return `${JSON.stringify(result)}\n`;
  return stringifyYaml(sortJsonValue(result, true), { indentSeq: false, lineWidth: 0 });
}

function helmReleaseChartObject(chart: HelmStoredReleaseChart): Record<string, unknown> {
  const result: Record<string, unknown> = {
    ...(isRecord(chart.metadata) ? { metadata: chart.metadata } : {}),
    lock: chart.lock ?? null,
    templates: helmReleaseChartFiles(chart.templates),
    values: chart.values,
    schema: typeof chart.schema === "string" && chart.schema !== "" ? chart.schema : null,
    schemamodtime: typeof chart.schemamodtime === "string" && chart.schemamodtime !== "" ? chart.schemamodtime : "0001-01-01T00:00:00Z",
    files: helmReleaseChartFiles(chart.files),
  };
  if (typeof chart.modtime === "string" && chart.modtime !== "" && !isZeroReleaseTime(chart.modtime)) result.modtime = chart.modtime;
  return result;
}

function helmReleaseChartFiles(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.map((file) => {
    if (!isRecord(file)) return {};
    return {
      ...(typeof file.name === "string" ? { name: file.name } : {}),
      ...(typeof file.data === "string" ? { data: file.data } : {}),
      ...(typeof file.modtime === "string" && file.modtime !== "" && !isZeroReleaseTime(file.modtime) ? { modtime: file.modtime } : {}),
    };
  });
}

function helmReleaseHookObject(hook: HelmStoredReleaseHook): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of ["name", "kind", "path", "manifest"] as const) {
    if (typeof hook[key] === "string" && hook[key] !== "") result[key] = hook[key];
  }
  if (Array.isArray(hook.events) && hook.events.length > 0) result.events = hook.events;
  const rawLastRun = isRecord(hook.last_run) ? hook.last_run : {};
  const lastRun: Record<string, unknown> = { phase: typeof rawLastRun.phase === "string" ? rawLastRun.phase : "" };
  if (typeof rawLastRun.started_at === "string" && rawLastRun.started_at !== "" && !isZeroReleaseTime(rawLastRun.started_at)) lastRun.started_at = rawLastRun.started_at;
  if (typeof rawLastRun.completed_at === "string" && rawLastRun.completed_at !== "" && !isZeroReleaseTime(rawLastRun.completed_at)) lastRun.completed_at = rawLastRun.completed_at;
  result.last_run = lastRun;
  if (typeof hook.weight === "number" && hook.weight !== 0) result.weight = hook.weight;
  if (Array.isArray(hook.delete_policies) && hook.delete_policies.length > 0) result.delete_policies = hook.delete_policies;
  if (Array.isArray(hook.output_log_policies) && hook.output_log_policies.length > 0) result.output_log_policies = hook.output_log_policies;
  return result;
}

function shouldColorize(mode: "never" | "auto" | "always" | undefined): boolean {
  const selected = mode ?? (process.env.NO_COLOR ? "never" : process.env.HELM_COLOR?.toLowerCase() === "never" ? "never" : process.env.HELM_COLOR?.toLowerCase() === "always" ? "always" : "auto");
  return selected === "always" || (selected === "auto" && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
}

function colorizeStatus(status: string, enabled: boolean): string {
  if (!enabled) return status;
  const color = status === "deployed" ? 32 : status === "failed" || status === "unknown" ? 31 : ["pending-install", "pending-upgrade", "pending-rollback", "uninstalling"].includes(status) ? 33 : undefined;
  return color === undefined ? status : `\u001b[${color}m${status}\u001b[0m`;
}

function statusObject(release: HelmStoredRelease, resources: HelmReleaseStatusResources, quoteResourceDates: boolean): Record<string, unknown> {
  const info: Record<string, unknown> = {};
  if (!isZeroReleaseTime(release.firstDeployed)) info.first_deployed = statusTime(release.firstDeployed ?? "");
  if (!isZeroReleaseTime(release.lastDeployed)) info.last_deployed = statusTime(release.lastDeployed ?? "");
  if (!isZeroReleaseTime(release.deleted)) info.deleted = statusTime(release.deleted ?? "");
  if (release.description) info.description = release.description;
  if (release.status && !release.statusMissing) info.status = release.status;
  if (release.rollbackRevision) info.rollback_revision = release.rollbackRevision;
  if (release.notes) info.notes = release.notes;
  const resourceKeys = Object.keys(resources).sort(compareUtf8);
  if (resourceKeys.length > 0) {
    info.resources = Object.fromEntries(resourceKeys.map((key) => [key, resources[key]?.map((value) => sortJsonValue(value, quoteResourceDates)) ?? []]));
  }

  const result: Record<string, unknown> = {};
  if (release.name) result.name = release.name;
  if (Object.keys(info).length > 0) result.info = info;
  if (release.config && Object.keys(release.config).length > 0) result.config = sortJsonValue(release.config);
  if (release.manifest) result.manifest = release.manifest;
  if (release.hooks && release.hooks.length > 0) result.hooks = release.hooks.map(statusHookObject);
  if (release.revision !== 0) result.version = release.revision;
  if (release.namespace) result.namespace = release.namespace;
  if (release.applyMethod) result.apply_method = release.applyMethod;
  return result;
}

function statusHookObject(hook: HelmStoredReleaseHook): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of ["name", "kind", "path", "manifest"] as const) {
    const value = hook[key];
    if (typeof value === "string" && value !== "") result[key] = value;
  }
  if (Array.isArray(hook.events) && hook.events.length > 0) result.events = hook.events;
  const rawLastRun = isRecord(hook.last_run) ? hook.last_run : {};
  const lastRun: Record<string, unknown> = {};
  if (typeof rawLastRun.started_at === "string" && rawLastRun.started_at !== "") lastRun.started_at = statusTime(rawLastRun.started_at);
  if (typeof rawLastRun.completed_at === "string" && rawLastRun.completed_at !== "") lastRun.completed_at = statusTime(rawLastRun.completed_at);
  lastRun.phase = typeof rawLastRun.phase === "string" ? rawLastRun.phase : "";
  result.last_run = lastRun;
  if (typeof hook.weight === "number" && hook.weight !== 0) result.weight = hook.weight;
  if (Array.isArray(hook.delete_policies) && hook.delete_policies.length > 0) result.delete_policies = hook.delete_policies;
  if (Array.isArray(hook.output_log_policies) && hook.output_log_policies.length > 0) result.output_log_policies = hook.output_log_policies;
  return result;
}

function statusTime(value: string): string | Scalar<string> {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) return value;
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function sortJsonValue(value: unknown, quoteDates = false): unknown {
  if (value instanceof Scalar) return value;
  if (value instanceof Date) {
    const formatted = formatKubernetesDate(value);
    if (!quoteDates) return formatted;
    const scalar = new Scalar(formatted);
    scalar.type = Scalar.QUOTE_DOUBLE;
    return scalar;
  }
  if (quoteDates && typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) {
    const scalar = new Scalar(value);
    scalar.type = Scalar.QUOTE_DOUBLE;
    return scalar;
  }
  if (Array.isArray(value)) return value.map((item) => sortJsonValue(item, quoteDates));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort(compareUtf8).map((key) => [key, sortJsonValue(value[key], quoteDates)]));
}

function formatKubernetesDate(value: Date): string {
  const formatted = value.toISOString();
  return formatted.replace(/\.(\d{3})Z$/u, (_match, fraction: string) => fraction === "000" ? "Z" : `.${fraction.replace(/0+$/u, "")}Z`);
}

function isKubernetesObjectUrl(value: string): boolean {
  const pathname = new URL(value).pathname;
  return /^\/api\/v[^/]+\/.+/u.test(pathname) || /^\/apis\/[^/]+\/v[^/]+\/.+/u.test(pathname);
}

async function readReleaseResource(
  api: KubernetesObjectApi,
  object: { apiVersion: string; kind: string; metadata: { name: string; namespace: string } },
): Promise<unknown | undefined> {
  try {
    return await api.read(object as Parameters<KubernetesObjectApi["read"]>[0]);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.statusCode === 404 || error.status === 404 || (isRecord(error.body) && error.body.code === 404);
}

function formatStatusResources(resources: HelmReleaseStatusResources): string {
  const keys = Object.keys(resources).sort(compareUtf8);
  if (keys.length === 0) return "";
  let contents = "";
  for (const key of keys) {
    contents += `==> ${key}\n`;
    const objects = resources[key] ?? [];
    if (objects.length > 0) contents += formatResourceObjects(objects);
    contents += "\n";
  }
  return `RESOURCES:\n${contents}\n`;
}

function formatResourceObjects(objects: readonly unknown[]): string {
  const tables = objects.map(asTable).filter((table): table is KubernetesTable => table !== undefined);
  const tableOutput = tables.length > 0 ? formatKubernetesTables(tables) : "";
  const fallbackOutput = objects.filter((object) => asTable(object) === undefined).map(formatFallbackResource).join("");
  return `${tableOutput}${fallbackOutput}`;
}

interface KubernetesTable {
  readonly columnDefinitions: readonly { readonly name: string; readonly priority?: number }[];
  readonly rows: readonly { readonly cells: readonly unknown[] }[];
}

function asTable(value: unknown): KubernetesTable | undefined {
  if (!isRecord(value) || value.kind !== "Table" || !Array.isArray(value.columnDefinitions) || !Array.isArray(value.rows)) return undefined;
  return value as unknown as KubernetesTable;
}

function formatKubernetesTables(tables: readonly KubernetesTable[]): string {
  const first = tables.find((table) => table.rows.length > 0);
  if (!first) return "";
  const columns = first.columnDefinitions.filter((column) => (column.priority ?? 0) === 0);
  const rows = tables.flatMap((table) => table.rows.map((row) => row.cells));
  const visibleRows = rows.map((row) => columns.map((_column, index) => displayCell(row[index])));
  const headers = columns.map((column) => column.name.toUpperCase());
  return formatTabularRows(headers, visibleRows);
}

function displayCell(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return String(value);
}

function formatFallbackResource(value: unknown): string {
  if (!isRecord(value)) return "";
  const metadata = isRecord(value.metadata) ? value.metadata : {};
  const name = typeof metadata.name === "string" ? metadata.name : "";
  if (name === "") return "";
  return formatTabularRows(["NAME", "AGE"], [[name, humanDurationSince(metadata.creationTimestamp)]]);
}

function formatTabularRows(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  if (headers.length === 0 || rows.length === 0) return "";
  const widths = headers.map((header, index) => Math.max(6, Buffer.byteLength(header), ...rows.map((row) => Buffer.byteLength(row[index] ?? ""))));
  const printRow = (row: readonly string[]) => row.map((cell, index) => `${cell}${index === row.length - 1 ? "" : " ".repeat(Math.max(0, (widths[index] ?? 0) - Buffer.byteLength(cell)) + 3)}`).join("") + "\n";
  return printRow(headers) + rows.map(printRow).join("");
}

function humanDurationSince(value: unknown): string {
  if (typeof value !== "string" || value === "") return "<unknown>";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "<unknown>";
  const seconds = Math.trunc((Date.now() - timestamp) / 1000);
  if (seconds < -1) return "<invalid>";
  if (seconds < 0) return "0s";
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.trunc(seconds / 60);
  if (minutes < 10) return `${minutes}m${seconds % 60 === 0 ? "" : `${seconds % 60}s`}`;
  if (minutes < 180) return `${minutes}m`;
  const hours = Math.trunc(seconds / 3600);
  if (hours < 8) return `${hours}h${Math.trunc((seconds % 3600) / 60) === 0 ? "" : `${Math.trunc((seconds % 3600) / 60)}m`}`;
  if (hours < 48) return `${hours}h`;
  if (hours < 24 * 8) return `${Math.trunc(hours / 24)}d${hours % 24 === 0 ? "" : `${hours % 24}h`}`;
  if (hours < 24 * 365 * 2) return `${Math.trunc(hours / 24)}d`;
  const years = Math.trunc(hours / 24 / 365);
  const days = Math.trunc(hours / 24) % 365;
  return days === 0 ? `${years}y` : `${years}y${days}d`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
