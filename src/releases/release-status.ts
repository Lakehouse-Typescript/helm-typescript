import type { ColorMode } from "../cli/environment.js";
import { errorMessage } from "../compat/go-errors.js";
import { isNotFound } from "../kubernetes/kubernetes-http.js";
import { getPath, type KubernetesObject, type KubernetesObjects, type KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import type { HelmLog } from "../helm-log.js";
import { isRecord } from "../record.js";
import { getRelease, type GetReleaseOptions } from "./release-get.js";
import type { HelmStoredRelease } from "./release-record.js";
import { ClusterSession } from "./release-session.js";
import { KubernetesReleaseStorage, type ReleaseStorage } from "./release-storage.js";
import {
  type OutputFormat,
  type HelmReleaseStatusResources,
  formatReleaseReport,
} from "./release-report.js";
export {
  type OutputFormat,
  type HelmReleaseStatusResources,
  type ReleaseReportOptions,
  formatReleaseReport,
} from "./release-report.js";

export interface ReleaseStatusOptions extends GetReleaseOptions {
  /** For a table, the cluster is asked for the columns that kubectl shows. */
  readonly output?: OutputFormat;
  readonly colorMode?: ColorMode;
}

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
