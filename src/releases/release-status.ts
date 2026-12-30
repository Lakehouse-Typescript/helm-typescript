import { getColors } from "../cli/colors.js";
import type { ColorMode } from "../cli/environment.js";
import { errorMessage } from "../compat/go-errors.js";
import { encodeGoJson, sortKeys } from "../compat/encoding/go-json.js";
import { isNotFound } from "../kubernetes/kubernetes-http.js";
import { getPath, type KubernetesObject, type KubernetesObjects, type KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import { KubernetesTablePrinter } from "../kubernetes/kubernetes-table.js";
import type { HelmLog } from "../helm-log.js";
import { isRecord } from "../record.js";
import { getRelease, getReleaseValues, type GetReleaseOptions } from "./release-get.js";
import { toReleaseObject, type HelmStoredRelease } from "./release-record.js";
import { ClusterSession } from "./release-session.js";
import { KubernetesReleaseStorage, type ReleaseStorage } from "./release-storage.js";
import { ansiTime, formatReleaseTime, isZeroReleaseTime } from "./release-time.js";
import { stringifyYaml } from "../yaml.js";

export type OutputFormat = "table" | "json" | "yaml";

export interface ReleaseStatusOptions extends GetReleaseOptions {
  /** For a table, the cluster is asked for the columns that kubectl shows. */
  readonly output?: OutputFormat;
  readonly colorMode?: ColorMode;
}

/** The objects of a release, grouped by names such as "v1/Service". The pods that they manage are under "v1/Pod(related)". */
export type HelmReleaseStatusResources = Readonly<Record<string, readonly unknown[]>>;

/** Reads a release, and the present state of its objects. */
export async function getReleaseStatus(
  options: ReleaseStatusOptions,
  storage: ReleaseStorage = new KubernetesReleaseStorage(),
): Promise<{ readonly release: HelmStoredRelease; readonly resources: HelmReleaseStatusResources }> {
  const session = new ClusterSession(options);
  await session.checkReachable();
  const { objects, log, namespace } = session;
  const release = await getRelease({ ...options, namespace }, storage);
  const resources = await objects.build(release.manifest ?? "", namespace);
  return { release, resources: await readObjects(objects, resources, (options.output ?? "table") === "table", log) };
}

async function readObjects(objects: KubernetesObjects, resources: readonly KubernetesResource[], asTable: boolean, log: HelmLog): Promise<HelmReleaseStatusResources> {
  const groups: Record<string, KubernetesObject[]> = {};
  const podQueries = new Set<string>();
  for (const resource of resources) {
    const { mapping: { version, kind }, namespace, name } = resource;
    let object: KubernetesObject;
    try {
      object = await (asTable ? objects.getTable(resource) : objects.get(resource));
    } catch (error) {
      objects.signal?.throwIfAborted();
      if (!isNotFound(error)) log.debug("reading a resource failed", ["path", getPath(resource)], ["error", errorMessage(error)]);
      continue;
    }
    (groups[`${version}/${kind}`] ??= []).push(object);
    log.debug("get relation pod of object", ["namespace", namespace], ["name", name], ["kind", kind]);
    const selector = getPodSelector(resource.object);
    if (selector === undefined || podQueries.has(selector)) continue;
    podQueries.add(selector);
    try {
      const found = object.kind === "Table"
        ? [await objects.getPodTable(namespace, selector)]
        : (await objects.findPods(namespace, { labelSelector: selector })).map((pod) => ({ apiVersion: "v1", kind: "Pod", ...pod }));
      if (found.length > 0) (groups["v1/Pod(related)"] ??= []).push(...found);
    } catch (error) {
      objects.signal?.throwIfAborted();
      log.warn("get the relation pod is failed", ["error", errorMessage(error)]);
    }
  }
  return groups;
}

const controllers: ReadonlySet<unknown> = new Set(["ReplicaSet", "Deployment", "StatefulSet", "DaemonSet", "Job"]);

/** Returns the labels that select the pods of an object. */
function getPodSelector({ kind, spec }: KubernetesObject): string | undefined {
  const selector = isRecord(spec) ? spec.selector : undefined;
  const labels = controllers.has(kind) ? isRecord(selector) ? selector.matchLabels : undefined : kind === "ReplicationController" ? selector : undefined;
  if (!isRecord(labels)) return undefined;
  return Object.entries(labels).map(([name, value]) => `${name}=${String(value)}`).sort().join(",");
}

export interface ReleaseReportOptions {
  readonly output?: OutputFormat | undefined;
  readonly colorMode?: ColorMode | undefined;
  readonly resources?: HelmReleaseStatusResources;
  readonly hideNotes?: boolean | undefined;
  /** Also shows the name and versions of the chart. */
  readonly showChart?: boolean;
  /** Also shows the values, hooks and manifest. Those of a dry run are always shown, except for the values. */
  readonly showDetails?: boolean | undefined;
}

/** Describes a release like the commands that show or change one. */
export function formatReleaseReport(release: HelmStoredRelease, options: ReleaseReportOptions = {}): string {
  const { output = "table", colorMode, resources = {}, hideNotes = false, showChart = false, showDetails = false } = options;
  if (output !== "table") {
    const record = toReleaseObject({ ...release, resources: sortKeys(resources) as HelmReleaseStatusResources });
    return output === "json" ? `${encodeGoJson(record)}\n` : stringifyYaml(record);
  }
  const { name, namespace, status, revision, chartName, chartVersion, appVersion, lastDeployed, description = "", hooks = [], manifest = "", notes, config } = release;
  const colors = getColors(colorMode);
  const lines = [
    `NAME: ${name}`,
    ...(isZeroReleaseTime(lastDeployed) ? [] : [`LAST DEPLOYED: ${formatReleaseTime(lastDeployed, ansiTime)}`]),
    `NAMESPACE: ${colors.namespace(namespace)}`,
    `STATUS: ${colors.status(status)}`,
    `REVISION: ${revision}`,
    ...(showChart ? [`CHART: ${chartName ?? ""}`, `VERSION: ${chartVersion ?? ""}`, `APP_VERSION: ${appVersion ?? ""}`] : []),
    `DESCRIPTION: ${description}`,
  ];
  let text = lines.map((line) => `${line}\n`).join("") + formatResources(resources) + formatTestRuns(release);
  if (showDetails) {
    text += `USER-SUPPLIED VALUES:\n${stringifyYaml(config ?? null)}\n`;
    text += `COMPUTED VALUES:\n${stringifyYaml(getReleaseValues(release, true) ?? null)}\n`;
  }
  if (showDetails || description.toLowerCase() === "dry run complete") {
    text += `HOOKS:\n${hooks.map((hook) => `---\n# Source: ${hook.path}\n${hook.manifest}\n`).join("")}MANIFEST:\n${manifest}\n`;
  }
  return hideNotes || !notes ? text : `${text}NOTES:\n${notes.trim()}\n`;
}

/** Describes a release like "helm status". */
export function formatReleaseStatus(
  release: HelmStoredRelease,
  resources: HelmReleaseStatusResources = {},
  output: OutputFormat = "table",
  colorMode?: ColorMode,
): string {
  const { chart: _chart, ...status } = release;
  return formatReleaseReport(status, { output, colorMode, resources });
}

function formatResources(resources: HelmReleaseStatusResources): string {
  const groups = Object.entries(resources);
  if (groups.length === 0) return "";
  const printer = new KubernetesTablePrinter();
  const text = groups.map(([name, objects]) => `==> ${name}\n${objects.filter(isRecord).map((object) => printer.print(object)).join("")}\n`).join("");
  return `RESOURCES:\n${text}\n`;
}

function formatTestRuns({ hooks = [] }: HelmStoredRelease): string {
  const tests = hooks.filter(({ events }) => Array.isArray(events) && events.includes("test"));
  if (tests.length === 0) return "TEST SUITE: None\n";
  return tests.map(({ name, last_run: run }) => {
    const { started_at: started, completed_at: completed, phase } = (isRecord(run) ? run : {}) as Readonly<Record<string, string | undefined>>;
    if (isZeroReleaseTime(started)) return "";
    return [
      `TEST SUITE:     ${String(name ?? "")}`,
      `Last Started:   ${formatReleaseTime(started, ansiTime)}`,
      `Last Completed: ${formatReleaseTime(completed, ansiTime)}`,
      `Phase:          ${phase ?? ""}`,
    ].map((line) => `${line}\n`).join("");
  }).join("");
}
