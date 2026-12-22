import { isRecord } from "./record.js";
import { isDeepStrictEqual } from "node:util";

const builtInGroups = new Set([
  "", "admissionregistration.k8s.io", "apiextensions.k8s.io", "apiregistration.k8s.io",
  "apps", "authentication.k8s.io", "authorization.k8s.io", "autoscaling", "batch", "certificates.k8s.io",
  "coordination.k8s.io", "discovery.k8s.io", "events.k8s.io", "flowcontrol.apiserver.k8s.io", "networking.k8s.io",
  "node.k8s.io", "policy", "rbac.authorization.k8s.io", "scheduling.k8s.io", "storage.k8s.io",
]);

export function createResourceMergePatch(
  previous: Record<string, unknown>,
  target: Record<string, unknown>,
  live: Record<string, unknown>,
): Record<string, unknown> {
  const apiVersion = String(target.apiVersion ?? "v1");
  const group = apiVersion.includes("/") ? apiVersion.split("/")[0] ?? "" : "";
  const mergeLists = builtInGroups.has(group) && target.kind !== "CustomResourceDefinition";
  const desired = reconcileValue(previous, target, live, "", mergeLists, String(target.kind ?? ""));
  const patch = mergeDifference(live, desired);
  return isRecord(patch) ? patch : {};
}

function reconcileValue(
  previous: unknown,
  target: unknown,
  live: unknown,
  field: string,
  mergeLists: boolean,
  kind: string,
): unknown {
  if (isRecord(target)) {
    const old = isRecord(previous) ? previous : {};
    const result = isRecord(live) ? structuredClone(live) : {};
    for (const key of Object.keys(old)) if (!Object.hasOwn(target, key)) delete result[key];
    for (const [key, value] of Object.entries(target)) {
      Object.defineProperty(result, key, {
        value: reconcileValue(old[key], value, result[key], field === "" ? key : `${field}.${key}`, mergeLists, kind),
        writable: true, enumerable: true, configurable: true,
      });
    }
    return result;
  }
  if (Array.isArray(target) && mergeLists && Array.isArray(live)) {
    const old = Array.isArray(previous) ? previous : [];
    if (/(?:^|\.)metadata\.finalizers$/u.test(field) || (kind === "Node" && field === "spec.podCIDRs")) {
      return [...target, ...live.filter((item) => !target.includes(item) && !old.includes(item))];
    }
    const key = listMergeKey(field, kind);
    if (key !== undefined && [...old, ...target, ...live].every((item) => isRecord(item) && (typeof item[key] === "string" || typeof item[key] === "number"))) {
      const itemKey = (item: unknown): unknown => isRecord(item) ? item[key] : undefined;
      const oldByKey = new Map(old.map((item) => [itemKey(item), item]));
      const liveByKey = new Map(live.map((item) => [itemKey(item), item]));
      const targetKeys = new Set(target.map(itemKey));
      if (oldByKey.size === old.length && liveByKey.size === live.length && targetKeys.size === target.length) {
        return [
          ...target.map((item) => reconcileValue(oldByKey.get(itemKey(item)), item, liveByKey.get(itemKey(item)), field, mergeLists, kind)),
          ...live.filter((item) => !targetKeys.has(itemKey(item)) && !oldByKey.has(itemKey(item))),
        ];
      }
    }
  }
  return structuredClone(target);
}

function listMergeKey(path: string, kind: string): string | undefined {
  const field = path.slice(path.lastIndexOf(".") + 1);
  if ([
    "containers", "initContainers", "ephemeralContainers", "env", "volumes", "imagePullSecrets",
    "webhooks", "matchConditions", "variables", "schedulingGates", "resourceClaims", "evictionResponders",
    "resourceClaimStatuses", "allocatedResourcesStatus",
  ].includes(field)) return "name";
  if (field === "secrets" && kind === "ServiceAccount") return "name";
  if ((field === "drivers" || field === "storageHealth") && kind === "CSINode") return "name";
  if ((field === "mapping" || field === "overhead") && kind === "Pod") return "name";
  if ((path === "status.conditions" && conditionKinds.has(kind)) || (field === "addresses" && kind === "Node")) return "type";
  if (field === "healthConditions") return "status";
  if (field === "nodeAllocatableResourceClaimStatuses") return "resourceClaimName";
  if (field === "reservedFor") return "uid";
  if (field === "volumeMounts") return "mountPath";
  if (field === "volumeDevices") return "devicePath";
  if (field === "ports") return kind === "Service" ? "port" : "containerPort";
  if (field === "ownerReferences") return "uid";
  if (field === "hostAliases" || field === "hostIPs" || field === "podIPs") return "ip";
  if (field === "topologySpreadConstraints") return "topologyKey";
  return undefined;
}

const conditionKinds = new Set([
  "ComponentStatus", "DaemonSet", "Deployment", "DeviceTaintRule", "FlowSchema", "Job", "Namespace", "Node",
  "PersistentVolumeClaim", "Pod", "PodCertificateRequest", "PodDisruptionBudget", "PriorityLevelConfiguration",
  "ReplicaSet", "ReplicationController", "Service", "ServiceCIDR", "StatefulSet", "StorageVersionMigration",
]);

function mergeDifference(live: unknown, desired: unknown): unknown {
  if (isDeepStrictEqual(live, desired)) return undefined;
  if (!isRecord(live) || !isRecord(desired)) return desired;
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(live)) if (!Object.hasOwn(desired, key)) Object.defineProperty(patch, key, { value: null, enumerable: true, configurable: true });
  for (const [key, value] of Object.entries(desired)) {
    const difference = mergeDifference(live[key], value);
    if (difference !== undefined) Object.defineProperty(patch, key, { value: difference, enumerable: true, configurable: true });
  }
  return patch;
}
