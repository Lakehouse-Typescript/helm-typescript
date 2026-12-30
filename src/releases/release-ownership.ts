import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { isNotFound } from "../kubernetes/kubernetes-http.js";
import { getMetadata, getTextFields, withMetadata, type KubernetesObject, type KubernetesObjects, type KubernetesResource } from "../kubernetes/kubernetes-resources.js";

/** Marks objects as parts of a release, and finds out which release an object belongs to. */

export interface ReleaseOwner {
  readonly name: string;
  readonly namespace: string;
}

const managedByLabel = "app.kubernetes.io/managed-by";
const manager = "Helm";
const nameAnnotation = "meta.helm.sh/release-name";
const namespaceAnnotation = "meta.helm.sh/release-namespace";

export function markOwnership(resources: readonly KubernetesResource[], { name, namespace }: ReleaseOwner): void {
  for (const resource of resources) {
    const labels = { ...getTextFields(resource.object, "labels"), [managedByLabel]: manager };
    const annotations = { ...getTextFields(resource.object, "annotations"), [nameAnnotation]: name, [namespaceAnnotation]: namespace };
    resource.object = withMetadata(resource.object, { ...getMetadata(resource.object), labels: sortTexts(labels), annotations: sortTexts(annotations) });
  }
}

const sortTexts = (texts: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(texts).sort(([left], [right]) => left < right ? -1 : 1));

/**
 * Returns the resources that exist in the cluster already. They have to belong to the release, unless the release may
 * take over the objects of others.
 */
export async function findExistingResources(
  objects: KubernetesObjects,
  resources: readonly KubernetesResource[],
  owner: ReleaseOwner,
  { takesOwnership = false, onOwned }: { readonly takesOwnership?: boolean; readonly onOwned?: (resource: KubernetesResource) => void } = {},
): Promise<KubernetesResource[]> {
  const existing: KubernetesResource[] = [];
  for (const resource of resources) {
    const { generateName } = getMetadata(resource.object);
    if (typeof generateName === "string" && generateName !== "") {
      if (resource.name !== "") throw new Error("metadata.name and metadata.generateName cannot both be set");
      continue;
    }
    let live: KubernetesObject;
    try {
      live = await objects.get(resource);
    } catch (error) {
      objects.signal?.throwIfAborted();
      if (isNotFound(error)) continue;
      throw new Error(`could not get information about the resource ${formatResource(resource)}: ${errorMessage(error)}`, { cause: error });
    }
    const problem = findOwnershipProblem(live, owner);
    if (problem === undefined) onOwned?.({ ...resource, object: live });
    else if (!takesOwnership) throw new Error(`${formatResource(resource)} exists and cannot be imported into the current release: ${problem}`);
    existing.push({ ...resource });
  }
  return existing;
}

export interface ResourceOwnership {
  readonly owned: readonly KubernetesResource[];
  readonly foreign: readonly KubernetesResource[];
  readonly unknown: readonly { readonly resource: KubernetesResource; readonly problem: string }[];
}

/** Finds out which of the resources belong to a release. Those that no longer exist are left out. */
export async function checkOwnership(objects: KubernetesObjects, resources: readonly KubernetesResource[], owner: ReleaseOwner): Promise<ResourceOwnership> {
  const owned: KubernetesResource[] = [];
  const foreign: KubernetesResource[] = [];
  const unknown: { resource: KubernetesResource; problem: string }[] = [];
  for (const resource of resources) {
    try {
      const live = await objects.get(resource);
      if (isOwnedBy(live, owner)) owned.push({ ...resource, object: live });
      else foreign.push(resource);
    } catch (error) {
      objects.signal?.throwIfAborted();
      if (!isNotFound(error)) unknown.push({ resource, problem: errorMessage(error) });
    }
  }
  return { owned, foreign, unknown };
}

export function isOwnedBy(object: KubernetesObject, owner: ReleaseOwner): boolean {
  return findOwnershipProblem(object, owner) === undefined;
}

function findOwnershipProblem(object: KubernetesObject, { name, namespace }: ReleaseOwner): string | undefined {
  const labels = getTextFields(object, "labels");
  const annotations = getTextFields(object, "annotations");
  const problems = [
    ["label", labels, managedByLabel, manager] as const,
    ["annotation", annotations, nameAnnotation, name] as const,
    ["annotation", annotations, namespaceAnnotation, namespace] as const,
  ].flatMap(([field, texts, key, expected]) => {
    const actual = Object.hasOwn(texts, key) ? texts[key] : undefined;
    if (actual === expected) return [];
    const problem = actual === undefined
      ? `missing key ${quoteGoString(key)}: must be set to ${quoteGoString(expected)}`
      : `key ${quoteGoString(key)} must equal ${quoteGoString(expected)}: current value is ${quoteGoString(actual)}`;
    return [`${field} validation error: ${problem}`];
  });
  return problems.length === 0 ? undefined : `invalid ownership metadata; ${problems.join("; ")}`;
}

const formatResource = ({ mapping, name, namespace }: KubernetesResource): string => `${mapping.kind} ${quoteGoString(name)} in namespace ${quoteGoString(namespace)}`;
