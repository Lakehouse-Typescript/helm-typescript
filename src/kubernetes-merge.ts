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
        value: reconcileValue(old[key], value, result[key], key, mergeLists, kind),
        writable: true, enumerable: true, configurable: true,
      });
    }
    return result;
  }
  if (Array.isArray(target) && mergeLists && Array.isArray(live)) {
    const old = Array.isArray(previous) ? previous : [];
    if (field === "finalizers") {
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
          ...target.map((item) => reconcileValue(oldByKey.get(itemKey(item)), item, liveByKey.get(itemKey(item)), "", mergeLists, kind)),
          ...live.filter((item) => !targetKeys.has(itemKey(item)) && !oldByKey.has(itemKey(item))),
        ];
      }
    }
  }
  return structuredClone(target);
}

function listMergeKey(field: string, kind: string): string | undefined {
  if (["containers", "initContainers", "ephemeralContainers", "env", "volumes", "imagePullSecrets"].includes(field)) return "name";
  if (field === "volumeMounts") return "mountPath";
  if (field === "volumeDevices") return "devicePath";
  if (field === "ports") return kind === "Service" ? "port" : "containerPort";
  if (field === "ownerReferences") return "uid";
  if (field === "hostAliases") return "ip";
  if (field === "topologySpreadConstraints") return "topologyKey";
  return undefined;
}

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
