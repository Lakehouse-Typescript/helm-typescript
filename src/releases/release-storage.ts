import { getHelmEnvironment } from "../cli/environment.js";
import { ReleaseNotFoundError } from "../error-definitions.js";
import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { HelmLog, type HelmLogOptions } from "../helm-log.js";
import { getKubernetesClient, isAlreadyExists, isNotFound, type KubernetesClientOptions } from "../kubernetes/kubernetes-http.js";
import { isRecord } from "../record.js";
import {
  createStorageLabels,
  decodeReleaseRecord,
  encodeHelmReleaseRecord,
  helmReleaseStorageKey,
  withChartFields,
  type HelmReleaseStorageRecord,
  type HelmStoredRelease,
} from "./release-record.js";

export { encodeHelmReleaseRecord, helmReleaseStorageKey } from "./release-record.js";
export type { HelmReleaseStorageRecord, HelmStoredRelease, HelmStoredReleaseChart, HelmStoredReleaseHook } from "./release-record.js";

/** Where a cluster is, which releases are meant, and who gets the messages. */
export interface HelmReleaseStorageOptions extends KubernetesClientOptions, HelmLogOptions {
  /** Receives the output of hooks that asked for it with the annotation "helm.sh/hook-output-log-policy". */
  readonly onHookLog?: (message: string) => void;
  readonly selector?: string;
  readonly allNamespaces?: boolean;
}

export type ReleaseLabels = Readonly<Record<string, string>>;

export interface ReleaseStorage {
  list(options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]>;
  /** Returns the releases that have all of these labels. Without this method, Helm picks them from the whole list. */
  query?(labels: ReleaseLabels, options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]>;
  /** Returns one revision, or undefined. Without this method, Helm looks for it in the whole list. */
  get?(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<HelmStoredRelease | undefined>;
}

export interface WritableReleaseStorage extends ReleaseStorage {
  create(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void>;
  update(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void>;
  delete(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<void>;
}

/** Keeps releases in one kind of place. An empty namespace stands for all of them. */
export interface StorageDriver {
  query(labels: ReleaseLabels, namespace: string, options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]>;
  get(key: string, namespace: string, options: HelmReleaseStorageOptions): Promise<HelmStoredRelease | undefined>;
  create(release: HelmReleaseStorageRecord, namespace: string, options: HelmReleaseStorageOptions): Promise<void>;
  update(release: HelmReleaseStorageRecord, namespace: string, options: HelmReleaseStorageOptions): Promise<void>;
  delete(key: string, namespace: string, options: HelmReleaseStorageOptions): Promise<void>;
  close?(): Promise<void>;
}

/** Keeps releases where Helm does. The variable HELM_DRIVER selects Secrets, ConfigMaps, a database or this process. */
export class KubernetesReleaseStorage implements WritableReleaseStorage {
  private driver: { readonly name: string; readonly instance: Promise<StorageDriver> } | undefined;

  constructor(private readonly configuredDriver?: string) {}

  async list(options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]> {
    return (await this.getDriver()).query({}, readNamespace(options), options);
  }

  async query(labels: ReleaseLabels, options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]> {
    return (await this.getDriver()).query(labels, readNamespace(options), options);
  }

  async get(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<HelmStoredRelease | undefined> {
    return (await this.getDriver()).get(helmReleaseStorageKey(releaseName, revision), readNamespace(options), options);
  }

  async create(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void> {
    await (await this.getDriver()).create(release, options.namespace ?? (release.namespace || readNamespace(options)), options);
  }

  async update(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void> {
    await (await this.getDriver()).update(release, options.namespace ?? (release.namespace || readNamespace(options)), options);
  }

  async delete(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<void> {
    await (await this.getDriver()).delete(helmReleaseStorageKey(releaseName, revision), readNamespace(options), options);
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** Ends the connection to a database. */
  async close(): Promise<void> {
    const { driver } = this;
    this.driver = undefined;
    await (await driver?.instance)?.close?.();
  }

  private getDriver(): Promise<StorageDriver> {
    const name = this.configuredDriver ?? process.env.HELM_DRIVER ?? "";
    if (this.driver?.name !== name) this.driver = { name, instance: createDriver(name) };
    return this.driver.instance;
  }
}

function readNamespace(options: HelmReleaseStorageOptions): string {
  if (options.allNamespaces) return "";
  return options.namespace ?? (getHelmEnvironment(options).HELM_NAMESPACE || "default");
}

async function createDriver(name: string): Promise<StorageDriver> {
  switch (name) {
    case "": case "secret": case "secrets": return new ObjectDriver("Secret");
    case "configmap": case "configmaps": return new ObjectDriver("ConfigMap");
    case "memory": return new MemoryDriver();
    case "sql": {
      const { SqlDriver } = await import("./release-storage-sql.js");
      return new SqlDriver();
    }
    default: throw new Error(`unknown driver ${quoteGoString(name)}`);
  }
}

/** Keeps each release in a Secret or ConfigMap. */
class ObjectDriver implements StorageDriver {
  constructor(private readonly kind: "Secret" | "ConfigMap") {}

  async query(labels: ReleaseLabels, namespace: string, options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]> {
    const labelSelector = Object.entries({ ...labels, owner: "helm" }).map(([name, value]) => `${name}=${value}`).sort().join(",");
    const failure = Object.keys(labels).length === 0 ? "list: failed to list" : "query: failed to query with labels";
    let body: unknown;
    try {
      ({ body } = await getKubernetesClient(options).request({ path: this.getPath(namespace), query: { labelSelector }, ...readSignal(options) }));
    } catch (error) {
      throw new Error(`${failure}: ${errorMessage(error)}`, { cause: error });
    }
    const items = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord) : [];
    const log = new HelmLog(options);
    return items.flatMap((item) => {
      try {
        return [this.decode(item, namespace)];
      } catch (error) {
        const { name = "" } = readMetadata(item);
        log.debug(Object.keys(labels).length === 0 ? "list failed to decode release" : "failed to decode release", ["key", name], ["error", errorMessage(error)]);
        return [];
      }
    });
  }

  async get(key: string, namespace: string, options: HelmReleaseStorageOptions): Promise<HelmStoredRelease | undefined> {
    let body: unknown;
    try {
      ({ body } = await getKubernetesClient(options).request({ path: this.getPath(namespace, key), ...readSignal(options) }));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw new Error(`get: failed to get ${quoteGoString(key)}: ${errorMessage(error)}`, { cause: error });
    }
    try {
      return this.decode(isRecord(body) ? body : {}, namespace);
    } catch (error) {
      throw new Error(`get: failed to decode data ${quoteGoString(key)}: ${errorMessage(error)}`, { cause: error });
    }
  }

  async create(release: HelmReleaseStorageRecord, namespace: string, options: HelmReleaseStorageOptions): Promise<void> {
    const body = this.createObject(release, "createdAt");
    try {
      await getKubernetesClient(options).request({ method: "POST", path: this.getPath(namespace), body, ...readSignal(options) });
    } catch (error) {
      if (isAlreadyExists(error)) throw new Error("release: already exists", { cause: error });
      throw new Error(`create: failed to create: ${errorMessage(error)}`, { cause: error });
    }
  }

  async update(release: HelmReleaseStorageRecord, namespace: string, options: HelmReleaseStorageOptions): Promise<void> {
    const body = this.createObject(release, "modifiedAt");
    try {
      await getKubernetesClient(options).request({ method: "PUT", path: this.getPath(namespace, body.metadata.name), body, ...readSignal(options) });
    } catch (error) {
      throw new Error(`update: failed to update: ${errorMessage(error)}`, { cause: error });
    }
  }

  async delete(key: string, namespace: string, options: HelmReleaseStorageOptions): Promise<void> {
    try {
      await getKubernetesClient(options).request({ method: "DELETE", path: this.getPath(namespace, key), ...readSignal(options) });
    } catch (error) {
      throw isNotFound(error) ? new ReleaseNotFoundError() : error;
    }
  }

  private decode(object: Readonly<Record<string, unknown>>, namespace: string): HelmStoredRelease {
    const { namespace: ownNamespace = namespace, labels = {} } = readMetadata(object);
    const content = isRecord(object.data) && typeof object.data.release === "string" ? object.data.release : "";
    const release = decodeReleaseRecord(this.kind === "Secret" ? Buffer.from(content, "base64").toString("latin1") : content);
    return { ...release, namespace: release.namespace || ownNamespace, labels };
  }

  private getPath(namespace: string, name?: string): string {
    const resource = this.kind === "Secret" ? "secrets" : "configmaps";
    return `/api/v1${namespace === "" ? "" : `/namespaces/${namespace}`}/${resource}${name === undefined ? "" : `/${name}`}`;
  }

  private createObject(release: HelmReleaseStorageRecord, timeLabel: "createdAt" | "modifiedAt") {
    const isSecret = this.kind === "Secret";
    const text = encodeHelmReleaseRecord(release);
    return {
      apiVersion: "v1",
      kind: this.kind,
      metadata: { name: helmReleaseStorageKey(release.name, release.revision), labels: createStorageLabels(release, timeLabel) },
      ...(isSecret ? { type: "helm.sh/release.v1" } : {}),
      data: { release: isSecret ? Buffer.from(text).toString("base64") : text },
    };
  }
}

function readMetadata({ metadata }: Readonly<Record<string, unknown>>): { readonly name?: string; readonly namespace?: string; readonly labels?: ReleaseLabels } {
  return isRecord(metadata) ? metadata : {};
}

function readSignal({ signal }: HelmReleaseStorageOptions): { readonly signal?: AbortSignal } {
  return signal === undefined ? {} : { signal };
}

/** Forgets the releases when the process ends. */
class MemoryDriver implements StorageDriver {
  private readonly releases = new Map<string, { readonly namespace: string; readonly release: HelmStoredRelease }>();

  async query(labels: ReleaseLabels, namespace: string): Promise<readonly HelmStoredRelease[]> {
    return [...this.releases.values()]
      .filter((entry) => (namespace === "" || entry.namespace === namespace) && Object.entries(labels).every(([name, value]) => entry.release.labels[name] === value))
      .map(({ release }) => release);
  }

  async get(key: string, namespace: string): Promise<HelmStoredRelease | undefined> {
    return this.releases.get(`${namespace}/${key}`)?.release;
  }

  async create(release: HelmReleaseStorageRecord, namespace: string): Promise<void> {
    const key = getMemoryKey(release, namespace);
    if (this.releases.has(key)) throw new Error("release: already exists");
    this.releases.set(key, { namespace, release: copyRelease(release, "createdAt") });
  }

  async update(release: HelmReleaseStorageRecord, namespace: string): Promise<void> {
    const key = getMemoryKey(release, namespace);
    if (!this.releases.has(key)) throw new ReleaseNotFoundError();
    this.releases.set(key, { namespace, release: copyRelease(release, "modifiedAt") });
  }

  async delete(key: string, namespace: string): Promise<void> {
    if (!this.releases.delete(`${namespace}/${key}`)) throw new ReleaseNotFoundError();
  }
}

const getMemoryKey = ({ name, revision }: HelmReleaseStorageRecord, namespace: string): string => `${namespace}/${helmReleaseStorageKey(name, revision)}`;

function copyRelease(release: HelmReleaseStorageRecord, timeLabel: "createdAt" | "modifiedAt"): HelmStoredRelease {
  const { chart, resources: _resources, hooks, ...fields } = release;
  return withChartFields({
    ...fields,
    ...(hooks === undefined ? {} : { hooks: structuredClone(hooks) as NonNullable<HelmStoredRelease["hooks"]> }),
    labels: createStorageLabels(release, timeLabel),
  }, chart);
}

export async function listHelmReleases(options: HelmReleaseStorageOptions = {}): Promise<readonly HelmStoredRelease[]> {
  return new KubernetesReleaseStorage().list(options);
}
