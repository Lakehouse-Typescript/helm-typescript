import { EventEmitter } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { parseLabelSelector } from "../src/kubernetes/label-selector.js";

/*
 * A small Kubernetes API that lives in memory. It serves discovery, the usual requests for objects, watches, tables and
 * the logs of pods, records every request, and gives new objects a status that makes them ready.
 */

export type JsonObject = Record<string, unknown>;

export interface FakeObject extends JsonObject {
  apiVersion: string;
  kind: string;
  metadata: ObjectMetadata;
}

interface ObjectMetadata extends JsonObject {
  name: string;
  namespace?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  uid?: string;
  generation?: number;
  resourceVersion?: string;
  creationTimestamp?: string;
  managedFields?: JsonObject[];
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
  /** The body as it came. */
  readonly text: string;
  /** The status code of the answer. */
  code: number;
}

/** An answer that says why a request failed. */
export interface Refusal {
  readonly code: number;
  readonly reason: string;
  readonly message: string;
  readonly details?: JsonObject;
}

export interface FakeClusterOptions {
  readonly version?: string;
  readonly objects?: readonly FakeObject[];
  /** Describes all kinds in one answer, like newer clusters. */
  readonly aggregatedDiscovery?: boolean;
  /** Groups and versions, such as "batch/v1", that the cluster only remembers in the aggregated discovery. */
  readonly staleVersions?: readonly string[];
  /** Whether the cluster can answer with tables for people. The default is yes. */
  readonly tables?: boolean;
  /** Refuses requests. */
  readonly refuse?: (request: FakeRequest) => Refusal | undefined;
  /** The status of a new or changed object. Without an answer, the object becomes ready. */
  readonly getStatus?: (object: FakeObject) => JsonObject | undefined;
  readonly statusDelayMs?: number;
  readonly deleteDelayMs?: number;
  /** Refuse unguarded deletes of live release objects when checking the TypeScript client. */
  readonly requireReleaseUid?: boolean;
  readonly onRequest?: (request: FakeRequest) => void;
  /** Reads a body that is not JSON. */
  readonly decodeBody?: (body: Buffer, contentType: string) => unknown;
}

export interface FakeCluster {
  readonly url: string;
  readonly requests: readonly FakeRequest[];
  getObject(kind: string, namespace: string, name: string): FakeObject | undefined;
  listObjects(): readonly FakeObject[];
  /** Changes an object behind the back of Helm. */
  changeObject(kind: string, namespace: string, name: string, change: (object: FakeObject) => void): void;
  removeObject(kind: string, namespace: string, name: string): void;
  close(): Promise<void>;
}

/** The text of a kubeconfig file for a cluster. The context "preview" has a namespace of its own. */
export function createKubeconfig(url: string): string {
  return JSON.stringify({
    apiVersion: "v1", kind: "Config", "current-context": "test",
    clusters: [{ name: "fake", cluster: { server: url } }],
    users: [{ name: "me", user: { token: "secret" } }],
    contexts: [{ name: "test", context: { cluster: "fake", user: "me" } }, { name: "preview", context: { cluster: "fake", user: "me", namespace: "preview" } }],
  });
}

interface Resource {
  readonly group: string;
  readonly version: string;
  readonly plural: string;
  readonly kind: string;
  readonly isNamespaced: boolean;
}

interface StoredObject {
  readonly resource: Resource;
  object: FakeObject;
}

const builtinResources: readonly Resource[] = [
  ["", "v1", "namespaces", "Namespace", false], ["", "v1", "pods", "Pod"], ["", "v1", "services", "Service"], ["", "v1", "configmaps", "ConfigMap"],
  ["", "v1", "secrets", "Secret"], ["", "v1", "persistentvolumeclaims", "PersistentVolumeClaim"], ["", "v1", "replicationcontrollers", "ReplicationController"],
  ["apps", "v1", "deployments", "Deployment"], ["apps", "v1", "replicasets", "ReplicaSet"], ["apps", "v1", "statefulsets", "StatefulSet"], ["apps", "v1", "daemonsets", "DaemonSet"],
  ["autoscaling", "v2", "horizontalpodautoscalers", "HorizontalPodAutoscaler"], ["autoscaling", "v1", "horizontalpodautoscalers", "HorizontalPodAutoscaler"],
  ["networking.k8s.io", "v1", "networkpolicies", "NetworkPolicy"],
  ["batch", "v1", "jobs", "Job"], ["rbac.authorization.k8s.io", "v1", "clusterroles", "ClusterRole", false],
  ["apiextensions.k8s.io", "v1", "customresourcedefinitions", "CustomResourceDefinition", false],
].map(([group, version, plural, kind, isNamespaced = true]) => ({ group, version, plural, kind, isNamespaced }) as Resource);

const verbs = ["create", "delete", "deletecollection", "get", "list", "patch", "update", "watch"];
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const getApiVersion = ({ group, version }: Resource): string => group === "" ? version : `${group}/${version}`;
const getQualifiedName = ({ group, plural }: Resource): string => group === "" ? plural : `${plural}.${group}`;

export async function startFakeCluster(options: FakeClusterOptions = {}): Promise<FakeCluster> {
  const { version = "v1.37.0", objects = [], aggregatedDiscovery = false, staleVersions = [], tables = true } = options;
  const resources = [...builtinResources];
  const store = new Map<string, StoredObject>();
  const requests: FakeRequest[] = [];
  const changes = new EventEmitter().setMaxListeners(0);
  let revision = 100;

  const getKey = ({ group, plural, isNamespaced }: Resource, namespace: string, name: string): string => [group, plural, isNamespaced ? namespace : "", name].join("/");
  const save = (resource: Resource, object: FakeObject, type: string): void => {
    object.metadata.resourceVersion = String(++revision);
    store.set(getKey(resource, object.metadata.namespace ?? "", object.metadata.name), { resource, object });
    changes.emit("change", type, resource, structuredClone(object));
  };

  const updateStatus = (resource: Resource, object: FakeObject): void => {
    const { namespace = "", name, uid } = object.metadata;
    const status = options.getStatus?.(object) ?? getReadyStatus(object);
    if (status === undefined) return;
    const apply = (): void => {
      const stored = store.get(getKey(resource, namespace, name));
      if (stored?.object.metadata.uid === uid && stored !== undefined) save(resource, { ...stored.object, status, metadata: { ...stored.object.metadata } }, "MODIFIED");
    };
    if (options.statusDelayMs === undefined) apply();
    else setTimeout(apply, options.statusDelayMs).unref();
  };

  const create = (resource: Resource, namespace: string, input: FakeObject, manager: string, operation = "Update"): FakeObject => {
    const { namespace: _namespace, ...metadata } = structuredClone(input.metadata);
    const object: FakeObject = {
      ...structuredClone(input),
      metadata: { ...metadata, ...(resource.isNamespaced ? { namespace } : {}), uid: `uid-${++revision}`, creationTimestamp: getTime(), generation: 1 },
    };
    if (resource.kind === "Service" && isObject(object.spec)) object.spec.clusterIP ??= "10.0.0.1";
    if (resource.kind === "CustomResourceDefinition") resources.push(...readDefinition(object).filter((added) => !resources.some((known) => getApiVersion(known) === getApiVersion(added) && known.plural === added.plural)));
    addManager(object, manager, operation);
    save(resource, object, "ADDED");
    updateStatus(resource, object);
    return store.get(getKey(resource, namespace, metadata.name))?.object ?? object;
  };

  const update = (resource: Resource, old: FakeObject, next: FakeObject, manager: string, operation = "Update"): FakeObject => {
    const { namespace = "", name, uid, creationTimestamp, generation = 1, managedFields } = old.metadata;
    const getContent = ({ metadata: _metadata, status: _status, ...content }: FakeObject): string => JSON.stringify(content);
    const object: FakeObject = {
      ...next,
      ...("status" in old ? { status: next.status ?? old.status } : {}),
      metadata: {
        ...next.metadata,
        ...(resource.isNamespaced ? { namespace } : {}), name, uid: uid ?? "", creationTimestamp: creationTimestamp ?? "",
        generation: generation + (getContent(old) === getContent(next) ? 0 : 1),
        managedFields: next.metadata.managedFields ?? managedFields ?? [],
      },
    };
    if (manager !== "") addManager(object, manager, operation);
    save(resource, object, "MODIFIED");
    updateStatus(resource, object);
    return store.get(getKey(resource, namespace, name))?.object ?? object;
  };

  const remove = (resource: Resource, object: FakeObject): void => {
    if (!store.delete(getKey(resource, object.metadata.namespace ?? "", object.metadata.name))) return;
    changes.emit("change", "DELETED", resource, { ...object, metadata: { ...object.metadata, resourceVersion: String(++revision) } });
  };

  for (const object of objects) {
    const resource = resources.find((candidate) => candidate.kind === object.kind && getApiVersion(candidate) === object.apiVersion);
    if (resource === undefined) throw new Error(`the fake cluster has no kind ${object.kind}`);
    create(resource, object.metadata.namespace ?? "default", object, "kubectl");
  }

  const answer = async (request: FakeRequest, contentType: string): Promise<Answer> => {
    const refusal = options.refuse?.(request);
    if (refusal !== undefined) return refuse(refusal.code, refusal.reason, refusal.message, refusal.details);
    const { method, path, query } = request;
    const accept = request.headers.accept ?? "";
    const known = { version, resources, staleVersions };
    const discovery = method === "GET" ? describeCluster(path, accept, aggregatedDiscovery, known) : undefined;
    if (discovery !== undefined) return discovery;

    const match = /^\/(?:api|apis\/([^/]+))\/([^/]+)\/(?:namespaces\/([^/]+)\/(?=.))?([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/u.exec(path);
    const [, group = "", apiVersion = "", namespace = "", plural = "", encodedName, subresource] = match ?? [];
    const resource = resources.find((candidate) => candidate.group === group && candidate.version === apiVersion && candidate.plural === plural);
    if (resource === undefined) return refuse(404, "NotFound", "the server could not find the requested resource");
    const name = decodeURIComponent(encodedName ?? "");
    const isVisible = ({ resource: found, object }: StoredObject): boolean =>
      found.group === group && found.plural === plural && (namespace === "" || object.metadata.namespace === namespace) && matchesSelectors(object, query);
    const show = (object: FakeObject): FakeObject => ({ ...structuredClone(object), apiVersion: getApiVersion(resource) });
    const list = (): FakeObject[] => [...store.values()].filter(isVisible).map(({ object }) => show(object));
    const current = store.get(getKey(resource, namespace, name))?.object;
    const refuseMissing = (): Answer => refuse(404, "NotFound", `${getQualifiedName(resource)} "${name}" not found`, { name, group, kind: plural });

    if (method === "GET") {
      if (subresource === "log") return { code: 200, contentType: "text/plain", body: `log of ${name}/${query.container}\n` };
      if (query.watch === "true") return { code: 200, watch: { isVisible, show, resource, query, initial: list() } };
      if (name !== "" && current === undefined) return refuseMissing();
      if (tables && accept.includes("as=Table")) return { code: 200, body: getTable(resource, current === undefined ? list() : [show(current)]) };
      return { code: 200, body: current === undefined ? { kind: `${resource.kind}List`, apiVersion: getApiVersion(resource), metadata: { resourceVersion: String(revision) }, items: list() } : show(current) };
    }

    const isDryRun = query.dryRun === "All";
    const manager = query.fieldManager ?? request.headers["user-agent"]?.split("/", 1)[0] ?? "";
    const body = request.body as FakeObject;
    if (method === "DELETE") {
      if (current === undefined) return refuseMissing();
      const preconditions = body?.preconditions;
      if (options.requireReleaseUid && current.metadata.annotations?.["meta.helm.sh/release-name"] &&
          (!isObject(preconditions) || !preconditions.uid)) {
        return refuse(409, "Conflict", `missing UID precondition for ${getQualifiedName(resource)} "${name}"`);
      }
      if (isObject(preconditions) && preconditions.uid !== undefined && preconditions.uid !== current.metadata.uid) {
        return refuse(409, "Conflict", `UID precondition failed for ${getQualifiedName(resource)} "${name}"`);
      }
      if (options.deleteDelayMs !== undefined && resource.kind !== "Secret") setTimeout(() => remove(resource, current), options.deleteDelayMs).unref();
      else if (!isDryRun) remove(resource, current);
      return { code: 200, body: { kind: "Status", apiVersion: "v1", metadata: {}, status: "Success", details: { name, group, kind: plural, uid: current.metadata.uid } } };
    }
    if (method === "PUT") {
      if (current === undefined) return refuseMissing();
      const { resourceVersion = "" } = body.metadata;
      if (resourceVersion !== "" && resourceVersion !== current.metadata.resourceVersion) {
        const reason = "the object has been modified; please apply your changes to the latest version and try again";
        return refuse(409, "Conflict", `Operation cannot be fulfilled on ${getQualifiedName(resource)} "${name}": ${reason}`, { name, group, kind: plural });
      }
      return { code: 200, body: isDryRun ? body : show(update(resource, current, body, manager)) };
    }
    if (current === undefined && resource.isNamespaced && namespace !== "default" && !store.has(`/namespaces//${namespace}`)) {
      return refuse(404, "NotFound", `namespaces "${namespace}" not found`, { name: namespace, kind: "namespaces" });
    }
    if (method === "POST") {
      const { name: wanted } = body.metadata;
      if (store.has(getKey(resource, namespace, wanted))) return refuse(409, "AlreadyExists", `${getQualifiedName(resource)} "${wanted}" already exists`, { name: wanted, group, kind: plural });
      return { code: 201, body: isDryRun ? body : show(create(resource, namespace, body, manager)) };
    }
    if (contentType === "application/apply-patch+yaml") {
      const merged = current === undefined ? body : applyMergePatch(current, body, { keepsNulls: true }) as FakeObject;
      if (isDryRun) return { code: 200, body: merged };
      return current === undefined
        ? { code: 201, body: show(create(resource, namespace, body, manager, "Apply")) }
        : { code: 200, body: show(update(resource, current, merged, manager, "Apply")) };
    }
    if (current === undefined) return refuseMissing();
    const isJsonPatch = contentType === "application/json-patch+json";
    const next = isJsonPatch ? applyJsonPatch(current, request.body as readonly JsonPatchStep[])
      : contentType === "application/merge-patch+json" ? applyMergePatch(current, request.body) : applyStrategicPatch(current, request.body);
    return { code: 200, body: isDryRun ? next : show(update(resource, current, next as FakeObject, isJsonPatch ? "" : manager)) };
  };

  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    const { pathname, searchParams } = new URL(incoming.url ?? "/", "http://localhost");
    const contentType = incoming.headers["content-type"] ?? "";
    const text = bytes.toString("utf8");
    const request: FakeRequest = {
      method: incoming.method ?? "GET", path: pathname, query: Object.fromEntries([...searchParams].sort()), headers: incoming.headers,
      body: bytes.length === 0 ? undefined : contentType.includes("json") || contentType.includes("yaml") ? JSON.parse(text) : options.decodeBody?.(bytes, contentType),
      text, code: 0,
    };
    requests.push(request);
    options.onRequest?.(request);
    const { code, body = "", contentType: type = "application/json", watch } = await answer(request, contentType);
    request.code = code;
    response.writeHead(code, { "content-type": type });
    if (watch === undefined) {
      response.end(typeof body === "string" ? body : JSON.stringify(body));
      return;
    }
    const { isVisible, show, resource, query, initial } = watch;
    const write = (event: string, object: unknown): void => void response.write(`${JSON.stringify({ type: event, object })}\n`);
    const since = Number(query.resourceVersion ?? 0);
    const sendsInitialEvents = query.sendInitialEvents === "true";
    for (const object of initial) if (sendsInitialEvents || Number(object.metadata.resourceVersion) > since) write("ADDED", object);
    if (sendsInitialEvents) {
      write("BOOKMARK", { apiVersion: getApiVersion(resource), kind: resource.kind, metadata: { resourceVersion: String(revision), annotations: { "k8s.io/initial-events-end": "true" } } });
    }
    const forward = (event: string, changed: Resource, object: FakeObject): void => {
      if (isVisible({ resource: changed, object })) write(event, show(object));
    };
    changes.on("change", forward);
    response.on("close", () => changes.off("change", forward));
    response.flushHeaders();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const find = (kind: string, namespace: string, name: string): StoredObject | undefined => [...store.values()].find(({ object }) =>
    object.kind === kind && (object.metadata.namespace ?? "") === namespace && object.metadata.name === name);
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    getObject: (kind, namespace, name) => find(kind, namespace, name)?.object,
    listObjects: () => [...store.values()].map(({ object }) => object),
    changeObject(kind, namespace, name, change) {
      const stored = find(kind, namespace, name);
      if (stored === undefined) throw new Error(`the fake cluster has no ${kind} ${namespace}/${name}`);
      const object = structuredClone(stored.object);
      change(object);
      save(stored.resource, object, "MODIFIED");
    },
    removeObject(kind, namespace, name) {
      const stored = find(kind, namespace, name);
      if (stored !== undefined) remove(stored.resource, stored.object);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

interface Answer {
  readonly code: number;
  readonly body?: unknown;
  readonly contentType?: string;
  readonly watch?: {
    readonly isVisible: (stored: StoredObject) => boolean;
    readonly show: (object: FakeObject) => FakeObject;
    readonly resource: Resource;
    readonly query: Readonly<Record<string, string>>;
    readonly initial: readonly FakeObject[];
  };
}

function refuse(code: number, reason: string, message: string, details?: JsonObject): Answer {
  return { code, body: { kind: "Status", apiVersion: "v1", metadata: {}, status: "Failure", message, reason, ...(details === undefined ? {} : { details }), code } };
}

const getTime = (): string => new Date().toISOString().replace(/\.\d+Z/u, "Z");

function readDefinition({ spec }: FakeObject): Resource[] {
  const { group, scope, names, versions } = spec as { group: string; scope: string; names: { plural: string; kind: string }; versions: { name: string }[] };
  return versions.map(({ name }) => ({ group, version: name, plural: names.plural, kind: names.kind, isNamespaced: scope !== "Cluster" }));
}

function addManager(object: FakeObject, manager: string, operation: string): void {
  const { managedFields = [], labels, annotations } = object.metadata;
  const { apiVersion, kind: _kind, metadata: _metadata, status: _status, ...content } = object;
  const listFields = (value: unknown): JsonObject => isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [`f:${name}`, listFields(item)])) : {};
  object.metadata.managedFields = [
    ...managedFields.filter((entry) => entry.manager !== manager || entry.operation !== operation),
    { manager, operation, apiVersion, time: getTime(), fieldsType: "FieldsV1", fieldsV1: listFields({ metadata: { ...(labels && { labels }), ...(annotations && { annotations }) }, ...content }) },
  ];
}

function getReadyStatus({ kind, metadata: { generation }, spec }: FakeObject): JsonObject | undefined {
  const { replicas = 1 } = (spec ?? {}) as { replicas?: number };
  const counts = { observedGeneration: generation, replicas, readyReplicas: replicas, updatedReplicas: replicas, availableReplicas: replicas };
  switch (kind) {
    case "Deployment": return { ...counts, conditions: [{ type: "Available", status: "True" }, { type: "Progressing", status: "True", reason: "NewReplicaSetAvailable" }] };
    case "StatefulSet": return { ...counts, currentReplicas: replicas, currentRevision: "r", updateRevision: "r" };
    case "Job": return { startTime: getTime(), succeeded: 1, completionTime: getTime(), conditions: [{ type: "Complete", status: "True" }] };
    case "Pod": return { phase: "Succeeded", conditions: [{ type: "Ready", status: "True" }] };
    case "PersistentVolumeClaim": return { phase: "Bound" };
    case "Namespace": return { phase: "Active" };
    case "CustomResourceDefinition": return { conditions: [{ type: "NamesAccepted", status: "True" }, { type: "Established", status: "True" }] };
    default: return undefined;
  }
}

function matchesSelectors({ metadata }: FakeObject, { labelSelector = "", fieldSelector = "" }: Readonly<Record<string, string>>): boolean {
  return parseLabelSelector(labelSelector)(metadata.labels ?? {}) && fieldSelector.split(",").filter(Boolean).every((part) => {
    const [field = "", value] = part.split(/==?/u);
    return String(metadata[field.replace("metadata.", "")]) === value;
  });
}

interface KnownCluster {
  readonly version: string;
  readonly resources: readonly Resource[];
  readonly staleVersions: readonly string[];
}

/** Answers the requests that find out what the cluster can do. */
function describeCluster(path: string, accept: string, aggregated: boolean, { version, resources, staleVersions }: KnownCluster): Answer | undefined {
  const [major = "", minor = ""] = version.slice(1).split(".");
  const groups = [...new Set(resources.map(({ group }) => group).filter(Boolean))];
  const getVersions = (group: string): string[] => [...new Set(resources.filter((resource) => resource.group === group).map((resource) => resource.version))];
  if (path === "/version") return { code: 200, body: { major, minor, gitVersion: version, goVersion: "go1.26.0", platform: "linux/amd64" } };
  if ((path === "/api" || path === "/apis") && aggregated && accept.includes("apidiscovery")) {
    const items = (path === "/api" ? [""] : groups).map((group) => ({
      metadata: { name: group || undefined, creationTimestamp: null },
      versions: getVersions(group).map((name) => {
        const isStale = staleVersions.includes(`${group}/${name}`);
        const list = resources.filter((resource) => !isStale && resource.group === group && resource.version === name);
        return {
          version: name,
          freshness: isStale ? "Stale" : "Current",
          resources: list.map(({ plural, kind, isNamespaced }) => ({
            resource: plural, responseKind: { group: "", version: "", kind }, scope: isNamespaced ? "Namespaced" : "Cluster", singularResource: kind.toLowerCase(), verbs,
            subresources: [{ subresource: "status", responseKind: { group: "", version: "", kind }, verbs: ["get"] }],
          })),
        };
      }),
    }));
    return { code: 200, contentType: "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList", body: { kind: "APIGroupDiscoveryList", apiVersion: "apidiscovery.k8s.io/v2", metadata: {}, items } };
  }
  if (path === "/api") return { code: 200, body: { kind: "APIVersions", versions: ["v1"], serverAddressByClientCIDRs: [] } };
  if (path === "/apis") {
    const list = groups.map((name) => {
      const versions = getVersions(name).map((groupVersion) => ({ groupVersion: `${name}/${groupVersion}`, version: groupVersion }));
      return { name, versions, preferredVersion: versions[0] };
    });
    return { code: 200, body: { kind: "APIGroupList", apiVersion: "v1", groups: list } };
  }
  // Helm looks here for the parameter that makes the cluster check fields. An empty message is a valid old description.
  if (path === "/openapi/v2") return { code: 200, contentType: "application/com.github.proto-openapi.spec.v2.v1.0+protobuf" };
  if (path === "/openapi/v3") {
    const paths = resources.map(({ group, version: name }) => group === "" ? `api/${name}` : `apis/${group}/${name}`);
    return { code: 200, body: { paths: Object.fromEntries(paths.map((name) => [name, { serverRelativeURL: `/openapi/v3/${name}?hash=1` }])) } };
  }
  const [, isOpenApi, group = "", apiVersion] = /^(\/openapi\/v3)?\/(?:api|apis\/([^/]+))\/([^/]+)$/u.exec(path) ?? [];
  if (apiVersion === undefined) return undefined;
  const found = resources.filter((resource) => resource.group === group && resource.version === apiVersion);
  if (found.length === 0) return refuse(404, "NotFound", "the server could not find the requested resource");
  if (isOpenApi === undefined) {
    const list = found.map(({ plural, kind, isNamespaced }) => ({ name: plural, singularName: kind.toLowerCase(), namespaced: isNamespaced, kind, verbs }));
    return { code: 200, body: { kind: "APIResourceList", apiVersion: "v1", groupVersion: found[0] && getApiVersion(found[0]), resources: list } };
  }
  const parameters = ["dryRun", "fieldManager", "fieldValidation", "force"].map((name) => ({ name, in: "query", schema: { type: "string" } }));
  const paths = found.map(({ plural, kind, isNamespaced }) => [`${path.replace("/openapi/v3", "")}/${isNamespaced ? "namespaces/{namespace}/" : ""}${plural}/{name}`, {
    patch: { parameters, "x-kubernetes-action": "patch", "x-kubernetes-group-version-kind": { group, version: apiVersion, kind }, responses: { 200: { description: "OK" } } },
  }]);
  const schemas = found.map(({ kind }) => [kind, { type: "object", "x-kubernetes-group-version-kind": [{ group, version: apiVersion, kind }] }]);
  return { code: 200, body: { openapi: "3.0.0", info: { title: "Kubernetes", version }, paths: Object.fromEntries(paths), components: { schemas: Object.fromEntries(schemas) } } };
}

/** Shows objects like kubectl does, with other columns for some kinds. */
function getTable({ kind }: Resource, objects: readonly FakeObject[]): JsonObject {
  const kinds: Readonly<Record<string, readonly [string, (object: FakeObject) => unknown][]>> = {
    Pod: [["Ready", () => "1/1"], ["Status", ({ status }) => isObject(status) ? status.phase : ""], ["Restarts", () => 0]],
    Deployment: [["Ready", ({ spec }) => `1/${String((spec as JsonObject).replicas ?? 1)}`], ["Up-to-date", () => 1], ["Available", () => 1]],
    ConfigMap: [["Data", ({ data }) => Object.keys(data ?? {}).length]],
  };
  const columns = kinds[kind] ?? [];
  const names = ["Name", ...columns.map(([name]) => name), "Age"];
  return {
    kind: "Table", apiVersion: "meta.k8s.io/v1", metadata: { resourceVersion: "1" },
    columnDefinitions: names.map((name) => ({ name, type: "string", format: name === "Name" ? "name" : "", description: "", priority: 0 })),
    rows: objects.map((object) => ({ cells: [object.metadata.name, ...columns.map(([, getCell]) => getCell(object)), "5s"], object })),
  };
}

function applyMergePatch(live: unknown, patch: unknown, { keepsNulls = false } = {}): unknown {
  if (!isObject(patch)) return patch;
  const result: JsonObject = isObject(live) ? { ...live } : {};
  for (const [name, value] of Object.entries(patch)) {
    if (value === null && !keepsNulls) delete result[name];
    else result[name] = applyMergePatch(result[name], value, { keepsNulls });
  }
  return result;
}

interface JsonPatchStep {
  readonly op: string;
  readonly path: string;
  readonly value?: unknown;
}

function applyJsonPatch(live: FakeObject, steps: readonly JsonPatchStep[]): unknown {
  const result = structuredClone(live);
  for (const { op, path, value } of steps) {
    const names = path.split("/").slice(1).map((name) => name.replaceAll("~1", "/").replaceAll("~0", "~"));
    const last = names.pop() ?? "";
    let target: JsonObject = result;
    for (const name of names) target = target[name] as JsonObject;
    if (op === "remove") delete target[last];
    else if (op !== "test") target[last] = value;
  }
  return result;
}

const mergeKeys = ["name", "containerPort", "port", "mountPath", "key"];

/** Applies a strategic merge patch without knowing the schema: lists of objects are merged by the first key that all of them have. */
function applyStrategicPatch(live: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const { $patch: directive, $retainKeys: retained, ...changes } = patch;
  if (directive === "replace") return changes;
  let result: JsonObject = isObject(live) ? { ...live } : {};
  if (Array.isArray(retained)) result = Object.fromEntries(Object.entries(result).filter(([name]) => retained.includes(name)));
  for (const [name, value] of Object.entries(changes)) {
    const [, removedFrom] = /^\$deleteFromPrimitiveList\/(.*)$/u.exec(name) ?? [];
    if (removedFrom !== undefined) result[removedFrom] = (result[removedFrom] as unknown[] ?? []).filter((item) => !(value as unknown[]).includes(item));
    if (name.startsWith("$")) continue;
    if (value === null) delete result[name];
    else result[name] = Array.isArray(value) ? mergeLists(result[name], value) : applyStrategicPatch(result[name], value);
  }
  return result;
}

function mergeLists(live: unknown, patch: readonly unknown[]): unknown {
  const key = mergeKeys.find((name) => patch.every((item) => isObject(item) && name in item));
  if (!Array.isArray(live) || key === undefined || patch.length === 0) return patch;
  const result = [...live as JsonObject[]];
  for (const item of patch as JsonObject[]) {
    const index = result.findIndex((candidate) => candidate[key] === item[key]);
    if (item.$patch === "delete") result.splice(index, index === -1 ? 0 : 1);
    else if (index === -1) result.push(item);
    else result[index] = applyStrategicPatch(result[index], item) as JsonObject;
  }
  return result;
}
