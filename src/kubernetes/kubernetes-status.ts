import { getMetadata, type KubernetesObject } from "./kubernetes-resources.js";
import { isRecord } from "../record.js";

/*
 * Tells whether an object of the cluster has reached its goal, by the rules of kstatus, the library that Helm uses.
 */

export interface ObjectStatus {
  readonly status: "InProgress" | "Failed" | "Current" | "Terminating" | "NotFound" | "Unknown";
  readonly message: string;
}

export type StatusRule = (object: KubernetesObject) => ObjectStatus;

const current = (message: string): ObjectStatus => ({ status: "Current", message });
const inProgress = (message: string): ObjectStatus => ({ status: "InProgress", message });
const failed = (message: string): ObjectStatus => ({ status: "Failed", message });

/** Pods that can't be placed get this long before they count as failed. */
export const schedulingTime = 15_000;

/** Finds the status of any object. Kinds without rules of their own count as ready unless their conditions say otherwise. */
export function computeStatus(object: KubernetesObject): ObjectStatus {
  const { deletionTimestamp, generation } = getMetadata(object);
  if (deletionTimestamp !== undefined && deletionTimestamp !== null && deletionTimestamp !== "") return { status: "Terminating", message: "Resource scheduled for deletion" };
  const observed = readField(object, "status", "observedGeneration");
  if (typeof generation === "number" && typeof observed === "number" && observed !== generation) {
    return inProgress(`${String(object.kind)} generation is ${generation}, but latest observed generation is ${observed}`);
  }
  const conditions = getConditions(object);
  for (const { type, status, message = "" } of conditions) {
    if (type === "Reconciling" && status === "True") return inProgress(message);
    if (type === "Stalled" && status === "True") return failed(message);
  }
  const { apiVersion, kind } = object;
  const group = String(apiVersion).includes("/") ? `${String(apiVersion).split("/")[0]}/` : "";
  const rule = Object.hasOwn(rules, `${group}${String(kind)}`) ? rules[`${group}${String(kind)}`] : undefined;
  if (rule !== undefined) return rule(object);
  for (const { type, status, message = "" } of conditions) {
    if (type !== "Ready") continue;
    if (status === "True") return current("Resource is Ready");
    if (status === "False" || status === "Unknown") return inProgress(message);
  }
  return current("Resource is current");
}

/** For hooks and `--wait-for-jobs`, a job has to finish, not only to start. */
export function computeJobResult(object: KubernetesObject): ObjectStatus {
  const { succeeded, failures, completions } = countJob(object);
  for (const { type, status } of getConditions(object)) {
    if (type === "Complete" && status === "True") return current(`Job Completed. succeeded: ${succeeded}/${completions}`);
    if (type === "Failed" && status === "True") return failed(`Job Failed. failed: ${failures}/${completions}`);
  }
  return inProgress("Job in progress");
}

/** For hooks, a pod has to finish. */
export function computePodResult(object: KubernetesObject): ObjectStatus {
  const name = String(getMetadata(object).name);
  switch (readText(object, "status", "phase")) {
    case "Succeeded": return current(`pod ${name} succeeded`);
    case "Failed": return failed(`pod ${name} failed`);
    default: return inProgress("Pod in progress");
  }
}

const rules: Readonly<Record<string, StatusRule>> = {
  Service: (object) => readText(object, "spec", "type") === "LoadBalancer" && readText(object, "spec", "clusterIP") === ""
    ? inProgress("ClusterIP not set. Service type: LoadBalancer")
    : current("Service is ready"),
  Pod: computePodStatus,
  Secret: () => current("Resource is always ready"),
  ConfigMap: () => current("Resource is always ready"),
  "batch/CronJob": () => current("Resource is always ready"),
  "policy/PodDisruptionBudget": () => current("AllowedDisruptions has been computed."),
  PersistentVolumeClaim: (object) => {
    const value = readField(object, "status", "phase");
    const phase = typeof value === "string" ? value : "unknown";
    return phase === "Bound" ? current("PVC is Bound") : inProgress(`PVC is not Bound. phase: ${phase}`);
  },
  "apps/StatefulSet": computeStatefulSetStatus,
  "apps/DaemonSet": computeDaemonSetStatus,
  "extensions/DaemonSet": computeDaemonSetStatus,
  "apps/Deployment": computeDeploymentStatus,
  "extensions/Deployment": computeDeploymentStatus,
  "apps/ReplicaSet": computeReplicaSetStatus,
  "extensions/ReplicaSet": computeReplicaSetStatus,
  "batch/Job": computeJobStatus,
  "apiextensions.k8s.io/CustomResourceDefinition": computeCustomKindStatus,
};

function computeStatefulSetStatus(object: KubernetesObject): ObjectStatus {
  if (readText(object, "spec", "updateStrategy", "type") === "OnDelete") return current("StatefulSet is using the ondelete update strategy");
  const wanted = readCount(object, 1, "spec", "replicas");
  const ready = readCount(object, 0, "status", "readyReplicas");
  const currentCount = readCount(object, 0, "status", "currentReplicas");
  const updated = readCount(object, 0, "status", "updatedReplicas");
  const present = readCount(object, 0, "status", "replicas");
  const partition = readCount(object, -1, "spec", "updateStrategy", "rollingUpdate", "partition");
  if (wanted > present) return inProgress(`Replicas: ${present}/${wanted}`);
  if (wanted > ready) return inProgress(`Ready: ${ready}/${wanted}`);
  if (present > wanted) return inProgress(`Pending termination: ${present - wanted}`);
  if (partition !== -1) {
    if (updated < wanted - partition) return inProgress(`updated: ${updated}/${wanted - partition}`);
    return current(`Partition rollout complete. updated: ${updated}`);
  }
  if (wanted > currentCount) return inProgress(`current: ${currentCount}/${wanted}`);
  if (readText(object, "status", "currentRevision") !== readText(object, "status", "updateRevision")) {
    return inProgress("Waiting for updated revision to match current");
  }
  return current(`All replicas scheduled as expected. Replicas: ${present}`);
}

function computeDeploymentStatus(object: KubernetesObject): ObjectStatus {
  const noDeadline = 2 ** 31 - 1;
  let isProgressing = readCount(object, noDeadline, "spec", "progressDeadlineSeconds") === noDeadline;
  let isAvailable = false;
  for (const { type, status, reason } of getConditions(object)) {
    if (type === "Progressing") {
      if (reason === "ProgressDeadlineExceeded") return failed("Progress deadline exceeded");
      if (status === "True" && reason === "NewReplicaSetAvailable") isProgressing = true;
    } else if (type === "Available" && status === "True") isAvailable = true;
  }
  const wanted = readCount(object, 1, "spec", "replicas");
  const present = readCount(object, 0, "status", "replicas");
  const updated = readCount(object, 0, "status", "updatedReplicas");
  const ready = readCount(object, 0, "status", "readyReplicas");
  const available = readCount(object, 0, "status", "availableReplicas");
  if (wanted > present) return inProgress(`Replicas: ${present}/${wanted}`);
  if (wanted > updated) return inProgress(`Updated: ${updated}/${wanted}`);
  if (present > wanted) return inProgress(`Pending termination: ${present - wanted}`);
  if (updated > available) return inProgress(`Available: ${available}/${updated}`);
  if (wanted > ready) return inProgress(`Ready: ${ready}/${wanted}`);
  if (!isProgressing) return inProgress("ReplicaSet not Available");
  if (!isAvailable) return inProgress("Deployment not Available");
  return current(`Deployment is available. Replicas: ${present}`);
}

function computeReplicaSetStatus(object: KubernetesObject): ObjectStatus {
  if (getConditions(object).some(({ type, status }) => type === "ReplicaFailure" && status === "True")) return inProgress("Replica Failure condition. Check Pods");
  const wanted = readCount(object, 1, "spec", "replicas");
  const present = readCount(object, 0, "status", "replicas");
  const ready = readCount(object, 0, "status", "readyReplicas");
  const available = readCount(object, 0, "status", "availableReplicas");
  const labelled = readCount(object, 0, "status", "fullyLabeledReplicas");
  if (wanted > labelled) return inProgress(`Labelled: ${labelled}/${wanted}`);
  if (wanted > available) return inProgress(`Available: ${available}/${wanted}`);
  if (wanted > ready) return inProgress(`Ready: ${ready}/${wanted}`);
  if (present > wanted) return inProgress(`Pending termination: ${present - wanted}`);
  return current(`ReplicaSet is available. Replicas: ${present}`);
}

function computeDaemonSetStatus(object: KubernetesObject): ObjectStatus {
  if (typeof getMetadata(object).generation !== "number") return inProgress(`${String(object.kind)} metadata.generation not found`);
  if (typeof readField(object, "status", "observedGeneration") !== "number") return inProgress(`${String(object.kind)} status.observedGeneration not found`);
  const wanted = readCount(object, -1, "status", "desiredNumberScheduled");
  const scheduled = readCount(object, 0, "status", "currentNumberScheduled");
  const updated = readCount(object, 0, "status", "updatedNumberScheduled");
  const available = readCount(object, 0, "status", "numberAvailable");
  const ready = readCount(object, 0, "status", "numberReady");
  if (wanted === -1) return inProgress("Missing .status.desiredNumberScheduled");
  if (wanted > scheduled) return inProgress(`Current: ${scheduled}/${wanted}`);
  if (wanted > updated) return inProgress(`Updated: ${updated}/${wanted}`);
  if (wanted > available) return inProgress(`Available: ${available}/${wanted}`);
  if (wanted > ready) return inProgress(`Ready: ${ready}/${wanted}`);
  return current(`All replicas scheduled as expected. Replicas: ${wanted}`);
}

function computePodStatus(object: KubernetesObject): ObjectStatus {
  const conditions = getConditions(object);
  const phase = readText(object, "status", "phase");
  switch (phase) {
    case "Succeeded": return current("Pod has completed successfully");
    case "Failed": return current("Pod has completed, but not successfully");
    case "Running": {
      if (conditions.some(({ type, status }) => type === "Ready" && status === "True")) return current("Pod is Ready");
      const looping = listCrashingContainers(object);
      return looping.length > 0 ? failed(`Containers in CrashLoop state: ${looping.join(",")}`) : inProgress("Pod is running but is not Ready");
    }
    case "Pending": {
      if (!isUnschedulable(object)) return inProgress("Pod is in the Pending phase");
      const created = Date.parse(String(getMetadata(object).creationTimestamp));
      return Date.now() - schedulingTime < created ? inProgress("Pod has not been scheduled") : failed("Pod could not be scheduled");
    }
    case "": return inProgress("Pod phase not available");
    default: throw new Error(`unknown phase ${phase}`);
  }
}

/** Whether the cluster has found no place for a pod. */
export function isUnschedulable(pod: KubernetesObject): boolean {
  const condition = getConditions(pod).find(({ type, status }) => type === "PodScheduled" && status === "False");
  return pod.kind === "Pod" && condition?.reason === "Unschedulable";
}

function listCrashingContainers(pod: KubernetesObject): string[] {
  const containers = readField(pod, "status", "containerStatuses");
  if (!Array.isArray(containers)) return [];
  return containers.filter((container) => isRecord(container) && readField(container, "state", "waiting", "reason") === "CrashLoopBackOff").map(({ name }) => String(name));
}

function computeJobStatus(object: KubernetesObject): ObjectStatus {
  const { succeeded, failures, active } = countJob(object);
  const result = computeJobResult(object);
  if (result.status !== "InProgress") return result;
  if (readText(object, "status", "startTime") === "") return inProgress("Job not started");
  return current(`Job in progress. success:${succeeded}, active: ${active}, failed: ${failures}`);
}

function countJob(object: KubernetesObject): { readonly succeeded: number; readonly failures: number; readonly active: number; readonly completions: number } {
  return {
    succeeded: readCount(object, 0, "status", "succeeded"),
    failures: readCount(object, 0, "status", "failed"),
    active: readCount(object, 0, "status", "active"),
    completions: readCount(object, readCount(object, 1, "spec", "parallelism"), "spec", "completions"),
  };
}

function computeCustomKindStatus(object: KubernetesObject): ObjectStatus {
  for (const { type, status, reason, message = "" } of getConditions(object)) {
    if (type === "NamesAccepted" && status === "False") return failed(message);
    if (type !== "Established") continue;
    if (status === "False" && reason !== "Installing") return failed(message);
    if (status === "True") return current("CRD is established");
  }
  return inProgress("Install in progress");
}

// Fields

interface Condition {
  readonly type?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly message?: string;
}

export function getConditions(object: KubernetesObject): readonly Condition[] {
  const conditions = readField(object, "status", "conditions") ?? [];
  if (!Array.isArray(conditions) || !conditions.every(isRecord)) throw new Error("status.conditions has an unexpected type");
  return conditions;
}

export function readField(object: KubernetesObject, ...path: readonly string[]): unknown {
  let value: unknown = object;
  for (const name of path) {
    if (!isRecord(value) || !Object.hasOwn(value, name)) return undefined;
    value = value[name];
  }
  return value;
}

export function readText(object: KubernetesObject, ...path: readonly string[]): string {
  const value = readField(object, ...path);
  return typeof value === "string" ? value : "";
}

export function readCount(object: KubernetesObject, fallback: number, ...path: readonly string[]): number {
  const value = readField(object, ...path);
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}
