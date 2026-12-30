import type { HelmLog } from "../helm-log.js";
import { getCollectionPath, getGroupVersion, getMetadata, type KubernetesObject, type KubernetesObjects, type KubernetesResource } from "./kubernetes-resources.js";
import { getConditions, readCount, readField, readText } from "./kubernetes-status.js";
import { formatLabelSelector } from "./kubernetes-wait.js";
import { isRecord } from "../record.js";

/* The rules of the "legacy" way to wait, which differ from those that the watcher uses. */

interface ReadyOptions {
  readonly includesJobs: boolean;
  readonly log: HelmLog;
}

/** Asks the cluster whether an object is ready. Kinds without a rule always are. */
export async function isReady(objects: KubernetesObjects, resource: KubernetesResource, { includesJobs, log }: ReadyOptions): Promise<boolean> {
  const { mapping, namespace, name } = resource;
  const rejects = (message: string): false => {
    log.debug(message, ["namespace", namespace], ["name", name]);
    return false;
  };
  switch (`${getGroupVersion(mapping)}/${mapping.kind}`) {
    case "v1/Pod": return isPodReady(await objects.get(resource)) || rejects("Pod is not ready");
    case "batch/v1/Job": return !includesJobs || isJobReady(await objects.get(resource)) || rejects("Job is not completed");
    case "apps/v1/Deployment": return await isDeploymentReady(objects, await objects.get(resource)) || rejects("Deployment does not have enough pods ready");
    case "v1/PersistentVolumeClaim": return readText(await objects.get(resource), "status", "phase") === "Bound" || rejects("PersistentVolumeClaim is not bound");
    case "v1/Service": return isServiceReady(await objects.get(resource)) || rejects("Service does not have an IP address");
    case "apps/v1/DaemonSet": return isDaemonSetReady(await objects.get(resource)) || rejects("DaemonSet does not have enough Pods ready");
    case "apps/v1/StatefulSet": return isStatefulSetReady(await objects.get(resource)) || rejects("StatefulSet does not have enough Pods ready");
    case "apiextensions.k8s.io/v1/CustomResourceDefinition":
    case "apiextensions.k8s.io/v1beta1/CustomResourceDefinition":
      await objects.refresh(resource);
      return isCustomKindReady(resource.object);
    case "v1/ReplicationController":
      return isObserved(await objects.get(resource)) && await arePodsReady(objects, namespace, formatLabelSelector({ matchLabels: readField(resource.object, "spec", "selector") }));
    case "apps/v1/ReplicaSet": {
      const selector = readField(resource.object, "spec", "selector");
      return isObserved(await objects.get(resource)) && await arePodsReady(objects, namespace, formatLabelSelector(isRecord(selector) ? selector : {}));
    }
    default: return true;
  }
}

const isObserved = (object: KubernetesObject): boolean => readCount(object, 0, "status", "observedGeneration") === (getMetadata(object).generation ?? 0);

const isPodReady = (pod: KubernetesObject): boolean => getConditions(pod).some(({ type, status }) => type === "Ready" && status === "True");

async function arePodsReady(objects: KubernetesObjects, namespace: string, selector: string): Promise<boolean> {
  let pods: readonly KubernetesObject[];
  try {
    pods = await objects.findPods(namespace, { labelSelector: selector });
  } catch (error) {
    throw new Error(`failed to list pods: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return pods.every(isPodReady);
}

function isJobReady(job: KubernetesObject): boolean {
  const { namespace, name } = getMetadata(job);
  if (readCount(job, 0, "status", "failed") > readCount(job, 6, "spec", "backoffLimit")) throw new Error(`job is failed: ${String(namespace)}/${String(name)}`);
  const completions = readField(job, "spec", "completions");
  return typeof completions !== "number" || readCount(job, 0, "status", "succeeded") >= completions;
}

function isServiceReady(service: KubernetesObject): boolean {
  const type = readText(service, "spec", "type");
  if (type === "ExternalName") return true;
  if (readText(service, "spec", "clusterIP") === "") return false;
  if (type !== "LoadBalancer") return true;
  const addresses = readField(service, "spec", "externalIPs");
  return Array.isArray(addresses) && addresses.length > 0 || Array.isArray(readField(service, "status", "loadBalancer", "ingress"));
}

async function isDeploymentReady(objects: KubernetesObjects, deployment: KubernetesObject): Promise<boolean> {
  if (readField(deployment, "spec", "paused") === true) return true;
  const replicaSet = await findNewReplicaSet(objects, deployment);
  if (replicaSet === undefined || !isObserved(replicaSet) || !isObserved(deployment)) return false;
  const wanted = readCount(deployment, 1, "spec", "replicas");
  return readCount(replicaSet, 0, "status", "readyReplicas") >= wanted - getMaxUnavailable(deployment, wanted);
}

/** Finds the replica set that a deployment made for its present pod template. */
async function findNewReplicaSet(objects: KubernetesObjects, deployment: KubernetesObject): Promise<KubernetesObject | undefined> {
  const { namespace, uid } = getMetadata(deployment);
  const selector = readField(deployment, "spec", "selector");
  const path = getCollectionPath({ group: "apps", version: "v1", kind: "ReplicaSet", resource: "replicasets", isNamespaced: true }, String(namespace));
  const query = { labelSelector: formatLabelSelector(isRecord(selector) ? selector : {}) };
  const { body } = await objects.client.request({ path, query, ...(objects.signal === undefined ? {} : { signal: objects.signal }) });
  const items = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord) : [];
  const { isDeepStrictEqual } = await import("node:util");
  const wanted = withoutHash(readField(deployment, "spec", "template"));
  const ageOf = (object: KubernetesObject): string => `${String(getMetadata(object).creationTimestamp)} ${String(getMetadata(object).name)}`;
  return items.filter((item) => {
    const owners = getMetadata(item).ownerReferences;
    const owner = (Array.isArray(owners) ? owners : []).find((entry) => isRecord(entry) && entry.controller === true) as KubernetesObject | undefined;
    return owner !== undefined && owner.uid === uid;
  }).sort((left, right) => ageOf(left) < ageOf(right) ? -1 : 1).find((item) => isDeepStrictEqual(withoutHash(readField(item, "spec", "template")), wanted));
}

/** Removes the label that tells replica sets apart, and everything that is empty. */
function withoutHash(template: unknown): unknown {
  const { "pod-template-hash": _hash, ...labels } = (readField(isRecord(template) ? template : {}, "metadata", "labels") ?? {}) as KubernetesObject;
  const { metadata, ...others } = isRecord(template) ? template : {};
  return dropEmpty({ ...others, metadata: { ...(isRecord(metadata) ? metadata : {}), labels } });
}

function dropEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropEmpty);
  if (!isRecord(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => [key, dropEmpty(item)] as const);
  return Object.fromEntries(entries.filter(([, item]) => item !== null && item !== undefined && !(typeof item === "object" && Object.keys(item).length === 0)));
}

function getMaxUnavailable(deployment: KubernetesObject, wanted: number): number {
  if (readText(deployment, "spec", "strategy", "type") !== "RollingUpdate" || wanted === 0) return 0;
  const surge = scale(readField(deployment, "spec", "strategy", "rollingUpdate", "maxSurge"), wanted, Math.ceil, legacyShare);
  const unavailable = scale(readField(deployment, "spec", "strategy", "rollingUpdate", "maxUnavailable"), wanted, Math.floor, legacyShare);
  if (surge === undefined || unavailable === undefined) return 0;
  return Math.min(surge === 0 && unavailable === 0 ? 1 : unavailable, wanted);
}

const share = /^([+-]?\d+)%$/u;
/** For deployments, Kubernetes also takes texts without a percent sign for a share. */
const legacyShare = /^%*([+-]?\d+)%*$/u;

/** Reads a number of pods, which may be a share such as "25%". */
function scale(value: unknown, total: number, round: (value: number) => number, pattern = share): number | undefined {
  if (value === undefined) return 0;
  if (typeof value === "number") return value;
  const percent = typeof value === "string" ? pattern.exec(value)?.[1] : undefined;
  return percent === undefined ? undefined : round(Number(percent) * total / 100);
}

function isDaemonSetReady(daemonSet: KubernetesObject): boolean {
  if (!isObserved(daemonSet)) return false;
  if (readText(daemonSet, "spec", "updateStrategy", "type") !== "RollingUpdate") return true;
  const wanted = readCount(daemonSet, 0, "status", "desiredNumberScheduled");
  if (readCount(daemonSet, 0, "status", "updatedNumberScheduled") !== wanted) return false;
  const maxUnavailable = scale(readField(daemonSet, "spec", "updateStrategy", "rollingUpdate", "maxUnavailable"), wanted, Math.ceil) ?? wanted;
  return readCount(daemonSet, 0, "status", "numberReady") >= wanted - maxUnavailable;
}

function isStatefulSetReady(statefulSet: KubernetesObject): boolean {
  if (!isObserved(statefulSet)) return false;
  if (readText(statefulSet, "spec", "updateStrategy", "type") !== "RollingUpdate") return true;
  const partition = readCount(statefulSet, 0, "spec", "updateStrategy", "rollingUpdate", "partition");
  const replicas = readCount(statefulSet, 1, "spec", "replicas");
  if (readCount(statefulSet, 0, "status", "updatedReplicas") < replicas - partition) return false;
  if (readCount(statefulSet, 0, "status", "readyReplicas") !== replicas) return false;
  return partition !== 0 || readText(statefulSet, "status", "currentRevision") === readText(statefulSet, "status", "updateRevision");
}

/** A definition with a name that is already taken never becomes ready, so waiting for it makes no sense. */
function isCustomKindReady(definition: KubernetesObject): boolean {
  return getConditions(definition).some(({ type, status }) => type === "Established" && status === "True" || type === "NamesAccepted" && status === "False");
}
