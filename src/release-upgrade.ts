import { runHelmReleaseOperation } from "./error-definitions.js";
import { isRecord } from "./record.js";
import { HelmKubernetesObjectApi } from "./kubernetes-object-api.js";
import { KubernetesObjectApi, VersionApi } from "@kubernetes/client-node";
import type { HelmChart } from "./chart.js";
import { getHelmEnvironment } from "./environment.js";
import { coalesceChartValues, getRenderedChartNotes, renderChart, renderChartAsync } from "./render.js";
import { formatHelmReleaseOutput } from "./release-status.js";
import { validateChartSchemas } from "./schema.js";
import type { HelmPostRenderer } from "./plugins.js";
import { fetchKubernetesOpenApiV2, validateKubernetesResources } from "./kubernetes-openapi.js";
import {
  applyResource,
  createKubernetesLookup,
  executeReleaseHookEvent,
  findMissingDependencies,
  formatInstallOutput,
  formatLocalTimestamp,
  hideSecretDocuments,
  parseResources,
  readResource,
  resolveHelmWaitStrategy,
  postRenderReleaseChart,
  toReleaseChart,
  validateReleaseName,
  waitForResources,
  withReleaseMetadata,
  type InstallChartOptions,
} from "./release-install.js";
import {
  createHelmKubeConfig,
  getHelmKubeApiVersions,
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
import { mergeUserValues } from "./values.js";
import { withoutReleaseSignal } from "./release-signals.js";
import type { Values } from "./yaml.js";

export interface UpgradeChartOptions extends Omit<InstallChartOptions, "releaseName" | "serverSideApply"> {
  readonly releaseName: string;
  readonly serverSideApply?: boolean | "auto";
  readonly reuseValues?: boolean;
  readonly resetValues?: boolean;
  readonly resetThenReuseValues?: boolean;
  readonly cleanupOnFail?: boolean;
  readonly forceReplace?: boolean;
  readonly historyMax?: number;
  readonly output?: "table" | "json" | "yaml";
}

export interface UpgradeChartResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

const systemLabels = new Set(["name", "owner", "status", "version", "createdAt", "modifiedAt"]);

export async function upgradeRelease(
  chart: HelmChart,
  options: UpgradeChartOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<UpgradeChartResult> {
  return runHelmReleaseOperation("upgrade", options.signal, () => upgradeReleaseInternal(chart, options, storage));
}

async function upgradeReleaseInternal(
  chart: HelmChart,
  options: UpgradeChartOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<UpgradeChartResult> {
  options.signal?.throwIfAborted();
  if (chart.metadata.type && chart.metadata.type !== "application") throw new Error(`${chart.metadata.type} charts are not installable`);
  const missingDependencies = findMissingDependencies(chart);
  if (missingDependencies.length > 0) {
    throw new Error(`an error occurred while checking for chart dependencies. You may need to run 'helm dependency build' to fetch missing dependencies: found in Chart.yaml, but missing in charts/ directory: ${missingDependencies.join(", ")}`);
  }

  const releaseName = options.releaseName;
  const namespace = options.namespace ?? (getHelmEnvironment(options).HELM_NAMESPACE || "default");
  const dryRun = options.dryRun ?? "none";
  const kubeConfig = createHelmKubeConfig({ ...options, namespace });
  const versionApi = kubeConfig.makeApiClient(VersionApi);
  installHelmKubeTransport(versionApi, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
  const reachableKubeVersion = await getKubernetesServerVersion(versionApi, kubeConfig);
  const clusterApiVersions = await getHelmKubeApiVersions(kubeConfig, {
    groups: getHelmKubeGroups(options),
    ...getHelmKubeRateLimitOptions(options),
  });
  let objectApi: KubernetesObjectApi | undefined;
  if (dryRun !== "client") {
    objectApi = HelmKubernetesObjectApi.makeApiClient(kubeConfig);
    installHelmKubeTransport(objectApi, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
  }
  const clusterKubeVersion = reachableKubeVersion;
  validateReleaseName(releaseName);
  validateLabels(options.labels ?? {});
  const historyMax = options.historyMax ?? Number(getHelmEnvironment(options).HELM_MAX_HISTORY ?? "10");
  if (!Number.isSafeInteger(historyMax) || historyMax < 0) throw new Error("history maximum must be a non-negative integer");
  if (options.hideSecret && dryRun === "none") throw new Error("hiding Kubernetes secrets requires a dry-run mode");
  const matchingReleases = (await storage.list({ ...options, namespace }))
    .filter((release) => release.name === releaseName && release.namespace === namespace)
    .sort((left, right) => right.revision - left.revision);
  const latestRelease = matchingReleases[0];
  if (!latestRelease) throw new Error(`"${releaseName}" has no deployed releases`);
  if (latestRelease.status.startsWith("pending-")) throw new Error("another operation (install/upgrade/rollback) is in progress");
  if (latestRelease.status === "uninstalled") throw new Error(`"${releaseName}" has no deployed releases`);

  const currentRelease = matchingReleases.find((release) => release.status === "deployed") ??
    (latestRelease.status === "failed" || latestRelease.status === "superseded" ? latestRelease : undefined);
  if (!currentRelease) throw new Error(`"${releaseName}" has no deployed releases`);

  const suppliedValues = structuredClone(options.values ?? {});
  let values = suppliedValues;
  let renderChartInput = chart;
  if (options.resetValues) {
    values = suppliedValues;
  } else if (options.reuseValues) {
    const oldChart = currentRelease.chart as unknown as HelmChart | undefined;
    const oldValues = oldChart ? coalesceChartValues(oldChart, currentRelease.config ?? {}) : currentRelease.config ?? {};
    values = mergeUserValues(currentRelease.config ?? {}, suppliedValues);
    renderChartInput = { ...chart, values: oldValues };
  } else if (options.resetThenReuseValues) {
    values = mergeUserValues(currentRelease.config ?? {}, suppliedValues);
  } else if (Object.keys(suppliedValues).length === 0 && Object.keys(currentRelease.config ?? {}).length > 0) {
    values = structuredClone(currentRelease.config ?? {});
  }

  const computedValues = coalesceChartValues(renderChartInput, values);
  const schemaError = options.skipSchemaValidation ? undefined : validateChartSchemas(renderChartInput, computedValues);
  if (schemaError) throw new Error(schemaError);

  const revision = latestRelease.revision + 1;
  const kubeVersion = options.kubeVersion ?? clusterKubeVersion;
  const renderOptions = {
    name: releaseName,
    namespace,
    revision,
    isUpgrade: true,
    values,
    ...(kubeVersion === undefined ? {} : { kubeVersion }),
    ...(clusterApiVersions === undefined ? {} : { serverApiVersions: clusterApiVersions }),
  };
  const rendered = await renderChart(renderChartInput, {
    ...renderOptions,
    ...(options.enableDNS ? { enableDNS: true } : {}),
    ...(objectApi ? { lookup: createKubernetesLookup(objectApi) } : {}),
  });
  const { manifest: renderedManifest, hooks: renderedHooks } = await postRenderReleaseChart(rendered, options.postRenderer);
  const manifest = options.hideSecret ? hideSecretDocuments(renderedManifest) : renderedManifest;
  const hooks = renderedHooks.map((hook) => options.hideSecret && typeof hook.manifest === "string"
    ? { ...hook, manifest: hideSecretDocuments(hook.manifest) }
    : hook);
  const notes = getRenderedChartNotes(rendered, renderChartInput.metadata.name, options.renderSubchartNotes);
  const timestamp = formatLocalTimestamp(new Date());
  const serverSideApply = options.serverSideApply === "auto" || options.serverSideApply === undefined
    ? latestRelease.applyMethod === "ssa"
    : options.serverSideApply;
  if (options.forceConflicts && !serverSideApply) throw new Error("forceConflicts enabled when serverSideApply disabled");
  if (options.forceReplace && (serverSideApply || options.forceConflicts)) throw new Error("forceReplace cannot be used with serverSideApply or forceConflicts");

  const releaseRecord: HelmReleaseStorageRecord = {
    name: releaseName,
    namespace,
    revision,
    status: "pending-upgrade",
    firstDeployed: currentRelease.firstDeployed ?? timestamp,
    lastDeployed: timestamp,
    description: "Preparing upgrade",
    chart: toReleaseChart(renderChartInput),
    config: values,
    manifest,
    ...(notes === "" ? {} : { notes }),
    ...(hooks.length === 0 ? {} : { hooks }),
    applyMethod: serverSideApply ? "ssa" : "csa",
    labels: mergeReleaseLabels(latestRelease.labels, options.labels ?? {}),
  };
  let activeRecord = releaseRecord;
  let storageCreated = false;
  const createdResources: Record<string, unknown>[] = [];

  const previousResources = parseResources(currentRelease.manifest ?? "");
  const targetResources = parseResources(manifest).map((resource) => withReleaseMetadata(resource, releaseName, namespace));
  const previousKeys = new Set(previousResources.map((resource) => releaseResourceKey(resource, namespace)));
  const previousByKey = new Map(previousResources.map((resource) => [releaseResourceKey(resource, namespace), resource]));
  const targetKeys = new Set(targetResources.map((resource) => releaseResourceKey(resource, namespace)));
  const serverDryRun = dryRun === "server";

  if (objectApi) {
    if (!options.disableOpenApiValidation) {
      validateKubernetesResources(targetResources, await fetchKubernetesOpenApiV2({ ...options, namespace }));
    }
    for (const resource of targetResources) {
      const existing = await readResource(objectApi, resource);
      if (existing && !previousKeys.has(releaseResourceKey(resource, namespace)) && !options.takeOwnership) {
        checkOwnership(existing, releaseName, namespace);
      }
      if (serverDryRun) await applyUpgradeResource(objectApi, resource, options, serverSideApply, true, existing, previousByKey.get(releaseResourceKey(resource, namespace)));
    }
  }
  if (dryRun !== "none") {
    const dryRecord: HelmReleaseStorageRecord = { ...releaseRecord, description: "Dry run complete" };
    const release = toStoredRelease(dryRecord);
    return { release, output: formatUpgradeOutput(release, manifest, true, options) };
  }

  await pruneReleaseHistoryBeforeCreate(storage, matchingReleases, releaseName, historyMax, { ...options, namespace });
  await storage.create(releaseRecord, { ...options, namespace });
  storageCreated = true;
  try {
    if (objectApi && kubeConfig) {
      if (!options.disableHooks) {
        activeRecord = await executeReleaseHookEvent(objectApi, "pre-upgrade", activeRecord, { ...options, namespace, serverSideApply }, storage);
      }
      for (const resource of targetResources) {
        const existing = await readResource(objectApi, resource);
        if (existing && !previousKeys.has(releaseResourceKey(resource, namespace)) && !options.takeOwnership) {
          checkOwnership(existing, releaseName, namespace);
        }
        if (!existing) createdResources.push(resource);
        await applyUpgradeResource(objectApi, resource, options, serverSideApply, false, existing, previousByKey.get(releaseResourceKey(resource, namespace)));
      }
      for (const resource of previousResources) {
        if (targetKeys.has(releaseResourceKey(resource, namespace))) continue;
        const existing = await readResource(objectApi, resource);
        if (!existing || releaseResourceHasKeepPolicy(existing)) continue;
        await objectApi.delete(resource as Parameters<KubernetesObjectApi["delete"]>[0], undefined, undefined, undefined, undefined, "Background");
      }
      if (options.wait !== undefined || options.rollbackOnFailure) {
        await waitForResources(
          objectApi,
          targetResources,
          options.timeoutMs ?? 300_000,
          options.waitForJobs === true,
          resolveHelmWaitStrategy(options.wait, options.rollbackOnFailure),
          kubeConfig,
          getHelmKubeRequestRateLimiter(options),
          options.signal,
        );
      }
      if (!options.disableHooks) {
        activeRecord = await executeReleaseHookEvent(objectApi, "post-upgrade", activeRecord, { ...options, namespace, serverSideApply }, storage);
      }
    }

    const supersededRecord = previousRecord(currentRelease, "superseded");
    await storage.update(supersededRecord, { ...options, namespace });
    const deployedRecord: HelmReleaseStorageRecord = {
      ...activeRecord,
      status: "deployed",
      description: options.description || "Upgrade complete",
    };
    await storage.update(deployedRecord, { ...options, namespace });
    const release = toStoredRelease(deployedRecord);
    return { release, output: formatUpgradeOutput(release, manifest, false, options) };
  } catch (error) {
    if (storageCreated) {
      const failedRecord: HelmReleaseStorageRecord = {
        ...activeRecord,
        status: "failed",
        description: `Upgrade "${releaseName}" failed: ${errorMessage(error)}`,
      };
      try {
        await storage.update(failedRecord, { ...withoutReleaseSignal(options), namespace });
      } catch {
        // Preserve the upgrade error when release status cannot be updated.
      }
    }
    if (objectApi && options.cleanupOnFail) {
      for (const resource of createdResources) {
        try {
          await objectApi.delete(resource as Parameters<KubernetesObjectApi["delete"]>[0], undefined, undefined, undefined, undefined, "Background");
        } catch {
          // Keep the upgrade error as the primary failure.
        }
      }
    }
    if (options.rollbackOnFailure && !options.signal?.aborted) {
      const previousSuccessfulRelease = matchingReleases
        .filter((release) => release.status === "deployed" || release.status === "superseded")
        .sort((left, right) => right.revision - left.revision)[0];
      if (!previousSuccessfulRelease) {
        throw new Error(`unable to find a previously successful release when attempting to rollback. original upgrade error: ${errorMessage(error)}`);
      }
      try {
        const { description: _description, ...rollbackOptions } = options;
        const { rollbackRelease } = await import("./release-rollback.js");
        await rollbackRelease({
          ...rollbackOptions,
          releaseName,
          namespace,
          revision: previousSuccessfulRelease.revision,
          wait: true,
        }, storage);
      } catch (rollbackError) {
        throw new Error(`an error occurred while rolling back the release. original upgrade error: ${errorMessage(error)}: ${errorMessage(rollbackError)}`);
      }
      throw new Error(`release ${releaseName} failed, and has been rolled back due to rollback-on-failure being set: ${errorMessage(error)}`);
    }
    throw error;
  }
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

function previousRecord(release: HelmStoredRelease, status: string): HelmReleaseStorageRecord {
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

function formatUpgradeOutput(
  release: HelmStoredRelease,
  manifest: string,
  includeManifest: boolean,
  options: UpgradeChartOptions,
): string {
  if (options.output === "json" || options.output === "yaml") {
    return formatHelmReleaseOutput(release, options.output);
  }
  return `Release "${release.name}" has been upgraded. Happy Helming!\n${formatInstallOutput(release, manifest, includeManifest, options.colorMode, options.hideNotes)}`;
}

export function releaseResourceKey(resource: Record<string, unknown>, defaultNamespace: string): string {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const apiVersion = String(resource.apiVersion ?? "v1");
  const separator = apiVersion.indexOf("/");
  const group = separator < 0 ? "" : apiVersion.slice(0, separator);
  return `${group}/${String(resource.kind ?? "")}/${String(metadata.namespace ?? defaultNamespace)}/${String(metadata.name ?? "")}`;
}

async function applyUpgradeResource(
  api: KubernetesObjectApi,
  resource: Record<string, unknown>,
  options: UpgradeChartOptions,
  serverSideApply: boolean,
  dryRun: boolean,
  existing?: Record<string, unknown>,
  previous?: Record<string, unknown>,
): Promise<void> {
  await applyResource(api, resource, { ...options, serverSideApply }, dryRun, existing, previous);
}

export function releaseResourceHasKeepPolicy(resource: Record<string, unknown>): boolean {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  return annotations["helm.sh/resource-policy"] === "keep";
}

function checkOwnership(resource: Record<string, unknown>, releaseName: string, namespace: string): void {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const labels = isRecord(metadata.labels) ? metadata.labels : {};
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  if (labels["app.kubernetes.io/managed-by"] === "Helm" &&
    annotations["meta.helm.sh/release-name"] === releaseName &&
    annotations["meta.helm.sh/release-namespace"] === namespace) return;
  throw new Error(`${String(resource.kind ?? "resource")} "${String(metadata.name ?? "")}" exists and cannot be imported into the current release: invalid ownership metadata`);
}

function mergeReleaseLabels(current: Readonly<Record<string, string>>, desired: Readonly<Record<string, string>>): Record<string, string> {
  const merged = userLabels(current);
  for (const [name, value] of Object.entries(desired)) {
    if (value === "null") delete merged[name];
    else Object.defineProperty(merged, name, { value, writable: true, enumerable: true, configurable: true });
  }
  return merged;
}

function userLabels(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).filter(([name]) => !systemLabels.has(name)));
}

function validateLabels(labels: Readonly<Record<string, string>>): void {
  const reserved = Object.keys(labels).filter((name) => systemLabels.has(name));
  if (reserved.length > 0) throw new Error(`user supplied labels contains system reserved label name. System labels: [${[...systemLabels].join(" ")}]`);
}

export async function pruneReleaseHistoryBeforeCreate(
  storage: WritableReleaseStorage,
  previousReleases: readonly HelmStoredRelease[],
  releaseName: string,
  maximum: number,
  options: HelmReleaseStorageOptions,
): Promise<void> {
  if (maximum === 0) return;
  const retainedBeforeCreate = maximum - 1;
  const ordered = [...previousReleases].sort((left, right) => left.revision - right.revision);
  const lastDeployedRevision = ordered.filter((release) => release.status === "deployed").at(-1)?.revision;
  let remaining = ordered.length;
  for (const release of ordered) {
    if (remaining <= retainedBeforeCreate) break;
    if (release.revision === lastDeployedRevision) continue;
    await storage.delete(releaseName, release.revision, options);
    remaining -= 1;
  }
}

function isHook(value: unknown): value is HelmStoredReleaseHook {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).path === "string" && typeof (value as Record<string, unknown>).manifest === "string";
}


function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
