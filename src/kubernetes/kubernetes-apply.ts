import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import type { HelmLog, HelmLogAttribute } from "../helm-log.js";
import { findApiError, isConflict, isNotFound } from "./kubernetes-http.js";
import {
  fieldManager, formatKind, getMetadata, getTextFields, indexResources, retry,
  type KubernetesObject, type KubernetesObjects, type KubernetesResource, type WriteResult,
} from "./kubernetes-resources.js";
import { isRecord } from "../record.js";

/** Changes groups of objects in a cluster like the Kubernetes client of Helm. */

export interface CreateSettings {
  /** Lets the server work out the changes. Otherwise objects are created, and changed with patches that are made here. */
  readonly isServerSide: boolean;
  /** Takes over fields that belong to other programs. Only for changes on the server's side. */
  readonly forcesConflicts?: boolean;
}

export interface UpdateSettings extends CreateSettings {
  /** Replaces objects as a whole. */
  readonly replacesObjects?: boolean;
  /** Turns fields that Helm set with patches of its own into fields that it applies on the server's side. */
  readonly upgradesFieldManager?: boolean;
  /** Also compares custom resources with their state in the cluster, not only with the last manifest. */
  readonly usesLiveCustomResource?: boolean;
  /** During automatic rollback, only these objects may be removed, with their original UIDs. */
  readonly rollbackResources?: readonly KubernetesResource[];
  /** Checks the live object before pruning resources absent from the new manifest. */
  readonly canDelete?: (object: KubernetesObject) => boolean;
}

export interface UpdateResult {
  readonly created: readonly KubernetesResource[];
  readonly updated: readonly KubernetesResource[];
  readonly deleted: readonly KubernetesResource[];
  /** Set when the update failed. The lists say how far it got. */
  readonly error?: unknown;
}

const maxParallelRequests = 25;
const resourcePolicy = "helm.sh/resource-policy";
/** Makes the server reject objects with fields that it doesn't know. */
const strictFields = { fieldValidation: "Strict" };

export async function createResources(
  objects: KubernetesObjects,
  resources: readonly KubernetesResource[],
  settings: CreateSettings,
  log: HelmLog,
  onCreated?: (resource: KubernetesResource) => void,
): Promise<void> {
  if (settings.forcesConflicts && !settings.isServerSide) throw new Error(`invalid client create option(s): ${unusedForce}`);
  log.debug("creating resource(s)", ["resources", resources.length]);
  const create = getCreateAction(objects, settings, log);
  await runInBatches(resources, async (resource) => {
    // A sibling in this batch can fail. Save each successful creation before waiting.
    if (await create(resource) === "created") onCreated?.({ ...resource });
  });
}

/** Rejects settings that contradict each other. */
export function checkUpdateSettings({ isServerSide, forcesConflicts = false, replacesObjects = false, usesLiveCustomResource = false }: UpdateSettings): void {
  if (forcesConflicts && !isServerSide) throw new Error(`invalid client update option(s): ${unusedForce}`);
  if (usesLiveCustomResource && isServerSide) throw new Error("invalid operation: cannot use three-way merge for unstructured and server-side apply together");
  if (forcesConflicts && replacesObjects) throw new Error("invalid operation: cannot use force conflicts and force replace together");
  if (isServerSide && replacesObjects) throw new Error("invalid operation: cannot use server-side apply and force replace together");
}

const unusedForce = "forceConflicts enabled when serverSideApply disabled";

type MutableResult = { readonly [List in "created" | "updated" | "deleted"]: KubernetesResource[] };

/** Brings the cluster from the objects of one manifest to those of another. */
export async function updateResources(
  objects: KubernetesObjects,
  originals: readonly KubernetesResource[],
  targets: readonly KubernetesResource[],
  settings: UpdateSettings,
  log: HelmLog,
): Promise<UpdateResult> {
  const result: MutableResult = { created: [], updated: [], deleted: [] };
  try {
    checkUpdateSettings(settings);
    await updateEach(objects, originals, targets, settings, log, result);
    return result;
  } catch (error) {
    return { ...result, error };
  }
}

async function updateEach(
  objects: KubernetesObjects,
  originals: readonly KubernetesResource[],
  targets: readonly KubernetesResource[],
  settings: UpdateSettings,
  log: HelmLog,
  result: MutableResult,
): Promise<void> {
  const problems: Error[] = [];
  const create = getCreateAction(objects, settings, log);
  const update = getUpdateAction(objects, settings, log);
  const record = (target: KubernetesResource, change: WriteResult): void => {
    // Waiting can refresh the target. Cleanup needs the object returned by the write.
    if (change === "created") result.created.push({ ...target });
    else result.updated.push(target);
  };
  log.debug("checking resources for changes", ["resources", targets.length]);
  const findOriginal = indexResources(originals);
  for (const target of targets) {
    let live: KubernetesObject;
    try {
      live = await objects.get(target);
    } catch (error) {
      if (!isNotFound(error)) throw wrap("could not get information about the resource", error);
      try {
        const change = await create(target);
        record(target, change);
        if (change === "created") log.debug("created a new resource", ...describe(target));
      } catch (failure) {
        throw wrap("failed to create resource", failure);
      }
      continue;
    }
    let original = findOriginal(target);
    if (original === undefined) {
      log.warn("resource exists on cluster but not in original release, using cluster state as baseline", ...describe(target));
      original = { ...target, object: live };
    }
    try {
      record(target, await update(original, target));
    } catch (error) {
      objects.signal?.throwIfAborted();
      problems.push(toError(error));
    }
  }
  if (problems.length > 0) throw joinErrors(problems, " && ");

  // A write can fill in a generated name. Index the identities returned by the server.
  const findTarget = indexResources(targets);
  for (const resource of settings.rollbackResources ?? originals) {
    if (findTarget(resource)) continue;
    if (await removeOldResource(objects, resource, problems, log, settings)) result.deleted.push(resource);
  }
  if (problems.length > 0) throw joinErrors(problems, " && ");
}

async function removeOldResource(objects: KubernetesObjects, resource: KubernetesResource, problems: Error[], log: HelmLog, settings: UpdateSettings): Promise<boolean> {
  const place = describe(resource);
  log.debug("deleting resource", ...place);
  const live = { ...resource };
  try {
    await objects.refresh(live);
  } catch (error) {
    objects.signal?.throwIfAborted();
    log.debug("unable to get object", ...place, ["error", errorMessage(error)]);
    return false;
  }
  if (getTextFields(live.object, "annotations")[resourcePolicy] === "keep") {
    log.debug("skipping delete due to annotation", ...place, ["annotation", resourcePolicy], ["value", "keep"]);
    return false;
  }
  if (!settings.canDelete?.(live.object)) {
    log.warn("skipping delete of resource not owned by this release", ...place);
    return false;
  }
  try {
    // Automatic rollback must keep the UID captured before cleanup, even if the name was reused.
    await objects.delete(settings.rollbackResources === undefined ? live : resource, "Background", { requireUid: true });
    return true;
  } catch (error) {
    objects.signal?.throwIfAborted();
    log.debug("failed to delete resource", ...place, ["error", errorMessage(error)]);
    if (!isNotFound(error)) {
      const { namespace, name, mapping } = resource;
      problems.push(wrap(`failed to delete resource namespace=${namespace}, name=${name}, kind=${mapping.kind}`, error));
    }
    return false;
  }
}

/** Deletes objects. Returns the reasons for those that could not be deleted. Objects that are gone already count as deleted. */
export async function deleteResources(
  objects: KubernetesObjects,
  resources: readonly KubernetesResource[],
  propagationPolicy: "Background" | "Foreground" | "Orphan",
  log: HelmLog,
  options: { readonly requireUid?: boolean } = {},
): Promise<readonly Error[]> {
  if (resources.length === 0) return [new Error("object not found, skipping delete: no objects visited")];
  const problems: Error[] = [];
  await runInBatches(resources, async (resource) => {
    log.debug("starting delete resource", ...describe(resource));
    try {
      await objects.delete(resource, propagationPolicy, options);
    } catch (error) {
      objects.signal?.throwIfAborted();
      if (isNotFound(error)) log.debug("ignoring delete failure", ...describe(resource), ["error", errorMessage(error)]);
      else problems.push(toError(error));
    }
  });
  return problems;
}

type CreateAction = (target: KubernetesResource) => Promise<WriteResult>;
type UpdateAction = (original: KubernetesResource, target: KubernetesResource) => Promise<WriteResult>;

function getCreateAction(objects: KubernetesObjects, settings: CreateSettings, log: HelmLog): CreateAction {
  if (!settings.isServerSide) {
    log.debug("using client-side apply for resource creation");
    // Helm creates one object at a time this way.
    let previous: Promise<unknown> = Promise.resolve();
    return (target) => {
      const next = previous.then(() => retry(isConflict, () => objects.create(target)));
      previous = next.catch(() => undefined);
      return next;
    };
  }
  log.debug("using server-side apply for resource creation", ...describeSettings(settings));
  return async (target) => {
    const change = await retry(isQuotaConflict, () => applyOnServer(objects, target, settings));
    log.debug(change === "created" ? "Created resource via patch" : "Patched resource", ...describeWithKind(target));
    return change;
  };
}

function getUpdateAction(objects: KubernetesObjects, settings: UpdateSettings, log: HelmLog): UpdateAction {
  const { replacesObjects = false, isServerSide, upgradesFieldManager = false, usesLiveCustomResource = false } = settings;
  if (replacesObjects) {
    log.debug("using resource replace update strategy", ["fieldValidationDirective", strictFields.fieldValidation]);
    return async (original, target) => {
      try {
        const change = await objects.replace(target, strictFields);
        log.debug("replace succeeded", ["name", original.name], ["initialKind", String(original.object.kind)], ["kind", target.mapping.kind]);
        return change;
      } catch (error) {
        log.debug("error replacing the resource", ...describeWithKind(target), ["error", errorMessage(error)]);
        throw wrap("failed to replace object", error);
      }
    };
  }
  if (isServerSide) {
    log.debug("using server-side apply for resource update", ...describeSettings(settings), ["upgradeClientSideFieldManager", upgradesFieldManager]);
    return async (original, target) => {
      const place = describeWithKind(target);
      if (upgradesFieldManager && await upgradeFieldManager(objects, original)) {
        log.debug("Upgraded object client-side field management with server-side apply field management", ...place);
      }
      try {
        const change = await applyOnServer(objects, target, settings);
        log.debug("Patched resource", ...place);
        return change;
      } catch (error) {
        log.debug("Error patching resource", ...place, ["error", errorMessage(error)]);
        throw error;
      }
    };
  }
  log.debug("using client-side apply for resource update", ["threeWayMergeForUnstructured", usesLiveCustomResource]);
  return (original, target) => patchFromClient(objects, original, target, usesLiveCustomResource, log);
}

async function applyOnServer(objects: KubernetesObjects, target: KubernetesResource, { forcesConflicts = false }: CreateSettings): Promise<WriteResult> {
  const place = `${target.namespace}/${target.name} ${formatKind(target)}`;
  try {
    return await objects.patch(target, target.object, { contentType: "application/apply-patch+yaml", query: { force: forcesConflicts, ...strictFields } });
  } catch (error) {
    if (findApiError(error)?.code === 415) throw wrap("server-side apply not available on the server", error);
    if (isConflict(error)) throw wrap(`conflict occurred while applying object ${place}`, error);
    throw wrap(`server-side apply failed for object ${place}`, error);
  }
}

async function patchFromClient(objects: KubernetesObjects, original: KubernetesResource, target: KubernetesResource, usesLiveCustomResource: boolean, log: HelmLog): Promise<WriteResult> {
  const { namespace, name, mapping: { kind } } = target;
  const { createKubernetesPatch } = await import("./kubernetes-merge.js");
  let live: KubernetesObject;
  try {
    live = await objects.get(target);
  } catch (error) {
    throw wrap(`failed to create patch: unable to get data for current object ${namespace}/${name}`, error);
  }
  let patch;
  try {
    patch = createKubernetesPatch(original.object, target.object, live, { usesLiveCustomResource });
  } catch (error) {
    throw wrap("failed to create patch", error);
  }
  if (Object.keys(patch.document).length === 0) {
    log.debug("no changes detected", ["kind", kind], ["name", name]);
    try {
      await objects.refresh(target);
    } catch (error) {
      throw wrap("failed to refresh resource information", error);
    }
    return "updated";
  }
  log.debug("patching resource", ["kind", kind], ["name", name], ["namespace", namespace]);
  try {
    return await objects.patch(target, patch.document, { contentType: patch.contentType });
  } catch (error) {
    throw wrap(`cannot patch ${quoteGoString(name)} with kind ${kind}`, error);
  }
}

// Field ownership

interface FieldOwner extends Readonly<Record<string, unknown>> {
  readonly manager?: string;
  readonly operation?: string;
  readonly subresource?: string;
  readonly apiVersion?: string;
  readonly fieldsV1?: KubernetesObject;
}

async function upgradeFieldManager(objects: KubernetesObjects, resource: KubernetesResource): Promise<boolean> {
  const place = `${resource.namespace}/${resource.name} ${formatKind(resource)}`;
  return retry(isConflict, async () => {
    try {
      await objects.refresh(resource);
    } catch (error) {
      throw wrap(`failed to get object ${place}`, error);
    }
    const { managedFields, resourceVersion } = getMetadata(resource.object);
    const owners = Array.isArray(managedFields) ? mergeFieldOwners(managedFields as FieldOwner[]) : undefined;
    if (owners === undefined) return false;
    const patch = [
      { op: "replace", path: "/metadata/managedFields", value: owners.length === 0 ? null : owners },
      { op: "replace", path: "/metadata/resourceVersion", value: resourceVersion },
    ];
    try {
      await objects.patch(resource, patch, { contentType: "application/json-patch+json", query: strictFields });
    } catch (error) {
      throw isConflict(error) ? error : wrap(`failed to patch object to upgrade CSA field manager ${place}`, error);
    }
    return true;
  });
}

/** Moves the fields that Helm changed with patches to the fields that it applies. Returns undefined when there are none. */
function mergeFieldOwners(owners: readonly FieldOwner[]): readonly FieldOwner[] | undefined {
  const isOwn = ({ manager, operation, subresource = "" }: FieldOwner, expected: string): boolean => manager === fieldManager && operation === expected && subresource === "";
  const patched = owners.findIndex((owner) => isOwn(owner, "Update"));
  if (patched === -1) return undefined;
  const applied = owners.findIndex((owner) => isOwn(owner, "Apply"));
  const kept = applied === -1 ? patched : applied;
  const target = owners[kept] as FieldOwner;
  const other = owners.find((owner, index) => index !== kept && isOwn(owner, "Update") && owner.apiVersion === target.apiVersion);
  const merged = { ...target, operation: "Apply", fieldsV1: uniteFields(target.fieldsV1 ?? {}, other?.fieldsV1 ?? target.fieldsV1 ?? {}) };
  return owners.map((owner, index) => index === kept ? merged : owner).filter((owner) => !isOwn(owner, "Update"));
}

/** A field without children is owned itself. One with children is only owned itself if one of them is called ".". */
function uniteFields(left: KubernetesObject, right: KubernetesObject): KubernetesObject {
  const isLeaf = (fields: KubernetesObject): boolean => Object.keys(fields).length === 0;
  if (isLeaf(left) && isLeaf(right)) return {};
  if (isLeaf(left) || isLeaf(right)) return { ".": {}, ...left, ...right };
  const result = { ...left };
  for (const [name, children] of Object.entries(right)) {
    const known = result[name];
    result[name] = isRecord(known) && isRecord(children) ? uniteFields(known, children) : children;
  }
  return result;
}

// Helpers

/** Runs an action for all resources: those of one kind at the same time, one kind after the other. */
async function runInBatches(resources: readonly KubernetesResource[], action: (resource: KubernetesResource) => Promise<unknown>): Promise<void> {
  if (resources.length === 0) throw new Error("no objects visited");
  const problems: Error[] = [];
  for (let start = 0; start < resources.length;) {
    const kind = resources[start]?.object.kind;
    let end = start + 1;
    while (end < resources.length && resources[end]?.object.kind === kind && end - start < maxParallelRequests) end += 1;
    const results = await Promise.allSettled(resources.slice(start, end).map(action));
    for (const result of results) if (result.status === "rejected") problems.push(toError(result.reason));
    start = end;
  }
  if (problems.length > 0) throw joinErrors(problems, "\n");
}

function isQuotaConflict(error: unknown): boolean {
  const message = errorMessage(error);
  return isConflict(error) && message.includes("Operation cannot be fulfilled on resourcequotas") && message.includes("the object has been modified");
}

const toError = (error: unknown): Error => error instanceof Error ? error : new Error(String(error));
const wrap = (prefix: string, error: unknown): Error => new Error(`${prefix}: ${errorMessage(error)}`, { cause: error });

function joinErrors(errors: readonly Error[], separator: string): Error {
  const [first] = errors;
  return errors.length === 1 && first !== undefined ? first : new AggregateError(errors, errors.map(({ message }) => message).join(separator));
}

function describe({ namespace, name, mapping }: KubernetesResource): HelmLogAttribute[] {
  return [["namespace", namespace], ["name", name], ["kind", mapping.kind]];
}

function describeWithKind(resource: KubernetesResource): HelmLogAttribute[] {
  return [["namespace", resource.namespace], ["name", resource.name], ["gvk", formatKind(resource)]];
}

function describeSettings({ forcesConflicts = false }: CreateSettings): HelmLogAttribute[] {
  return [["forceConflicts", forcesConflicts], ["dryRun", false], ["fieldValidationDirective", strictFields.fieldValidation]];
}
