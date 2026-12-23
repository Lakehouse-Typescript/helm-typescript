import { isRecord } from "./record.js";
import { getServers } from "node:dns";
import { existsSync } from "node:fs";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { ApisApi, CoreApi, CoreV1Api, KubernetesObjectApi, KubeConfig, Observable, ResponseContext, VersionApi, type RequestContext } from "@kubernetes/client-node";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { request as undiciRequest } from "undici";
import { getHelmEnvironment } from "./environment.js";
import { parseGoFloat32 } from "./go-float.js";
import { getKubernetesRequestRateLimiter, type KubernetesRequestRateLimiter } from "./kubernetes-rate-limiter.js";
import { kubernetesErrorMessage } from "./kubernetes-errors.js";
import { parseYamlDocument, type Values } from "./yaml.js";

interface KubernetesExecPluginFailure {
  readonly command: string;
  readonly stderr: string;
  readonly stdout?: string;
  readonly exitCode?: number;
  readonly signal?: NodeJS.Signals;
  readonly spawnErrorCode?: string;
}

interface KubernetesExecPluginChild {
  stdout?: Readable | null;
  readonly stderr?: Readable | null;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface KubernetesExecPluginAuth {
  execFn?: (...arguments_: unknown[]) => KubernetesExecPluginChild;
}

const kubernetesExecPluginFailures = new WeakMap<KubeConfig, KubernetesExecPluginFailure>();

export interface HelmStoredReleaseChart extends Readonly<Record<string, unknown>> {
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly values: Values;
  readonly dependencies: readonly HelmStoredReleaseChart[];
}

export interface HelmStoredReleaseHook extends Readonly<Record<string, unknown>> {
  readonly path: string;
  readonly manifest: string;
}

export interface HelmStoredRelease {
  readonly name: string;
  readonly namespace: string;
  readonly revision: number;
  readonly status: string;
  readonly statusMissing?: boolean;
  readonly firstDeployed?: string;
  readonly lastDeployed?: string;
  readonly deleted?: string;
  readonly chartName?: string;
  readonly chartVersion?: string;
  readonly appVersion?: string;
  readonly description?: string;
  readonly rollbackRevision?: number;
  readonly chart?: HelmStoredReleaseChart;
  readonly config?: Values;
  readonly manifest?: string;
  readonly notes?: string;
  readonly hooks?: readonly HelmStoredReleaseHook[];
  readonly applyMethod?: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface HelmReleaseStorageRecord {
  readonly name: string;
  readonly namespace: string;
  readonly revision: number;
  readonly status: string;
  readonly firstDeployed?: string;
  readonly lastDeployed?: string;
  readonly deleted?: string;
  readonly description?: string;
  readonly rollbackRevision?: number;
  readonly chart?: unknown;
  readonly config?: Values;
  readonly manifest?: string;
  readonly notes?: string;
  readonly resources?: Readonly<Record<string, readonly unknown[]>>;
  readonly hooks?: readonly unknown[];
  readonly applyMethod?: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface HelmReleaseStorageOptions {
  readonly signal?: AbortSignal;
  readonly onHookLog?: (message: string) => void;
  readonly namespace?: string;
  readonly selector?: string;
  readonly kubeConfig?: string;
  readonly kubeContext?: string;
  readonly kubeApiServer?: string;
  readonly kubeToken?: string;
  readonly kubeAsUser?: string;
  readonly kubeAsGroups?: readonly string[];
  readonly kubeCaFile?: string;
  readonly kubeInsecureSkipTlsVerify?: boolean;
  readonly kubeTlsServerName?: string;
  readonly qps?: number;
  readonly burstLimit?: number;
  readonly allNamespaces?: boolean;
}

export interface ReleaseStorage {
  list(options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]>;
}

export interface WritableReleaseStorage extends ReleaseStorage {
  create(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void>;
  update(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void>;
  delete(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<void>;
}

export class KubernetesReleaseStorage implements WritableReleaseStorage {
  private readonly memoryReleases = new Map<string, HelmReleaseStorageRecord>();
  private sqlClient: Sql | undefined;
  private sqlSchemaPromise: Promise<void> | undefined;

  constructor(private readonly configuredDriver?: string) {}

  async list(options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]> {
    const driver = this.configuredDriver ?? process.env.HELM_DRIVER ?? "";
    if (driver === "memory") {
      const namespace = options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default";
      return [...this.memoryReleases.values()]
        .filter((release) => options.allNamespaces || release.namespace === namespace)
        .map(toStoredRelease);
    }
    if (driver === "sql") return this.listSql(options);
    if (driver !== "" && driver !== "secret" && driver !== "secrets" && driver !== "configmap") {
      throw new Error(`release storage driver ${JSON.stringify(driver)} is not supported`);
    }

    const kubeConfig = createHelmKubeConfig(options);
    const api = kubeConfig.makeApiClient(CoreV1Api);
    const impersonateGroups = getHelmKubeGroups(options);
    let apiErrorMessage: string | undefined;
    installHelmKubeTransport(api, {
      groups: impersonateGroups,
      ...getHelmKubeRateLimitOptions(options),
      onErrorResponse: (_requestUrl, _statusCode, body) => {
        apiErrorMessage = kubernetesStatusMessage(body);
      },
    });
    const environment = getHelmEnvironment(options);
    const labelSelector = "owner=helm";
    const configMapStorage = driver === "configmap";
    try {
      const storedObjects = configMapStorage
        ? options.allNamespaces
          ? await api.listConfigMapForAllNamespaces({ labelSelector })
          : await api.listNamespacedConfigMap({ namespace: options.namespace ?? environment.HELM_NAMESPACE ?? "default", labelSelector })
        : options.allNamespaces
          ? await api.listSecretForAllNamespaces({ labelSelector })
          : await api.listNamespacedSecret({ namespace: options.namespace ?? environment.HELM_NAMESPACE ?? "default", labelSelector });
      return storedObjects.items.flatMap((storedObject) => {
        try {
          const stored = decodeHelmStoredRelease(storedObject.data?.release, !configMapStorage);
          if (!stored) return [];
          return [{
            ...stored,
            namespace: stored.namespace || storedObject.metadata?.namespace || options.namespace || "default",
            labels: storedObject.metadata?.labels ?? {},
          }];
        } catch {
          return [];
        }
      });
    } catch (error) {
      const reason = apiErrorMessage ?? errorMessage(error);
      throw new Error(`list: failed to list: ${reason}`, { cause: error });
    }
  }

  async create(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void> {
    const driver = this.getDriver();
    const key = helmReleaseStorageKey(release.name, release.revision);
    if (driver === "memory") {
      const memoryKey = `${release.namespace}/${key}`;
      if (this.memoryReleases.has(memoryKey)) throw new Error(`create: failed to create: release ${JSON.stringify(key)} already exists`);
      this.memoryReleases.set(memoryKey, { ...release, labels: createReleaseLabels(release, "create") });
      return;
    }
    if (driver === "sql") return this.createSql(release);

    const namespace = storageNamespace(options, release.namespace);
    const kubeConfig = createHelmKubeConfig(options);
    const api = kubeConfig.makeApiClient(CoreV1Api);
    installStorageTransport(api, options);
    const storageObject = createStorageObject(release, "create", driver);
    try {
      if (driver === "configmap") {
        await api.createNamespacedConfigMap({ namespace, body: storageObject });
      } else {
        await api.createNamespacedSecret({ namespace, body: storageObject });
      }
    } catch (error) {
      throw new Error(`create: failed to create: ${errorMessage(error)}`, { cause: error });
    }
  }

  async update(release: HelmReleaseStorageRecord, options: HelmReleaseStorageOptions): Promise<void> {
    const driver = this.getDriver();
    const key = helmReleaseStorageKey(release.name, release.revision);
    if (driver === "memory") {
      this.memoryReleases.set(`${release.namespace}/${key}`, { ...release, labels: createReleaseLabels(release, "update") });
      return;
    }
    if (driver === "sql") return this.updateSql(release);

    const namespace = storageNamespace(options, release.namespace);
    const kubeConfig = createHelmKubeConfig(options);
    const api = kubeConfig.makeApiClient(CoreV1Api);
    installStorageTransport(api, options);
    const storageObject = createStorageObject(release, "update", driver);
    try {
      if (driver === "configmap") {
        await api.replaceNamespacedConfigMap({ name: key, namespace, body: storageObject });
      } else {
        await api.replaceNamespacedSecret({ name: key, namespace, body: storageObject });
      }
    } catch (error) {
      throw new Error(`update: failed to update: ${errorMessage(error)}`, { cause: error });
    }
  }

  async delete(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<void> {
    const driver = this.getDriver();
    const key = helmReleaseStorageKey(releaseName, revision);
    if (driver === "memory") {
      const namespace = options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default";
      this.memoryReleases.delete(`${namespace}/${key}`);
      return;
    }
    if (driver === "sql") return this.deleteSql(releaseName, revision, options);

    const namespace = storageNamespace(options, options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default");
    const kubeConfig = createHelmKubeConfig(options);
    const api = kubeConfig.makeApiClient(CoreV1Api);
    installStorageTransport(api, options);
    try {
      if (driver === "configmap") await api.deleteNamespacedConfigMap({ name: key, namespace });
      else await api.deleteNamespacedSecret({ name: key, namespace });
    } catch (error) {
      throw new Error(`delete: failed to delete: ${errorMessage(error)}`, { cause: error });
    }
  }

  private getDriver(): string {
    const driver = this.configuredDriver ?? process.env.HELM_DRIVER ?? "";
    if (driver !== "" && driver !== "secret" && driver !== "secrets" && driver !== "configmap" && driver !== "memory" && driver !== "sql") {
      throw new Error(`release storage driver ${JSON.stringify(driver)} is not supported`);
    }
    return driver;
  }

  async close(): Promise<void> {
    const client = this.sqlClient;
    this.sqlClient = undefined;
    this.sqlSchemaPromise = undefined;
    if (client) await client.end({ timeout: 5 });
  }

  private async listSql(options: HelmReleaseStorageOptions): Promise<readonly HelmStoredRelease[]> {
    const client = await this.getSqlClient();
    const namespace = options.allNamespaces ? "" : options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default";
    const rows = namespace === ""
      ? await client`SELECT key, namespace, body FROM releases_v1 WHERE owner = 'helm'`
      : await client`SELECT key, namespace, body FROM releases_v1 WHERE owner = 'helm' AND namespace = ${namespace}`;
    if (rows.length === 0) return [];

    const labelRows = namespace === ""
      ? await client`SELECT releaseKey AS release_key, releaseNamespace AS release_namespace, key, value FROM custom_labels_v1`
      : await client`SELECT releaseKey AS release_key, releaseNamespace AS release_namespace, key, value FROM custom_labels_v1 WHERE releaseNamespace = ${namespace}`;
    const customLabels = new Map<string, Record<string, string>>();
    for (const label of labelRows) {
      const releaseKey = `${String(label.release_namespace)}\u0000${String(label.release_key)}`;
      const labels = customLabels.get(releaseKey) ?? {};
      const labelName = String(label.key);
      if (!SQL_SYSTEM_LABELS.has(labelName)) {
        Object.defineProperty(labels, labelName, { value: String(label.value), writable: true, enumerable: true, configurable: true });
      }
      customLabels.set(releaseKey, labels);
    }

    return rows.flatMap((row) => {
      try {
        const stored = decodeHelmStoredRelease(String(row.body), false);
        if (!stored) return [];
        const recordNamespace = String(row.namespace);
        const labels = customLabels.get(`${recordNamespace}\u0000${String(row.key)}`) ?? {};
        return [{
          ...stored,
          namespace: stored.namespace || recordNamespace,
          labels: {
            ...labels,
            name: stored.name,
            owner: "helm",
            status: stored.status,
            version: String(stored.revision),
          },
        }];
      } catch {
        return [];
      }
    });
  }

  private async createSql(release: HelmReleaseStorageRecord): Promise<void> {
    const client = await this.getSqlClient();
    const normalizedRelease = release.namespace === "" ? { ...release, namespace: "default" } : release;
    const namespace = normalizedRelease.namespace;
    const key = helmReleaseStorageKey(normalizedRelease.name, normalizedRelease.revision);
    const body = encodeHelmReleaseRecord(normalizedRelease);
    const labels = createReleaseLabels(normalizedRelease, "create");
    const createdAt = Number(labels.createdAt);
    try {
      await client.begin(async (transaction) => {
        await transaction`INSERT INTO releases_v1 (key, type, body, name, namespace, version, status, owner, createdAt)
          VALUES (${key}, 'helm.sh/release.v1', ${body}, ${normalizedRelease.name}, ${namespace}, ${normalizedRelease.revision}, ${normalizedRelease.status}, 'helm', ${createdAt})`;
        await insertSqlCustomLabels(transaction, key, namespace, labels);
      });
    } catch (error) {
      const reason = isPostgresUniqueViolation(error)
        ? `release ${JSON.stringify(key)} already exists`
        : errorMessage(error);
      throw new Error(`create: failed to create: ${reason}`, { cause: error });
    }
  }

  private async updateSql(release: HelmReleaseStorageRecord): Promise<void> {
    const client = await this.getSqlClient();
    const normalizedRelease = release.namespace === "" ? { ...release, namespace: "default" } : release;
    const namespace = normalizedRelease.namespace;
    const key = helmReleaseStorageKey(normalizedRelease.name, normalizedRelease.revision);
    const body = encodeHelmReleaseRecord(normalizedRelease);
    const labels = createReleaseLabels(normalizedRelease, "update");
    const modifiedAt = Number(labels.modifiedAt);
    try {
      await client.begin(async (transaction) => {
        const result = await transaction`UPDATE releases_v1
          SET body = ${body}, name = ${normalizedRelease.name}, version = ${normalizedRelease.revision},
            status = ${normalizedRelease.status}, owner = 'helm', modifiedAt = ${modifiedAt}
          WHERE key = ${key} AND namespace = ${namespace}`;
        if (result.count === 0) throw new Error(`release ${JSON.stringify(key)} does not exist`);
        await transaction`DELETE FROM custom_labels_v1 WHERE releaseKey = ${key} AND releaseNamespace = ${namespace}`;
        await insertSqlCustomLabels(transaction, key, namespace, labels);
      });
    } catch (error) {
      throw new Error(`update: failed to update: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async deleteSql(releaseName: string, revision: number, options: HelmReleaseStorageOptions): Promise<void> {
    const client = await this.getSqlClient();
    const namespace = options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default";
    const key = helmReleaseStorageKey(releaseName, revision);
    try {
      await client.begin(async (transaction) => {
        const rows = await transaction`SELECT body FROM releases_v1 WHERE key = ${key} AND namespace = ${namespace} FOR UPDATE`;
        if (rows.length === 0) throw new Error(`release ${JSON.stringify(key)} does not exist`);
        await transaction`DELETE FROM custom_labels_v1 WHERE releaseKey = ${key} AND releaseNamespace = ${namespace}`;
        await transaction`DELETE FROM releases_v1 WHERE key = ${key} AND namespace = ${namespace}`;
      });
    } catch (error) {
      throw new Error(`delete: failed to delete: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async getSqlClient(): Promise<Sql> {
    const connectionString = process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
    if (!connectionString) throw new Error("SQL release storage requires HELM_DRIVER_SQL_CONNECTION_STRING");
    if (!this.sqlClient) {
      this.sqlClient = postgres(connectionString, {
        max: 1,
        idle_timeout: 5,
        connect_timeout: 30,
        prepare: false,
        unref_sockets: true,
        onnotice: () => undefined,
      });
    }
    if (!this.sqlSchemaPromise) {
      const client = this.sqlClient;
      const schemaPromise = ensureSqlReleaseStorageSchema(client).catch((error: unknown) => {
        if (this.sqlSchemaPromise === schemaPromise) this.sqlSchemaPromise = undefined;
        throw error;
      });
      this.sqlSchemaPromise = schemaPromise;
    }
    await this.sqlSchemaPromise;
    return this.sqlClient;
  }
}

const SQL_SYSTEM_LABELS = new Set(["modifiedAt", "createdAt", "version", "status", "owner", "name"]);

async function ensureSqlReleaseStorageSchema(client: Sql): Promise<void> {
  await client.begin(async (transaction) => {
    await transaction`CREATE TABLE IF NOT EXISTS gorp_migrations (
      id VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMP WITH TIME ZONE NOT NULL
    )`;
    await transaction`CREATE TABLE IF NOT EXISTS releases_v1 (
      key VARCHAR(90),
      type VARCHAR(64) NOT NULL,
      body TEXT NOT NULL,
      name VARCHAR(64) NOT NULL,
      namespace VARCHAR(64) NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      owner TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      modifiedAt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key, namespace)
    )`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_key_namespace_idx ON releases_v1 (key, namespace)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_version_idx ON releases_v1 (version)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_status_idx ON releases_v1 (status)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_owner_idx ON releases_v1 (owner)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_created_at_idx ON releases_v1 (createdAt)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_modified_at_idx ON releases_v1 (modifiedAt)`;
    await transaction`GRANT ALL ON TABLE releases_v1 TO PUBLIC`;
    await transaction`ALTER TABLE releases_v1 ENABLE ROW LEVEL SECURITY`;
    await transaction`CREATE TABLE IF NOT EXISTS custom_labels_v1 (
      releaseKey VARCHAR(128),
      releaseNamespace VARCHAR(67),
      key VARCHAR(316),
      value VARCHAR(63)
    )`;
    await transaction`ALTER TABLE custom_labels_v1 ALTER COLUMN releaseKey TYPE VARCHAR(128)`;
    await transaction`CREATE INDEX IF NOT EXISTS custom_labels_v1_release_idx ON custom_labels_v1 (releaseKey, releaseNamespace)`;
    await transaction`GRANT ALL ON TABLE custom_labels_v1 TO PUBLIC`;
    await transaction`ALTER TABLE custom_labels_v1 ENABLE ROW LEVEL SECURITY`;
    await transaction`INSERT INTO gorp_migrations (id, applied_at)
      VALUES ('init', NOW()), ('custom_labels', NOW()) ON CONFLICT (id) DO NOTHING`;
  });
}

async function insertSqlCustomLabels(transaction: TransactionSql, releaseKey: string, releaseNamespace: string, labels: Readonly<Record<string, string>>): Promise<void> {
  for (const [key, value] of Object.entries(labels)) {
    if (SQL_SYSTEM_LABELS.has(key)) continue;
    await transaction`INSERT INTO custom_labels_v1 (releaseKey, releaseNamespace, key, value)
      VALUES (${releaseKey}, ${releaseNamespace}, ${key}, ${value})`;
  }
}

function isPostgresUniqueViolation(error: unknown): boolean {
  return isRecord(error) && error.code === "23505";
}

interface ConfigurableApiClient {
  api?: { configuration: { httpApi: unknown } };
  configuration?: { httpApi: unknown };
}

export interface HelmKubeTransportOptions {
  readonly signal?: AbortSignal;
  readonly groups?: readonly string[];
  readonly tableResources?: boolean;
  readonly onResponse?: (requestUrl: string, body: string) => void;
  readonly onErrorResponse?: (requestUrl: string, statusCode: number, body: string) => void;
  readonly qps?: number;
  readonly burstLimit?: number;
}

export function getHelmKubeRateLimitOptions(
  options: Pick<HelmReleaseStorageOptions, "qps" | "burstLimit" | "signal"> = {},
): Pick<HelmKubeTransportOptions, "qps" | "burstLimit" | "signal"> {
  return {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.qps === undefined ? {} : { qps: options.qps }),
    ...(options.burstLimit === undefined ? {} : { burstLimit: options.burstLimit }),
  };
}

export function getHelmKubeRequestRateLimiter(
  options: Pick<HelmReleaseStorageOptions, "qps" | "burstLimit"> = {},
): KubernetesRequestRateLimiter {
  const qps = options.qps ?? parseHelmQps(process.env.HELM_QPS);
  return getKubernetesRequestRateLimiter({
    qps: qps === 0 ? 50 : qps,
    burstLimit: options.burstLimit ?? parseHelmInteger(process.env.HELM_BURST_LIMIT, 100),
  });
}

export function getHelmKubeGroups(options: Pick<HelmReleaseStorageOptions, "kubeAsGroups"> = {}): string[] {
  return [...environmentGroups(), ...(options.kubeAsGroups ?? [])];
}

export function installHelmKubeTransport(api: unknown, options: HelmKubeTransportOptions = {}): void {
  const client = api as ConfigurableApiClient;
  const configuration = client.api?.configuration ?? client.configuration;
  if (!configuration) throw new Error("Kubernetes client does not expose an HTTP configuration");
  const groups = options.groups ?? [];
  const rateLimiter = getHelmKubeRequestRateLimiter(options);
  configuration.httpApi = {
    send(request: RequestContext) {
      const headers: Record<string, string | string[]> = { ...request.getHeaders() };
      if (groups.length > 0) headers["Impersonate-Group"] = [...groups];
      if (options.tableResources && isKubernetesObjectRequest(request)) {
        const acceptKey = Object.keys(headers).find((key) => key.toLowerCase() === "accept") ?? "Accept";
        headers[acceptKey] = "application/json;as=Table;v=v1;g=meta.k8s.io,application/json;as=Table;v=v1beta1;g=meta.k8s.io,application/json";
      }
      const body = request.getBody();
      if (body !== undefined && typeof body !== "string") {
        throw new Error("Kubernetes release listing does not support a request body");
      }
      const requestSignal = request.getSignal();
      const signal = options.signal && requestSignal ? AbortSignal.any([options.signal, requestSignal]) : options.signal ?? requestSignal;
      const dispatcher = request.getDispatcher();
      const promise = (async () => {
        await rateLimiter.wait(signal);
        const response = await undiciRequest(request.getUrl(), {
          method: request.getHttpMethod(),
          headers,
          ...(body === undefined ? {} : { body }),
          ...(signal === undefined ? {} : { signal }),
          ...(dispatcher === undefined ? {} : { dispatcher }),
        });
        const data = Buffer.from(await response.body.arrayBuffer());
        const responseBody = data.toString("utf8");
        if (response.statusCode >= 200 && response.statusCode <= 299) {
          options.onResponse?.(request.getUrl(), responseBody);
        } else {
          options.onErrorResponse?.(request.getUrl(), response.statusCode, responseBody);
        }
        const responseHeaders: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) responseHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        return new ResponseContext(response.statusCode, responseHeaders, {
          text: async () => data.toString("utf8"),
          binary: async () => data,
          stream: () => null,
        });
      })();
      return new Observable(promise);
    },
  };
}

function isKubernetesObjectRequest(request: RequestContext): boolean {
  if (request.getHttpMethod() !== "GET") return false;
  const pathname = new URL(request.getUrl()).pathname;
  return /^\/api\/v[^/]+\/.+/u.test(pathname) || /^\/apis\/[^/]+\/v[^/]+\/.+/u.test(pathname);
}

function environmentGroups(): string[] {
  const value = (process.env.HELM_KUBEASGROUPS ?? "").replace(/^[, ]+|[, ]+$/gu, "");
  return value === "" ? [] : value.split(",");
}

export async function listHelmReleases(options: HelmReleaseStorageOptions = {}): Promise<readonly HelmStoredRelease[]> {
  return new KubernetesReleaseStorage().list(options);
}

export async function getKubernetesServerVersion(api: VersionApi, kubeConfig?: KubeConfig): Promise<string> {
  try {
    return (await api.getCode()).gitVersion;
  } catch (error) {
    const detail = formatKubernetesReachabilityError(error, kubeConfig);
    const reachabilityError = new Error(`kubernetes cluster unreachable: ${detail}`, { cause: error });
    const pluginStderr = kubeConfig === undefined ? undefined : kubernetesExecPluginFailures.get(kubeConfig)?.stderr;
    if (pluginStderr) Object.defineProperty(reachabilityError, "kubernetesExecPluginStderr", { value: pluginStderr });
    throw reachabilityError;
  }
}

export function getKubernetesExecPluginStderr(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.kubernetesExecPluginStderr === "string" ? error.kubernetesExecPluginStderr : undefined;
}

export async function checkKubernetesClusterReachability(options: HelmReleaseStorageOptions = {}): Promise<string> {
  const kubeConfig = createHelmKubeConfig(options);
  const api = kubeConfig.makeApiClient(VersionApi);
  installHelmKubeTransport(api, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
  return getKubernetesServerVersion(api, kubeConfig);
}

function formatKubernetesReachabilityError(error: unknown, kubeConfig?: KubeConfig): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (kubeConfig === undefined || typeof error !== "object" || error === null) return detail;

  const networkError = error as { readonly code?: unknown; readonly address?: unknown; readonly port?: unknown; readonly hostname?: unknown };
  const statusCode = typeof networkError.code === "number" ? networkError.code : undefined;
  if (statusCode !== undefined) {
    switch (statusCode) {
      case 400: return "the server rejected our request for an unknown reason";
      case 401: return "the server has asked for the client to provide credentials";
      case 403: return "unknown";
      case 404: return "the server could not find the requested resource";
      case 405: return "the server does not allow this method on the requested resource";
      case 429: return "the server has received too many requests and has asked us to try again later";
      case 503: return "the server is currently unable to handle the request";
      case 504: return "the server was unable to return a response in the time allotted, but may still be processing the request";
      default:
        if (statusCode >= 500) return 'an error on the server ("unknown") has prevented the request from succeeding';
        return `the server responded with the status code ${statusCode} but did not return more information`;
    }
  }

  const server = kubeConfig.getCurrentCluster()?.server;
  if (typeof server !== "string" || server === "") return detail;
  const requestUrl = `${server.replace(/\/$/u, "")}/version`;
  const execPluginFailure = kubernetesExecPluginFailures.get(kubeConfig);
  if (execPluginFailure !== undefined) {
    const execPluginError = formatKubernetesExecPluginFailure(execPluginFailure, getKubernetesExecApiVersion(kubeConfig));
    if (execPluginError !== undefined) return `Get "${requestUrl}": ${execPluginError}`;
  }
  const host = typeof networkError.address === "string" ? networkError.address : networkError.hostname;
  const port = typeof networkError.port === "number" ? networkError.port : undefined;
  if (networkError.code === "ECONNREFUSED" && typeof host === "string" && port !== undefined) {
    return `Get "${requestUrl}": dial tcp ${formatHostPort(host, port)}: connect: connection refused`;
  }
  if (networkError.code === "ETIMEDOUT" && typeof host === "string" && port !== undefined) {
    return `Get "${requestUrl}": dial tcp ${formatHostPort(host, port)}: i/o timeout`;
  }
  if (networkError.code === "ECONNRESET") return `Get "${requestUrl}": read: connection reset by peer`;
  if (networkError.code === "ENOTFOUND" && typeof networkError.hostname === "string") {
    const dnsServer = getServers()[0];
    if (dnsServer !== undefined) return `Get "${requestUrl}": dial tcp: lookup ${networkError.hostname} on ${formatHostPort(dnsServer, 53)}: no such host`;
  }
  if (networkError.code === "EAI_AGAIN" && typeof networkError.hostname === "string") {
    const dnsServer = getServers()[0];
    if (dnsServer !== undefined) return `Get "${requestUrl}": dial tcp: lookup ${networkError.hostname} on ${formatHostPort(dnsServer, 53)}: temporary failure in name resolution`;
  }
  return `Get "${requestUrl}": ${detail}`;
}

function observeKubernetesExecPluginFailures(kubeConfig: KubeConfig): void {
  const execAuth = (kubeConfig as unknown as { readonly execAuth?: KubernetesExecPluginAuth }).execAuth;
  const originalExecFn = execAuth?.execFn;
  if (execAuth === undefined || originalExecFn === undefined) return;

  execAuth.execFn = (...arguments_) => {
    kubernetesExecPluginFailures.delete(kubeConfig);
    const command = typeof arguments_[0] === "string" ? arguments_[0] : "";
    const child = originalExecFn(...arguments_);
    if (child.stdout !== null && child.stdout !== undefined) {
      child.stdout = normalizeKubernetesExecPluginStdout(child.stdout);
    }
    let stdout = "";
    let stderr = "";
    let spawnErrorCode: string | undefined;
    child.stdout?.on("data", (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    });
    child.on("error", (error) => {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
      spawnErrorCode = code;
      kubernetesExecPluginFailures.set(kubeConfig, {
        command,
        stderr,
        ...(code === undefined ? {} : { spawnErrorCode: code }),
      });
    });
    child.on("close", (exitCode, signal) => {
      if (spawnErrorCode !== undefined) return;
      if (exitCode === 0) {
        const failure: KubernetesExecPluginFailure = { command, stderr: "", stdout, exitCode };
        if (formatKubernetesExecPluginFailure(failure, getKubernetesExecApiVersion(kubeConfig)) !== undefined) {
          kubernetesExecPluginFailures.set(kubeConfig, failure);
        }
        return;
      }
      kubernetesExecPluginFailures.set(kubeConfig, {
        command,
        stderr,
        exitCode: exitCode ?? -1,
        ...(signal === null ? {} : { signal }),
      });
    });
    return child;
  };
}

function normalizeKubernetesExecPluginStdout(source: Readable): Transform {
  const chunks: Buffer[] = [];
  const normalized = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
    flush(callback) {
      const output = Buffer.concat(chunks).toString("utf8");
      let normalizedOutput = output;
      try {
        JSON.parse(output);
      } catch {
        try {
          const credential = parseYamlDocument(output, "exec plugin output");
          if (isRecord(credential)) normalizedOutput = JSON.stringify(credential) ?? output;
        } catch {
          normalizedOutput = output;
        }
      }
      this.push(normalizedOutput);
      callback();
    },
  });
  source.pipe(normalized);
  return normalized;
}

function getKubernetesExecApiVersion(kubeConfig: KubeConfig): string | undefined {
  const exec = kubeConfig.getCurrentUser()?.exec;
  return isRecord(exec) && typeof exec.apiVersion === "string" ? exec.apiVersion : undefined;
}

function formatKubernetesExecPluginFailure(
  failure: KubernetesExecPluginFailure,
  expectedApiVersion: string | undefined,
): string | undefined {
  if (failure.spawnErrorCode !== undefined) {
    const reason = failure.spawnErrorCode === "ENOENT"
      ? "no such file or directory"
      : failure.spawnErrorCode === "EACCES"
        ? "permission denied"
        : "exec failed";
    return `getting credentials: exec: fork/exec ${failure.command}: ${reason}`;
  }
  if (failure.exitCode !== 0) {
    return `getting credentials: exec: executable ${failure.command} failed with exit code ${failure.signal === undefined ? failure.exitCode ?? 1 : -1}`;
  }
  if (expectedApiVersion === undefined) return undefined;

  const output = failure.stdout ?? "";
  const internalApiVersion = "client.authentication.k8s.io/__internal";
  const versionAndKindStruct = 'struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }';
  if (output.trim() === "") {
    return `getting credentials: exec plugin is configured to use API version ${expectedApiVersion}, plugin returned version ${internalApiVersion}`;
  }

  let credential: unknown;
  try {
    credential = parseYamlDocument(output, "exec plugin output");
  } catch {
    if (output.trim() === "{") {
      return "getting credentials: decoding stdout: couldn't get version/kind; json parse error: unexpected end of JSON input";
    }
    return undefined;
  }

  if (typeof credential === "string") {
    return `getting credentials: decoding stdout: couldn't get version/kind; json parse error: json: cannot unmarshal string into Go value of type ${versionAndKindStruct}`;
  }
  if (Array.isArray(credential)) {
    return `getting credentials: decoding stdout: couldn't get version/kind; json parse error: json: cannot unmarshal array into Go value of type ${versionAndKindStruct}`;
  }
  if (typeof credential === "number" || typeof credential === "boolean") {
    const valueType = typeof credential === "number" ? "number" : "bool";
    return `getting credentials: decoding stdout: couldn't get version/kind; json parse error: json: cannot unmarshal ${valueType} into Go value of type ${versionAndKindStruct}`;
  }
  if (!isRecord(credential)) {
    return `getting credentials: exec plugin is configured to use API version ${expectedApiVersion}, plugin returned version ${internalApiVersion}`;
  }

  if (credential.apiVersion !== undefined && credential.apiVersion !== null && typeof credential.apiVersion !== "string") {
    return `getting credentials: decoding stdout: couldn't get version/kind; json parse error: ${goJsonTypeError(credential.apiVersion, ".apiVersion", "string")}`;
  }
  if (credential.kind !== undefined && credential.kind !== null && typeof credential.kind !== "string") {
    return `getting credentials: decoding stdout: couldn't get version/kind; json parse error: ${goJsonTypeError(credential.kind, ".kind", "string")}`;
  }

  const apiVersion = typeof credential.apiVersion === "string" ? credential.apiVersion : internalApiVersion;
  const kind = typeof credential.kind === "string" ? credential.kind : "";
  if (!apiVersion.startsWith("client.authentication.k8s.io/")) {
    return `getting credentials: decoding stdout: no kind "${kind}" is registered for version "${apiVersion}" in scheme "pkg/runtime/scheme.go:111"`;
  }
  if (apiVersion === internalApiVersion) {
    return `getting credentials: exec plugin is configured to use API version ${expectedApiVersion}, plugin returned version ${apiVersion}`;
  }
  if (apiVersion !== "client.authentication.k8s.io/v1" && apiVersion !== "client.authentication.k8s.io/v1beta1") {
    return `getting credentials: decoding stdout: no kind "${kind || "ExecCredential"}" is registered for version "${apiVersion}" in scheme "pkg/runtime/scheme.go:111"`;
  }
  if (apiVersion !== expectedApiVersion) {
    return `getting credentials: exec plugin is configured to use API version ${expectedApiVersion}, plugin returned version ${apiVersion}`;
  }
  if (kind !== "" && kind !== "ExecCredential") {
    return `getting credentials: decoding stdout: no kind "${kind}" is registered for version "${apiVersion}" in scheme "pkg/runtime/scheme.go:111"`;
  }
  if (!isRecord(credential.status)) {
    if (credential.status === undefined || credential.status === null) return "getting credentials: exec plugin didn't return a status field";
    const statusType = `${apiVersion.slice("client.authentication.k8s.io/".length)}.ExecCredentialStatus`;
    return `getting credentials: decoding stdout: ${goJsonTypeError(credential.status, "ExecCredential.status", statusType)}`;
  }

  const status = credential.status;
  for (const field of ["token", "clientCertificateData", "clientKeyData", "expirationTimestamp"] as const) {
    const value = status[field];
    if (value !== undefined && value !== null && typeof value !== "string") {
      const goField = field === "token" || field === "clientCertificateData" || field === "clientKeyData"
        ? `ExecCredentialStatus.status.${field}`
        : "ExecCredentialStatus.status.expirationTimestamp";
      return `getting credentials: decoding stdout: ${goJsonTypeError(value, goField, "string")}`;
    }
  }

  const token = typeof status.token === "string" ? status.token : "";
  const certificate = typeof status.clientCertificateData === "string" ? status.clientCertificateData : "";
  const key = typeof status.clientKeyData === "string" ? status.clientKeyData : "";
  if ((certificate === "") !== (key === "")) return "getting credentials: exec plugin returned only certificate or key, not both";
  if (token === "" && certificate === "" && key === "") return "getting credentials: exec plugin didn't return a token or cert/key pair";
  return undefined;
}

function goJsonTypeError(value: unknown, field: string, targetType: string): string {
  const valueType = Array.isArray(value)
    ? "array"
    : value === null
      ? "null"
      : typeof value === "string"
        ? "string"
        : typeof value === "number"
          ? "number"
          : typeof value === "boolean"
            ? "bool"
            : "object";
  return `json: cannot unmarshal ${valueType} into Go struct field ${field} of type ${targetType}`;
}

function formatHostPort(host: string, port: number): string {
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function kubernetesStatusMessage(body: string): string | undefined {
  try {
    const status: unknown = JSON.parse(body);
    if (isRecord(status) && status.kind === "Status" && typeof status.message === "string" && status.message !== "") {
      return status.message;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

class HelmKubernetesCapabilitiesDiscoveryApi extends KubernetesObjectApi {
  async getResourceKinds(apiVersion: string): Promise<readonly string[]> {
    await this.resource(apiVersion, "__helm_capabilities_discovery__");
    return (this.apiVersionResourceCache[apiVersion]?.resources ?? []).map((resource) => resource.kind);
  }
}

export async function getHelmKubeApiVersions(
  kubeConfig: KubeConfig,
  options: HelmKubeTransportOptions = {},
): Promise<readonly string[] | undefined> {
  const groupVersions = new Set<string>();
  const coreApi = kubeConfig.makeApiClient(CoreApi);
  installHelmKubeTransport(coreApi, options);
  try {
    for (const version of (await coreApi.getAPIVersions()).versions ?? []) groupVersions.add(version);
  } catch (error) {
    if (kubernetesApiStatusCode(error) !== 404) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`could not get apiVersions from Kubernetes: ${detail}`, { cause: error });
    }
  }

  const groupsApi = kubeConfig.makeApiClient(ApisApi);
  installHelmKubeTransport(groupsApi, options);
  let groups;
  try {
    groups = await groupsApi.getAPIVersions();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not get apiVersions from Kubernetes: ${detail}`, { cause: error });
  }

  const apiGroups = groups.groups ?? [];
  for (const group of apiGroups) {
    for (const version of group.versions ?? []) {
      if (version.groupVersion) groupVersions.add(version.groupVersion);
    }
  }

  if (apiGroups.length === 0 && groupVersions.size === 0) return undefined;

  const discoveredVersions = new Set(groupVersions);
  const resourcesApi = kubeConfig.makeApiClient(HelmKubernetesCapabilitiesDiscoveryApi);
  installHelmKubeTransport(resourcesApi, options);
  await Promise.all([...groupVersions].map(async (groupVersion) => {
    try {
      for (const kind of await resourcesApi.getResourceKinds(groupVersion)) {
        discoveredVersions.add(`${groupVersion}/${kind}`);
      }
    } catch {
      // Helm keeps group versions from partial discovery and ignores failed resource endpoints.
    }
  }));

  return [...discoveredVersions].sort();
}

function kubernetesApiStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

export function createHelmKubeConfig(options: HelmReleaseStorageOptions): KubeConfig {
  const kubeConfig = new KubeConfig();
  observeKubernetesExecPluginFailures(kubeConfig);
  if (options.kubeConfig) {
    try {
      kubeConfig.loadFromFile(options.kubeConfig);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        throw new Error(`kubernetes cluster unreachable: stat ${options.kubeConfig}: no such file or directory`, { cause: error });
      }
      throw error;
    }
  } else {
    loadHelmDefaultKubeConfig(kubeConfig);
  }

  const contextName = options.kubeContext ?? process.env.HELM_KUBECONTEXT;
  if (contextName) kubeConfig.setCurrentContext(contextName);

  const currentContext = kubeConfig.getContextObject(kubeConfig.getCurrentContext());
  const currentUserName = currentContext?.user;
  const currentClusterName = currentContext?.cluster;
  const server = options.kubeApiServer ?? process.env.HELM_KUBEAPISERVER;
  const caFile = options.kubeCaFile ?? process.env.HELM_KUBECAFILE;
  const tlsServerName = options.kubeTlsServerName ?? process.env.HELM_KUBETLS_SERVER_NAME;
  const insecure = options.kubeInsecureSkipTlsVerify ?? parseBoolean(process.env.HELM_KUBEINSECURE_SKIP_TLS_VERIFY);
  const token = options.kubeToken ?? process.env.HELM_KUBETOKEN;
  const impersonateUser = options.kubeAsUser ?? process.env.HELM_KUBEASUSER;

  if (server || caFile || tlsServerName || insecure !== undefined || token || impersonateUser) {
    const clusters = kubeConfig.getClusters().map((cluster) => cluster.name === currentClusterName ? {
      ...cluster,
      ...(server ? { server } : {}),
      ...(caFile ? { caFile } : {}),
      ...(tlsServerName ? { tlsServerName } : {}),
      ...(insecure === undefined ? {} : { skipTLSVerify: insecure }),
    } : cluster);
    const users = kubeConfig.getUsers().map((user) => user.name === currentUserName ? {
      ...user,
      ...(token ? { token } : {}),
      ...(impersonateUser ? { impersonateUser } : {}),
    } : user);
    kubeConfig.loadFromOptions({
      clusters,
      users,
      contexts: kubeConfig.getContexts(),
      currentContext: kubeConfig.getCurrentContext(),
    });
  }

  if (options.namespace !== undefined && options.namespace !== "") {
    const selectedContext = kubeConfig.getCurrentContext();
    const contexts = kubeConfig.getContexts().map((context) => context.name === selectedContext
      ? { ...context, namespace: options.namespace }
      : context);
    if (contexts.some((context) => context.name === selectedContext)) {
      kubeConfig.loadFromOptions({
        clusters: kubeConfig.getClusters(),
        users: kubeConfig.getUsers(),
        contexts,
        currentContext: selectedContext,
      });
    }
  }

  allowHelmHttpKubernetesClusters(kubeConfig);
  return kubeConfig;
}

function loadHelmDefaultKubeConfig(kubeConfig: KubeConfig): void {
  const configuredFiles = process.env.KUBECONFIG;
  if (configuredFiles === undefined || configuredFiles === "") {
    kubeConfig.loadFromDefault();
    return;
  }

  const existingFiles = configuredFiles.split(path.delimiter).filter(Boolean).filter((file) => existsSync(file));
  if (existingFiles.length > 0) {
    kubeConfig.loadFromFile(existingFiles[0] as string);
    for (const file of existingFiles.slice(1)) {
      const additionalConfig = new KubeConfig();
      additionalConfig.loadFromFile(file);
      kubeConfig.mergeConfig(additionalConfig);
    }
    return;
  }

  if (existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token")) kubeConfig.loadFromCluster();
  else kubeConfig.loadFromClusterAndUser({ name: "cluster", server: "http://localhost:8080", skipTLSVerify: false }, { name: "user" });
}

function allowHelmHttpKubernetesClusters(kubeConfig: KubeConfig): void {
  let changed = false;
  const clusters = kubeConfig.getClusters().map((cluster) => {
    if (!cluster.server.startsWith("http:") || cluster.skipTLSVerify) return cluster;
    changed = true;
    return { ...cluster, skipTLSVerify: true };
  });
  if (!changed) return;
  kubeConfig.loadFromOptions({
    clusters,
    users: kubeConfig.getUsers(),
    contexts: kubeConfig.getContexts(),
    currentContext: kubeConfig.getCurrentContext(),
  });
}

function decodeHelmStoredRelease(encodedData: string | undefined, kubernetesSecretData: boolean): Omit<HelmStoredRelease, "labels"> | undefined {
  if (!encodedData) return undefined;
  const helmEncoded = kubernetesSecretData ? Buffer.from(encodedData, "base64").toString("utf8") : encodedData;
  const releaseBytes = Buffer.from(helmEncoded, "base64");
  const jsonBytes = releaseBytes.length >= 3 && releaseBytes[0] === 0x1f && releaseBytes[1] === 0x8b && releaseBytes[2] === 0x08
    ? gunzipSync(releaseBytes)
    : releaseBytes;
  const release = JSON.parse(jsonBytes.toString("utf8")) as Record<string, unknown>;
  const info = isRecord(release.info) ? release.info : {};
  const chart = isRecord(release.chart) ? release.chart : {};
  const metadata = isRecord(chart.metadata) ? chart.metadata : {};
  const storedChart = decodeStoredChart(chart);
  const name = typeof release.name === "string" ? release.name : "";
  const namespace = typeof release.namespace === "string" ? release.namespace : "";
  const version = typeof release.version === "number" ? release.version : Number(release.version ?? 0);
  if (!name || !Number.isSafeInteger(version)) return undefined;
  return {
    name,
    namespace,
    revision: version,
    status: typeof info.status === "string" ? info.status : "unknown",
    ...(typeof info.status === "string" ? {} : { statusMissing: true }),
    ...(typeof info.first_deployed === "string" && info.first_deployed !== "" ? { firstDeployed: info.first_deployed } : {}),
    ...(typeof info.last_deployed === "string" && info.last_deployed !== "" ? { lastDeployed: info.last_deployed } : {}),
    ...(typeof info.deleted === "string" && info.deleted !== "" ? { deleted: info.deleted } : {}),
    ...(typeof metadata.name === "string" ? { chartName: metadata.name } : {}),
    ...(typeof metadata.version === "string" ? { chartVersion: metadata.version } : {}),
    ...(typeof metadata.appVersion === "string" ? { appVersion: metadata.appVersion } : {}),
    description: typeof info.description === "string" ? info.description : "",
    ...(typeof info.rollback_revision === "number" && info.rollback_revision !== 0 ? { rollbackRevision: info.rollback_revision } : {}),
    ...(storedChart === undefined ? {} : { chart: storedChart }),
    ...(isRecord(release.config) ? { config: release.config as Values } : {}),
    ...(typeof release.manifest === "string" ? { manifest: release.manifest } : {}),
    ...(typeof info.notes === "string" ? { notes: info.notes } : {}),
    ...(Array.isArray(release.hooks) ? { hooks: decodeStoredHooks(release.hooks) } : {}),
    ...(typeof release.apply_method === "string" ? { applyMethod: release.apply_method } : {}),
  };
}

function decodeStoredChart(value: Record<string, unknown>): HelmStoredReleaseChart | undefined {
  if (!isRecord(value.metadata)) return undefined;
  return {
    ...value,
    metadata: value.metadata,
    values: isRecord(value.values) ? value.values as Values : {},
    dependencies: Array.isArray(value.dependencies)
      ? value.dependencies.flatMap((dependency) => {
        const decoded = isRecord(dependency) ? decodeStoredChart(dependency) : undefined;
        return decoded === undefined ? [] : [decoded];
      })
      : [],
  };
}

function decodeStoredHooks(value: readonly unknown[]): readonly HelmStoredReleaseHook[] {
  return value.flatMap((hook) => {
    if (!isRecord(hook) || typeof hook.manifest !== "string") return [];
    return [{ ...hook, path: typeof hook.path === "string" ? hook.path : "", manifest: hook.manifest }];
  });
}

export function helmReleaseStorageKey(name: string, revision: number): string {
  if (name.length === 0) throw new Error("release name must not be empty");
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("release revision must be a positive safe integer");
  return `sh.helm.release.v1.${name}.v${revision}`;
}

export function encodeHelmReleaseRecord(release: HelmReleaseStorageRecord): string {
  const info = {
    ...(release.firstDeployed === undefined ? {} : { first_deployed: release.firstDeployed }),
    ...(release.lastDeployed === undefined ? {} : { last_deployed: release.lastDeployed }),
    ...(release.deleted === undefined ? {} : { deleted: release.deleted }),
    ...(release.description ? { description: release.description } : {}),
    ...(release.status ? { status: release.status } : {}),
    ...(release.rollbackRevision ? { rollback_revision: release.rollbackRevision } : {}),
    ...(release.notes ? { notes: release.notes } : {}),
    ...(release.resources === undefined ? {} : { resources: release.resources }),
  };
  const encodedRelease = {
    name: release.name,
    info,
    ...(release.chart === undefined ? {} : { chart: release.chart }),
    ...(release.config === undefined ? {} : { config: release.config }),
    ...(release.manifest === undefined ? {} : { manifest: release.manifest }),
    ...(release.hooks === undefined ? {} : { hooks: release.hooks }),
    version: release.revision,
    namespace: release.namespace,
    ...(release.applyMethod === undefined || release.applyMethod === "" ? {} : { apply_method: release.applyMethod }),
  };
  return gzipSync(Buffer.from(JSON.stringify(encodedRelease, (_key, value: unknown) =>
    typeof value === "bigint" ? (JSON as unknown as { rawJSON(source: string): unknown }).rawJSON(value.toString()) : value,
  )), { level: 9 }).toString("base64");
}

function createStorageObject(release: HelmReleaseStorageRecord, operation: "create" | "update", driver: string) {
  const labels = createReleaseLabels(release, operation);
  const releaseData = encodeHelmReleaseRecord(release);
  const key = helmReleaseStorageKey(release.name, release.revision);

  if (driver === "configmap") {
    return {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: key, labels },
      data: { release: releaseData },
    };
  }
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: key, labels },
    type: "helm.sh/release.v1",
    data: { release: Buffer.from(releaseData).toString("base64") },
  };
}

function createReleaseLabels(release: HelmReleaseStorageRecord, operation: "create" | "update"): Record<string, string> {
  const labels: Record<string, string> = { ...release.labels };
  labels[operation === "create" ? "createdAt" : "modifiedAt"] = String(Math.floor(Date.now() / 1000));
  labels.name = release.name;
  labels.owner = "helm";
  labels.status = release.status;
  labels.version = String(release.revision);
  return labels;
}

function storageNamespace(options: HelmReleaseStorageOptions, releaseNamespace: string): string {
  return options.namespace ?? (releaseNamespace || getHelmEnvironment(options).HELM_NAMESPACE || "default");
}

function installStorageTransport(api: unknown, options: HelmReleaseStorageOptions): void {
  const groups = getHelmKubeGroups(options);
  installHelmKubeTransport(api, { groups, ...getHelmKubeRateLimitOptions(options) });
}

function parseHelmInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^[+-]?\d+$/u.test(value)) return fallback;
  const parsed = BigInt(value);
  if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) return fallback;
  return Number(parsed);
}

function parseHelmQps(value: string | undefined): number {
  if (value === undefined) return 0;
  try {
    return parseGoFloat32(value);
  } catch {
    return 0;
  }
}

function toStoredRelease(release: HelmReleaseStorageRecord): HelmStoredRelease {
  const chart = isRecord(release.chart) ? decodeStoredChart(release.chart) : undefined;
  const metadata = chart?.metadata ?? {};
  return {
    name: release.name,
    namespace: release.namespace,
    revision: release.revision,
    status: release.status,
    ...(release.firstDeployed === undefined ? {} : { firstDeployed: release.firstDeployed }),
    ...(release.lastDeployed === undefined ? {} : { lastDeployed: release.lastDeployed }),
    ...(release.deleted === undefined ? {} : { deleted: release.deleted }),
    ...(typeof metadata.name === "string" ? { chartName: metadata.name } : {}),
    ...(typeof metadata.version === "string" ? { chartVersion: metadata.version } : {}),
    ...(typeof metadata.appVersion === "string" ? { appVersion: metadata.appVersion } : {}),
    description: release.description ?? "",
    ...(release.rollbackRevision ? { rollbackRevision: release.rollbackRevision } : {}),
    ...(chart === undefined ? {} : { chart }),
    ...(release.config === undefined ? {} : { config: release.config }),
    ...(release.manifest === undefined ? {} : { manifest: release.manifest }),
    ...(release.notes === undefined ? {} : { notes: release.notes }),
    ...(release.hooks === undefined ? {} : { hooks: decodeStoredHooks(release.hooks) }),
    ...(release.applyMethod === undefined ? {} : { applyMethod: release.applyMethod }),
    labels: release.labels,
  };
}

function errorMessage(error: unknown): string {
  return kubernetesErrorMessage(error);
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) return true;
  if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) return false;
  return undefined;
}
