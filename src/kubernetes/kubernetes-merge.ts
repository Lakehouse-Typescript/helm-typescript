import { createStrategicPatch, findKubernetesType, isSameValue, toText } from "./kubernetes-strategic-merge.js";
import { isRecord, setField } from "../record.js";

type KubernetesObject = Record<string, unknown>;

/** A change to an object in the cluster, in the format that suits its type. */
export interface KubernetesPatch {
  readonly contentType: "application/strategic-merge-patch+json" | "application/merge-patch+json";
  readonly document: KubernetesObject;
}

/**
 * Finds the change that turns an object in the cluster into the one of a new manifest. Fields that only the
 * cluster has stay, unless the previous manifest had them. For custom resources Helm only compares the two
 * manifests, except when it takes over an object that no release owns yet.
 */
export function createKubernetesPatch(
  previous: KubernetesObject,
  target: KubernetesObject,
  live: KubernetesObject,
  { usesLiveCustomResource = false }: { readonly usesLiveCustomResource?: boolean } = {},
): KubernetesPatch {
  const type = findKubernetesType(String(target.apiVersion ?? ""), String(target.kind ?? ""));
  if (type !== undefined) return { contentType: "application/strategic-merge-patch+json", document: createStrategicPatch(previous, target, live, type) };
  const document = usesLiveCustomResource ? createThreeWayMergePatch(previous, target, live) : findDifference(previous, target);
  return { contentType: "application/merge-patch+json", document };
}

function createThreeWayMergePatch(previous: KubernetesObject, target: KubernetesObject, live: KubernetesObject): KubernetesObject {
  const changes = keepChanges(findDifference(live, target));
  const deletions = keepDeletions(findDifference(previous, target));
  const patch = combine(deletions, changes);
  const metadata = isRecord(patch.metadata) ? patch.metadata : {};
  if (Object.hasOwn(patch, "apiVersion") || Object.hasOwn(patch, "kind") || Object.hasOwn(metadata, "name")) {
    throw new Error(`precondition failed for: ${toText(patch)}`);
  }
  return patch;
}

/** Creates a JSON merge patch (RFC 7386), in which null stands for a field to delete. */
function findDifference(original: KubernetesObject, modified: KubernetesObject): KubernetesObject {
  const patch: KubernetesObject = {};
  for (const [key, value] of Object.entries(modified)) {
    const before = Object.hasOwn(original, key) ? original[key] : undefined;
    if (isRecord(before) && isRecord(value)) {
      const difference = findDifference(before, value);
      if (Object.keys(difference).length > 0) setField(patch, key, difference);
    } else if (!isSameValue(before, value)) setField(patch, key, value);
  }
  for (const key of Object.keys(original)) if (!Object.hasOwn(modified, key)) setField(patch, key, null);
  return patch;
}

function keepChanges(patch: KubernetesObject): KubernetesObject {
  const result: KubernetesObject = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) continue;
    const kept = isRecord(value) ? keepChanges(value) : value;
    // An object that was empty from the start is a value.
    if (!isRecord(value) || Object.keys(value).length === 0 || Object.keys(kept as object).length > 0) setField(result, key, kept);
  }
  return result;
}

function keepDeletions(patch: KubernetesObject): KubernetesObject {
  const result: KubernetesObject = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) setField(result, key, null);
    else if (isRecord(value)) {
      const kept = keepDeletions(value);
      if (Object.keys(kept).length > 0) setField(result, key, kept);
    }
  }
  return result;
}

function combine(deletions: KubernetesObject, changes: KubernetesObject): KubernetesObject {
  const result = { ...deletions };
  for (const [key, value] of Object.entries(changes)) {
    const deleted = Object.hasOwn(deletions, key) ? deletions[key] : undefined;
    setField(result, key, isRecord(deleted) && isRecord(value) ? combine(deleted, value) : removeNullFields(value));
  }
  return result;
}

/** Null can't be the value of a field in a merge patch, not even in the objects of a list. */
function removeNullFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(removeNullFields);
  if (!isRecord(value)) return value;
  const result: KubernetesObject = {};
  for (const [key, child] of Object.entries(value)) if (child !== null) setField(result, key, removeNullFields(child));
  return result;
}
