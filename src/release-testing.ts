import { runHelmReleaseOperation } from "./error-definitions.js";
import { isRecord } from "./record.js";
import { parseHelmYamlDocuments, yamlDocumentValue } from "./yaml.js";
import { HelmKubernetesObjectApi } from "./kubernetes-object-api.js";
import { CoreV1Api, KubernetesObjectApi, VersionApi } from "@kubernetes/client-node";
import { getHelmEnvironment } from "./environment.js";
import { formatReleaseStatus } from "./release-status.js";
import { deleteReleaseHookResources, executeReleaseHookEvent, type InstallChartOptions } from "./release-install.js";
import {
  createHelmKubeConfig,
  getKubernetesServerVersion,
  getHelmKubeGroups,
  getHelmKubeRateLimitOptions,
  installHelmKubeTransport,
  KubernetesReleaseStorage,
  type HelmReleaseStorageOptions,
  type HelmReleaseStorageRecord,
  type HelmStoredRelease,
  type WritableReleaseStorage,
} from "./release-storage.js";

export interface ReleaseTestOptions extends HelmReleaseStorageOptions {
  readonly releaseName: string;
  readonly timeoutMs?: number;
  readonly logs?: boolean;
  readonly includeHookNames?: readonly string[];
  readonly excludeHookNames?: readonly string[];
}

export interface ReleaseTestResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

export async function runReleaseTests(
  options: ReleaseTestOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<ReleaseTestResult> {
  return runHelmReleaseOperation("test", options.signal, () => runReleaseTestsInternal(options, storage));
}

async function runReleaseTestsInternal(
  options: ReleaseTestOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<ReleaseTestResult> {
  validateReleaseName(options.releaseName);
  const namespace = options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default";
  const scopedOptions = { ...options, namespace };
  const kubeConfig = createHelmKubeConfig(scopedOptions);
  const groups = getHelmKubeGroups(options);
  const versionApi = kubeConfig.makeApiClient(VersionApi);
  installHelmKubeTransport(versionApi, { groups, ...getHelmKubeRateLimitOptions(options) });
  await getKubernetesServerVersion(versionApi, kubeConfig);
  const objectApi = HelmKubernetesObjectApi.makeApiClient(kubeConfig);
  installHelmKubeTransport(objectApi, { groups, ...getHelmKubeRateLimitOptions(options) });

  const releases = (await storage.list(scopedOptions))
    .filter((release) => release.name === options.releaseName)
    .sort((left, right) => left.revision - right.revision);
  const latest = releases.at(-1);
  if (!latest || latest.status === "uninstalled") throw new Error(`release: not found: ${options.releaseName}`);

  const activeRecord = await executeReleaseHookEvent(
    objectApi,
    "test",
    releaseToStorageRecord(latest),
    hookOptions(scopedOptions, latest.applyMethod !== "csa"),
    storage,
  );
  await storage.update(activeRecord, scopedOptions);
  const updatedRelease: HelmStoredRelease = {
    ...latest,
    ...(Array.isArray(activeRecord.hooks) ? { hooks: activeRecord.hooks as NonNullable<HelmStoredRelease["hooks"]> } : {}),
  };
  const { notes: _notes, ...visibleRelease } = updatedRelease;
  let logs = "";
  try {
    if (options.logs) logs = await readTestPodLogs(kubeConfig, groups, namespace, updatedRelease, options);
  } finally {
    for (const hook of updatedRelease.hooks ?? []) {
      const lastRun = isRecord(hook.last_run) ? hook.last_run : {};
      const policies = Array.isArray(hook.delete_policies) ? hook.delete_policies.map(String) : [];
      if (!isSelectedTestHook(hook, options) || lastRun.phase !== "Succeeded" || !policies.includes("hook-succeeded")) continue;
      await deleteReleaseHookResources(objectApi, parseHookResources(hook.manifest), options.timeoutMs ?? 300_000);
    }
  }
  return { release: updatedRelease, output: `${formatReleaseStatus(visibleRelease, {}, "table", "never")}${logs}` };
}

function hookOptions(options: ReleaseTestOptions, serverSideApply: boolean): InstallChartOptions {
  return {
    ...(options.onHookLog === undefined ? {} : { onHookLog: options.onHookLog }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
    ...(options.kubeConfig === undefined ? {} : { kubeConfig: options.kubeConfig }),
    ...(options.kubeContext === undefined ? {} : { kubeContext: options.kubeContext }),
    ...(options.kubeApiServer === undefined ? {} : { kubeApiServer: options.kubeApiServer }),
    ...(options.kubeToken === undefined ? {} : { kubeToken: options.kubeToken }),
    ...(options.kubeAsUser === undefined ? {} : { kubeAsUser: options.kubeAsUser }),
    ...(options.kubeAsGroups === undefined ? {} : { kubeAsGroups: options.kubeAsGroups }),
    ...(options.kubeCaFile === undefined ? {} : { kubeCaFile: options.kubeCaFile }),
    ...(options.kubeInsecureSkipTlsVerify === undefined ? {} : { kubeInsecureSkipTlsVerify: options.kubeInsecureSkipTlsVerify }),
    ...(options.kubeTlsServerName === undefined ? {} : { kubeTlsServerName: options.kubeTlsServerName }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.includeHookNames === undefined ? {} : { includeHookNames: options.includeHookNames }),
    ...(options.excludeHookNames === undefined ? {} : { excludeHookNames: options.excludeHookNames }),
    deferHookCleanup: true,
    serverSideApply,
  };
}

async function readTestPodLogs(
  kubeConfig: ReturnType<typeof createHelmKubeConfig>,
  groups: readonly string[],
  namespace: string,
  release: HelmStoredRelease,
  options: ReleaseTestOptions,
): Promise<string> {
  const api = kubeConfig.makeApiClient(CoreV1Api);
  installHelmKubeTransport(api, { groups, ...getHelmKubeRateLimitOptions(options) });
  let output = "";
  for (const hook of release.hooks ?? []) {
    if (hook.kind !== "Pod" || !isSelectedTestHook(hook, options)) continue;
    const hookName = String(hook.name ?? "");
    const pod = await api.readNamespacedPod({ name: hookName, namespace }) as unknown as {
      readonly spec?: { readonly initContainers?: readonly { readonly name?: string }[]; readonly containers?: readonly { readonly name?: string }[] };
    };
    const spec = pod.spec ?? {};
    const containers = [
      ...(spec.initContainers ?? []),
      ...(spec.containers ?? []),
    ];
    for (const container of containers) {
      const containerName = container.name ?? "";
      const logs = await api.readNamespacedPodLog({ name: hookName, namespace, container: containerName });
      output += `POD LOGS: ${hookName} (${containerName})\n${logs}\n\n`;
    }
  }
  return output;
}

function isSelectedTestHook(hook: Readonly<Record<string, unknown>>, options: ReleaseTestOptions): boolean {
  if (!Array.isArray(hook.events) || !hook.events.includes("test")) return false;
  const name = String(hook.name ?? "");
  return (options.includeHookNames === undefined || options.includeHookNames.length === 0 || options.includeHookNames.includes(name)) &&
    !(options.excludeHookNames ?? []).includes(name);
}

function parseHookResources(manifest: string): Record<string, unknown>[] {
  return parseHelmYamlDocuments(manifest).flatMap((document) => {
    if (document.errors.length > 0) throw document.errors[0];
    const value = yamlDocumentValue(document);
    return isRecord(value) ? [value] : [];
  });
}

function releaseToStorageRecord(release: HelmStoredRelease): HelmReleaseStorageRecord {
  return {
    name: release.name,
    namespace: release.namespace,
    revision: release.revision,
    status: release.status,
    ...(release.firstDeployed === undefined ? {} : { firstDeployed: release.firstDeployed }),
    ...(release.lastDeployed === undefined ? {} : { lastDeployed: release.lastDeployed }),
    ...(release.deleted === undefined ? {} : { deleted: release.deleted }),
    ...(release.description === undefined ? {} : { description: release.description }),
    ...(release.chart === undefined ? {} : { chart: release.chart }),
    ...(release.config === undefined ? {} : { config: release.config }),
    ...(release.manifest === undefined ? {} : { manifest: release.manifest }),
    ...(release.notes === undefined ? {} : { notes: release.notes }),
    ...(release.hooks === undefined ? {} : { hooks: release.hooks }),
    ...(release.applyMethod === undefined ? {} : { applyMethod: release.applyMethod }),
    labels: release.labels,
  };
}

function validateReleaseName(name: string): void {
  if (name.length > 53 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/u.test(name)) {
    throw new Error(`releaseTest: Release name is invalid: ${name}`);
  }
}
