import { runHelmReleaseOperation } from "./error-definitions.js";
import { isRecord } from "./record.js";
import { HelmKubernetesObjectApi } from "./kubernetes-object-api.js";
import { KubernetesObjectApi, VersionApi } from "@kubernetes/client-node";
import {
  applyResource,
  executeReleaseHookEvent,
  formatLocalTimestamp,
  parseResources,
  readResource,
  resolveHelmWaitStrategy,
  validateReleaseName,
  waitForResources,
  withReleaseMetadata,
  type HelmWaitSetting,
  type InstallChartOptions,
} from "./release-install.js";
import { getHelmEnvironment } from "./environment.js";
import { withoutReleaseSignal } from "./release-signals.js";
import {
  createHelmKubeConfig,
  getKubernetesServerVersion,
  getHelmKubeGroups,
  getHelmKubeRateLimitOptions,
  getHelmKubeRequestRateLimiter,
  installHelmKubeTransport,
  KubernetesReleaseStorage,
  type HelmReleaseStorageOptions,
  type HelmReleaseStorageRecord,
  type HelmStoredRelease,
  type HelmStoredReleaseChart,
  type HelmStoredReleaseHook,
  type WritableReleaseStorage,
} from "./release-storage.js";
import {
  pruneReleaseHistoryBeforeCreate,
  releaseResourceHasKeepPolicy,
  releaseResourceKey,
} from "./release-upgrade.js";

export interface RollbackReleaseOptions extends HelmReleaseStorageOptions {
  readonly releaseName: string;
  readonly revision?: number;
  readonly description?: string;
  readonly dryRun?: "none" | "client" | "server";
  readonly disableHooks?: boolean;
  readonly serverSideApply?: boolean | "auto";
  readonly forceReplace?: boolean;
  readonly forceConflicts?: boolean;
  readonly cleanupOnFail?: boolean;
  readonly wait?: HelmWaitSetting;
  readonly waitForJobs?: boolean;
  readonly timeoutMs?: number;
  readonly historyMax?: number;
  readonly colorMode?: "never" | "auto" | "always";
}

export interface RollbackReleaseResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

const systemLabels = new Set(["name", "owner", "status", "version", "createdAt", "modifiedAt"]);

export async function rollbackRelease(
  options: RollbackReleaseOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<RollbackReleaseResult> {
  return runHelmReleaseOperation("rollback", options.signal, () => rollbackReleaseInternal(options, storage));
}

async function rollbackReleaseInternal(
  options: RollbackReleaseOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<RollbackReleaseResult> {
  options.signal?.throwIfAborted();
  const releaseName = options.releaseName;
  if (options.description !== undefined && [...options.description].length > 256) {
    throw new Error(`description must be 256 characters or less, got ${[...options.description].length}`);
  }
  const namespace = options.namespace ?? (getHelmEnvironment(options).HELM_NAMESPACE || "default");
  const dryRun = options.dryRun ?? "none";
  const kubeConfig = createHelmKubeConfig({ ...options, namespace });
  const versionApi = kubeConfig.makeApiClient(VersionApi);
  installHelmKubeTransport(versionApi, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
  await getKubernetesServerVersion(versionApi, kubeConfig);

  validateReleaseName(releaseName);
  if (options.revision !== undefined && (!Number.isSafeInteger(options.revision) || options.revision < 0)) {
    throw new Error("invalid release revision");
  }
  const historyMax = options.historyMax ?? Number(getHelmEnvironment(options).HELM_MAX_HISTORY ?? "10");
  if (!Number.isSafeInteger(historyMax) || historyMax < 0) throw new Error("history maximum must be a non-negative integer");
  const releases = (await storage.list({ ...options, namespace }))
    .filter((release) => release.name === releaseName && release.namespace === namespace)
    .sort((left, right) => right.revision - left.revision);
  const currentRelease = releases[0];
  if (!currentRelease) throw new Error(`release: not found`);
  const targetRevision = options.revision === undefined || options.revision === 0
    ? currentRelease.revision - 1
    : options.revision;
  const previousRelease = releases.find((release) => release.revision === targetRevision);
  if (!previousRelease) throw new Error(`release has no ${targetRevision} version`);

  const serverSideApply = options.serverSideApply === "auto" || options.serverSideApply === undefined
    ? previousRelease.applyMethod === "ssa"
    : options.serverSideApply;
  if (options.forceConflicts && !serverSideApply) throw new Error("forceConflicts enabled when serverSideApply disabled");
  if (options.forceReplace && (serverSideApply || options.forceConflicts)) throw new Error("forceReplace cannot be used with serverSideApply or forceConflicts");

  const revision = currentRelease.revision + 1;
  const timestamp = formatLocalTimestamp(new Date());
  const description = options.description ?? `Rollback to ${targetRevision}`;
  const record: HelmReleaseStorageRecord = {
    name: releaseName,
    namespace,
    revision,
    status: "pending-rollback",
    ...(currentRelease.firstDeployed === undefined ? {} : { firstDeployed: currentRelease.firstDeployed }),
    lastDeployed: timestamp,
    description,
    rollbackRevision: targetRevision,
    ...(previousRelease.chart === undefined ? {} : { chart: previousRelease.chart }),
    ...(previousRelease.config === undefined ? {} : { config: previousRelease.config }),
    ...(previousRelease.manifest === undefined ? {} : { manifest: previousRelease.manifest }),
    ...(previousRelease.notes === undefined ? {} : { notes: previousRelease.notes }),
    ...(previousRelease.hooks === undefined ? {} : { hooks: previousRelease.hooks }),
    ...(previousRelease.applyMethod === undefined ? {} : { applyMethod: previousRelease.applyMethod }),
    labels: userLabels(previousRelease.labels),
  };

  const release = toStoredRelease(record);
  if (dryRun !== "none") return { release, output: "Rollback was a success! Happy Helming!\n" };

  await pruneReleaseHistoryBeforeCreate(storage, releases, releaseName, historyMax, { ...options, namespace });
  await storage.create(record, { ...options, namespace });
  const activeRecord = record;
  const createdResources: Record<string, unknown>[] = [];
  const api = HelmKubernetesObjectApi.makeApiClient(kubeConfig);
  installHelmKubeTransport(api, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
  const currentResources = parseResources(currentRelease.manifest ?? "");
  const currentByKey = new Map(currentResources.map((resource) => [releaseResourceKey(resource, namespace), resource]));
  const targetResources = parseResources(previousRelease.manifest ?? "").map((resource) => withReleaseMetadata(resource, releaseName, namespace));
  const targetKeys = new Set(targetResources.map((resource) => releaseResourceKey(resource, namespace)));
  let runningRecord = activeRecord;

  try {
    if (!options.disableHooks) {
      runningRecord = await executeReleaseHookEvent(api, "pre-rollback", runningRecord, { ...options, namespace, serverSideApply }, storage);
    }
    for (const resource of targetResources) {
      const existing = await readResource(api, resource);
      if (!existing) createdResources.push(resource);
      await applyRollbackResource(api, resource, options, serverSideApply, existing, currentByKey.get(releaseResourceKey(resource, namespace)));
    }
    for (const resource of currentResources) {
      if (targetKeys.has(releaseResourceKey(resource, namespace))) continue;
      const existing = await readResource(api, resource);
      if (!existing || releaseResourceHasKeepPolicy(existing)) continue;
      await api.delete(resource as Parameters<KubernetesObjectApi["delete"]>[0], undefined, undefined, undefined, undefined, "Background");
    }
    if (options.wait !== undefined) {
      await waitForResources(
        api,
        targetResources,
        options.timeoutMs ?? 300_000,
        options.waitForJobs === true,
        resolveHelmWaitStrategy(options.wait),
        kubeConfig,
        getHelmKubeRequestRateLimiter(options),
        options.signal,
      );
    }
    if (!options.disableHooks) {
      runningRecord = await executeReleaseHookEvent(api, "post-rollback", runningRecord, { ...options, namespace, serverSideApply }, storage);
    }

    for (const deployed of releases.filter((releaseRecord) => releaseRecord.status === "deployed")) {
      await storage.update(recordFromRelease(deployed, "superseded"), { ...options, namespace });
    }
    const deployedRecord: HelmReleaseStorageRecord = {
      ...runningRecord,
      status: "deployed",
      description,
    };
    await storage.update(deployedRecord, { ...options, namespace });
    return { release: toStoredRelease(deployedRecord), output: "Rollback was a success! Happy Helming!\n" };
  } catch (error) {
    if (options.cleanupOnFail) {
      for (const resource of createdResources) {
        try {
          await api.delete(resource as Parameters<KubernetesObjectApi["delete"]>[0], undefined, undefined, undefined, undefined, "Background");
        } catch {
          // Keep the rollback error as the primary failure.
        }
      }
    }
    const failedRecord: HelmReleaseStorageRecord = {
      ...runningRecord,
      status: "failed",
      description: `Rollback "${releaseName}" failed: ${errorMessage(error)}`,
    };
    try {
      await storage.update(failedRecord, { ...withoutReleaseSignal(options), namespace });
    } catch {
      // Preserve the rollback error when release status cannot be updated.
    }
    throw error;
  }
}

async function applyRollbackResource(
  api: KubernetesObjectApi,
  resource: Record<string, unknown>,
  options: RollbackReleaseOptions,
  serverSideApply: boolean,
  existing?: Record<string, unknown>,
  previous?: Record<string, unknown>,
): Promise<void> {
  if (options.forceReplace && existing) {
    const metadata = isRecord(resource.metadata) ? resource.metadata : {};
    const currentMetadata = isRecord(existing.metadata) ? existing.metadata : {};
    const resourceVersion = typeof currentMetadata.resourceVersion === "string" ? currentMetadata.resourceVersion : undefined;
    await api.replace({
      ...resource,
      metadata: { ...metadata, ...(resourceVersion === undefined ? {} : { resourceVersion }) },
    } as Parameters<KubernetesObjectApi["replace"]>[0], undefined, undefined, "helm");
    return;
  }
  const installOptions: InstallChartOptions = { ...options, serverSideApply };
  await applyResource(api, resource, installOptions, false, existing, previous);
}

function recordFromRelease(release: HelmStoredRelease, status: string): HelmReleaseStorageRecord {
  return {
    name: release.name,
    namespace: release.namespace,
    revision: release.revision,
    status,
    ...(release.firstDeployed === undefined ? {} : { firstDeployed: release.firstDeployed }),
    ...(release.lastDeployed === undefined ? {} : { lastDeployed: release.lastDeployed }),
    ...(release.deleted === undefined ? {} : { deleted: release.deleted }),
    ...(release.description === undefined ? {} : { description: release.description }),
    ...(release.rollbackRevision === undefined ? {} : { rollbackRevision: release.rollbackRevision }),
    ...(release.chart === undefined ? {} : { chart: release.chart }),
    ...(release.config === undefined ? {} : { config: release.config }),
    ...(release.manifest === undefined ? {} : { manifest: release.manifest }),
    ...(release.notes === undefined ? {} : { notes: release.notes }),
    ...(release.hooks === undefined ? {} : { hooks: release.hooks }),
    ...(release.applyMethod === undefined ? {} : { applyMethod: release.applyMethod }),
    labels: userLabels(release.labels),
  };
}

function toStoredRelease(record: HelmReleaseStorageRecord): HelmStoredRelease {
  const chart = record.chart as HelmStoredReleaseChart | undefined;
  const metadata = chart?.metadata ?? {};
  return {
    name: record.name,
    namespace: record.namespace,
    revision: record.revision,
    status: record.status,
    ...(record.firstDeployed === undefined ? {} : { firstDeployed: record.firstDeployed }),
    ...(record.lastDeployed === undefined ? {} : { lastDeployed: record.lastDeployed }),
    ...(record.deleted === undefined ? {} : { deleted: record.deleted }),
    ...(typeof metadata.name === "string" ? { chartName: metadata.name } : {}),
    ...(typeof metadata.version === "string" ? { chartVersion: metadata.version } : {}),
    ...(typeof metadata.appVersion === "string" ? { appVersion: metadata.appVersion } : {}),
    description: record.description ?? "",
    ...(record.rollbackRevision === undefined ? {} : { rollbackRevision: record.rollbackRevision }),
    ...(chart === undefined ? {} : { chart }),
    ...(record.config === undefined ? {} : { config: record.config }),
    ...(record.manifest === undefined ? {} : { manifest: record.manifest }),
    ...(record.notes === undefined ? {} : { notes: record.notes }),
    ...(record.hooks === undefined ? {} : { hooks: record.hooks.filter(isHook) }),
    ...(record.applyMethod === undefined ? {} : { applyMethod: record.applyMethod }),
    labels: record.labels,
  };
}

function userLabels(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).filter(([name]) => !systemLabels.has(name)));
}

function isHook(value: unknown): value is HelmStoredReleaseHook {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).path === "string" && typeof (value as Record<string, unknown>).manifest === "string";
}


function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
