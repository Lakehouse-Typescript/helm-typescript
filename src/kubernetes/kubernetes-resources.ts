import { errorMessage } from "../compat/go-errors.js";
import { encodeGoJson } from "../compat/encoding/go-json.js";
import { quoteGoString } from "../compat/go-quote.js";
import { joinProblems } from "./kubernetes-config.js";
import { joinGroupVersion, KubernetesDiscovery, splitApiVersion, UnknownKindError, type ResourceMapping } from "./kubernetes-discovery.js";
import { isConflict, isNotFound, type KubernetesClient, type KubernetesRequest } from "./kubernetes-http.js";
import { readKubernetesDocuments } from "./kubernetes-yaml.js";
import { isRecord } from "../record.js";

export type KubernetesObject = Record<string, unknown>;
export type WriteResult = "created" | "updated";

/** An object of a manifest, together with its place in the cluster. */
export interface KubernetesResource {
  readonly mapping: ResourceMapping;
  name: string;
  namespace: string;
  /** The object from the manifest. After a change in the cluster, the object as the cluster has it. */
  object: KubernetesObject;
}

export interface PatchOptions {
  readonly contentType: string;
  readonly query?: KubernetesRequest["query"];
}

export const fieldManager = "helm";
/** With this header a server answers with the columns that kubectl shows. */
const tableAccept = "application/json;as=Table;v=v1;g=meta.k8s.io,application/json;as=Table;v=v1beta1;g=meta.k8s.io,application/json";

/** Reads and changes the objects of a cluster. */
export class KubernetesObjects {
  readonly discovery: KubernetesDiscovery;

  constructor(readonly client: KubernetesClient, readonly signal?: AbortSignal) {
    this.discovery = new KubernetesDiscovery(client, signal);
  }

  /**
   * Turns a manifest into objects with a place in the cluster. Objects without a namespace go into the given one.
   * Problems with objects are collected, unless the manifest is new: then the first one without a kind ends the work.
   */
  async build(manifest: string, namespace: string, { isNew = false }: { readonly isNew?: boolean } = {}): Promise<KubernetesResource[]> {
    const resources: KubernetesResource[] = [];
    const problems: string[] = [];
    const add = (resource: KubernetesResource): void => {
      if (!resource.mapping.isNamespaced) setNamespace(resource, "");
      else if (resource.namespace === "") setNamespace(resource, namespace);
      resources.push(resource);
    };
    try {
      for (const { object, text } of readKubernetesDocuments(manifest)) {
        const kindProblems = isNew ? findKindProblems(object) : [];
        if (kindProblems.length > 0) {
          problems.push(`error validating "": error validating data: ${joinProblems(kindProblems)}`);
          break;
        }
        try {
          const resource = await this.locate(readObject(object, text));
          if (Array.isArray(resource.object.items)) {
            for (const item of flattenLists(resource.object)) {
              try {
                add(await this.locateListItem(item));
              } catch (error) {
                problems.push(errorMessage(error));
              }
            }
          } else add(resource);
        } catch (error) {
          this.signal?.throwIfAborted();
          problems.push(errorMessage(error));
        }
      }
    } catch (error) {
      this.signal?.throwIfAborted();
      problems.push(`error parsing : ${errorMessage(error)}`);
    }
    if (problems.length > 0) throw new Error(joinProblems(problems));
    return resources;
  }

  async get(resource: KubernetesResource): Promise<KubernetesObject> {
    return this.send({ path: getPath(resource) });
  }

  /** Reads an object for people: a table with the columns that kubectl shows. */
  async getTable(resource: KubernetesResource): Promise<KubernetesObject> {
    return this.send({ path: getPath(resource), accept: tableAccept, query: { includeObject: "Object" } });
  }

  async getPod(namespace: string, name: string): Promise<KubernetesObject> {
    return this.send({ path: getPath({ mapping: podMapping, namespace, name }) });
  }

  /** Finds pods by their labels or other fields. */
  async findPods(namespace: string, query: { readonly labelSelector?: string; readonly fieldSelector?: string }): Promise<KubernetesObject[]> {
    const { items } = await this.send({ path: getCollectionPath(podMapping, namespace), query });
    return Array.isArray(items) ? items.filter(isRecord) : [];
  }

  /** Reads pods for people, like `getTable`. */
  async getPodTable(namespace: string, labelSelector: string): Promise<KubernetesObject> {
    return this.send({ path: getCollectionPath(podMapping, namespace), accept: tableAccept, query: { labelSelector, includeObject: "Object" } });
  }

  /** Reads the present state of an object. */
  async refresh(resource: KubernetesResource): Promise<void> {
    let object: KubernetesObject;
    try {
      object = await this.get(resource);
    } catch (error) {
      if (isNotFound(error) && resource.namespace !== "" && resource.namespace !== "default") await this.checkNamespace(resource.namespace);
      throw error;
    }
    resource.object = object;
  }

  async create(resource: KubernetesResource): Promise<WriteResult> {
    const { mapping, namespace, object } = resource;
    return this.write(resource, { method: "POST", path: getCollectionPath(mapping, namespace), query: { fieldManager }, body: withResourceVersion(object, "") });
  }

  async replace(resource: KubernetesResource, query: KubernetesRequest["query"]): Promise<WriteResult> {
    const { object } = resource;
    const metadata = getMetadata(object);
    let body = object;
    if (typeof metadata.resourceVersion !== "string" || metadata.resourceVersion === "") {
      try {
        body = withResourceVersion(object, String(getMetadata(await this.get(resource)).resourceVersion ?? ""));
      } catch {
        // The server explains what is wrong.
      }
    }
    return this.write(resource, { method: "PUT", path: getPath(resource), query: { fieldManager, ...query }, body });
  }

  async patch(resource: KubernetesResource, body: unknown, { contentType, query }: PatchOptions): Promise<WriteResult> {
    return this.write(resource, { method: "PATCH", path: getPath(resource), query: { fieldManager, ...query }, contentType, body });
  }

  async delete(resource: KubernetesResource, propagationPolicy: string, { requireUid = false } = {}): Promise<void> {
    const path = getPath(resource);
    if (requireUid) {
      const { uid } = getMetadata(resource.object);
      if (typeof uid !== "string" || uid === "") throw new Error(`cannot clean up ${path} without a UID`);
      await this.send({ method: "DELETE", path, body: { propagationPolicy, preconditions: { uid } } });
      return;
    }
    await retry(isConflict, () => this.send({ method: "DELETE", path, body: { propagationPolicy } }));
  }

  private async checkNamespace(namespace: string): Promise<void> {
    try {
      await this.send({ path: `/api/v1/namespaces/${encodeURIComponent(namespace)}` });
    } catch (error) {
      if (isNotFound(error)) throw error;
    }
  }

  private request(request: KubernetesRequest) {
    return this.client.request(this.signal === undefined ? request : { ...request, signal: this.signal });
  }

  private async send(request: KubernetesRequest): Promise<KubernetesObject> {
    const { body } = await this.request(request);
    return isRecord(body) ? body : {};
  }

  /** An apply can create or update an object, even if the preceding GET suggested the opposite. */
  private async write(resource: KubernetesResource, request: KubernetesRequest): Promise<WriteResult> {
    const { body, statusCode } = await this.request(request);
    updateResource(resource, isRecord(body) ? body : {});
    return statusCode === 201 ? "created" : "updated";
  }

  private async locate(object: KubernetesObject): Promise<KubernetesResource> {
    const { name, namespace } = readPlace(object);
    try {
      return { mapping: await this.findMapping(object), name, namespace, object };
    } catch (error) {
      if (!(error instanceof UnknownKindError)) throw error;
      const place = `name: ${quoteGoString(name)} namespace: ${quoteGoString(namespace)} from ""`;
      throw new Error(`resource mapping not found for ${place}: ${error.message}\nensure CRDs are installed first`, { cause: error });
    }
  }

  private async locateListItem(object: KubernetesObject): Promise<KubernetesResource> {
    try {
      return { mapping: await this.findMapping(object), ...readPlace(object), object };
    } catch (error) {
      if (!(error instanceof UnknownKindError)) throw error;
      throw new Error(`unable to recognize ${error.message}`, { cause: error });
    }
  }

  private findMapping({ apiVersion, kind }: KubernetesObject): Promise<ResourceMapping> {
    const { group, version } = splitApiVersion(typeof apiVersion === "string" ? apiVersion : "");
    return this.discovery.findMapping(group, String(kind), version);
  }
}

const podMapping: ResourceMapping = { group: "", version: "v1", kind: "Pod", resource: "pods", isNamespaced: true };

/** Repeats an action that failed for a passing reason, like client-go does by default. */
export async function retry<T>(isPassing: (error: unknown) => boolean, action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (attempt === 5 || !isPassing(error)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const getGroupVersion = ({ group, version }: ResourceMapping): string => joinGroupVersion(group, version);

/** Group, version and kind as in Go's messages: "apps/v1, Kind=Deployment". */
export const formatKind = ({ mapping }: KubernetesResource): string => `${mapping.group}/${mapping.version}, Kind=${mapping.kind}`;

/** Find the first occurrence, as in manifest order. Only upgrade discovery distinguishes API versions. */
export function indexResources(
  resources: readonly KubernetesResource[], { matchVersion = false } = {},
): (resource: KubernetesResource) => KubernetesResource | undefined {
  const key = ({ mapping, namespace, name }: KubernetesResource) =>
    JSON.stringify([mapping.group, mapping.kind, namespace, name, matchVersion ? mapping.version : ""]);
  const index = new Map<string, KubernetesResource>();
  for (const resource of resources) {
    const id = key(resource);
    if (!index.has(id)) index.set(id, resource);
  }
  return (resource) => index.get(key(resource));
}

export function getMetadata({ metadata }: KubernetesObject): KubernetesObject {
  return isRecord(metadata) ? metadata : {};
}

/** The labels or annotations of an object. Values that are no text make all of them invalid, as in Kubernetes. */
export function getTextFields(object: KubernetesObject, field: "labels" | "annotations"): Readonly<Record<string, string>> {
  const fields = getMetadata(object)[field];
  return isRecord(fields) && Object.values(fields).every((value) => typeof value === "string") ? fields as Record<string, string> : {};
}

/** Returns the object with other metadata. Fields stay in alphabetical order. */
export function withMetadata(object: KubernetesObject, metadata: KubernetesObject): KubernetesObject {
  return sortFields({ ...object, metadata: sortFields(metadata) });
}

function sortFields(object: KubernetesObject): KubernetesObject {
  return Object.fromEntries(Object.entries(object).sort(([left], [right]) => left < right ? -1 : 1));
}

function withResourceVersion(object: KubernetesObject, resourceVersion: string): KubernetesObject {
  const metadata = getMetadata(object);
  if ((metadata.resourceVersion ?? "") === resourceVersion) return object;
  const { resourceVersion: _old, ...others } = metadata;
  return withMetadata(object, resourceVersion === "" ? others : { ...others, resourceVersion });
}

function setNamespace(resource: KubernetesResource, namespace: string): void {
  if (resource.namespace === namespace && getMetadata(resource.object).namespace === undefined) return;
  resource.namespace = namespace;
  const { namespace: _old, ...others } = getMetadata(resource.object);
  resource.object = withMetadata(resource.object, namespace === "" ? others : { ...others, namespace });
}

function updateResource(resource: KubernetesResource, object: KubernetesObject): void {
  resource.object = object;
  const { name, namespace } = readPlace(object);
  resource.name = name;
  resource.namespace = namespace;
}

function readPlace(object: KubernetesObject): { readonly name: string; readonly namespace: string } {
  const { name, namespace } = getMetadata(object);
  return { name: typeof name === "string" ? name : "", namespace: typeof namespace === "string" ? namespace : "" };
}

/** Checks that an object says what it is. Everything else is checked by the server. */
function findKindProblems(content: unknown): string[] {
  if (!isRecord(content)) return ["invalid object to validate"];
  return ["apiVersion", "kind"].flatMap((name) => {
    const value = content[name];
    if (value === undefined || value === null) return [`${name} not set`];
    return typeof value === "string" ? [] : [`${name} isn't string type`];
  });
}

function readObject(content: unknown, text: string): KubernetesObject {
  if (!isRecord(content)) {
    const type = Array.isArray(content) ? "array" : typeof content === "boolean" ? "bool" : typeof content === "string" ? "string" : "number";
    throw new Error(`unable to decode "": json: cannot unmarshal ${type} into Go value of type unstructured.detector`);
  }
  if (typeof content.kind !== "string" || content.kind === "") throw new Error(`unable to decode "": Object 'Kind' is missing in '${text}'`);
  return content;
}

/** Returns the objects in a list, and those in the lists inside it. */
function flattenLists(list: KubernetesObject): KubernetesObject[] {
  const pending = [list];
  const objects: KubernetesObject[] = [];
  for (const current of pending) {
    if (!Array.isArray(current.items)) {
      objects.push(current);
      continue;
    }
    for (const item of current.items as unknown[]) {
      const object = isRecord(item) ? item : {};
      if (object.kind || object.apiVersion) {
        if (!object.kind) throw new Error(`unable to decode "": Object 'Kind' is missing in '${encodeGoJson(object)}'`);
        pending.push(object);
      } else pending.push({ ...object, apiVersion: current.apiVersion ?? "", kind: String(current.kind).replace(/List$/u, "") });
    }
  }
  return objects;
}

export function getCollectionPath(mapping: ResourceMapping, namespace: string): string {
  const { group, version, resource, isNamespaced } = mapping;
  const base = group === "" ? `/api/${version}` : `/apis/${group}/${version}`;
  return `${base}${isNamespaced && namespace !== "" ? `/namespaces/${namespace}` : ""}/${resource}`;
}

export function getPath({ mapping, namespace, name }: Pick<KubernetesResource, "mapping" | "name" | "namespace">): string {
  if (name === "") throw new Error("resource name may not be empty");
  if (name === "." || name === "..") throw new Error(`invalid resource name ${quoteGoString(name)}: [may not be '${name}']`);
  const problems = ["/", "%"].filter((text) => name.includes(text)).map((text) => `may not contain '${text}'`);
  if (problems.length > 0) throw new Error(`invalid resource name ${quoteGoString(name)}: [${problems.join(" ")}]`);
  return `${getCollectionPath(mapping, namespace)}/${name}`;
}
