import { runHelmReleaseOperation } from "./error-definitions.js";
import { isRecord } from "./record.js";
import { parseHelmYamlDocuments, yamlDocumentValue } from "./yaml.js";
import { HelmKubernetesObjectApi } from "./kubernetes-object-api.js";
import { KubernetesObjectApi, VersionApi } from "@kubernetes/client-node";
import { getHelmEnvironment } from "./environment.js";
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
import { executeReleaseHookEvent, type HelmWaitSetting, type InstallChartOptions } from "./release-install.js";

const uninstallKindOrder = [
  "ValidatingWebhookConfiguration", "MutatingWebhookConfiguration", "APIService", "Ingress", "IngressClass", "Service",
  "CronJob", "Job", "StatefulSet", "HorizontalPodAutoscaler", "Deployment", "ReplicaSet", "ReplicationController",
  "Pod", "DaemonSet", "RoleBindingList", "RoleBinding", "RoleList", "Role", "ClusterRoleBindingList",
  "ClusterRoleBinding", "ClusterRoleList", "ClusterRole", "CustomResourceDefinition", "PersistentVolumeClaim",
  "PersistentVolume", "StorageClass", "ConfigMap", "SecretList", "Secret", "ServiceAccount", "PodDisruptionBudget",
  "PodSecurityPolicy", "LimitRange", "ResourceQuota", "NetworkPolicy", "Namespace", "PriorityClass",
];

export interface UninstallReleaseOptions extends HelmReleaseStorageOptions {
  readonly releaseName: string;
  readonly dryRun?: boolean;
  readonly ignoreNotFound?: boolean;
  readonly keepHistory?: boolean;
  readonly disableHooks?: boolean;
  readonly wait?: HelmWaitSetting;
  readonly timeoutMs?: number;
  readonly description?: string;
  readonly cascade?: "background" | "foreground" | "orphan";
}

export interface UninstallReleaseResult {
  readonly release?: HelmStoredRelease;
  readonly output: string;
}

export async function uninstallRelease(
  options: UninstallReleaseOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<UninstallReleaseResult> {
  return runHelmReleaseOperation("uninstall", options.signal, () => uninstallReleaseInternal(options, storage));
}

async function uninstallReleaseInternal(
  options: UninstallReleaseOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<UninstallReleaseResult> {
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

  const history = (await storage.list(scopedOptions))
    .filter((release) => release.name === options.releaseName)
    .sort((left, right) => left.revision - right.revision);
  const latest = history.at(-1);
  if (!latest) {
    if (options.ignoreNotFound) return { output: `release "${options.releaseName}" uninstalled\n` };
    throw new Error(`uninstall: Release not loaded: ${options.releaseName}: release: not found`);
  }

  if (latest.status === "uninstalled") {
    if (options.keepHistory) throw new Error(`the release named ${JSON.stringify(options.releaseName)} is already deleted`);
    if (!options.dryRun) {
      for (const release of history) await storage.delete(release.name, release.revision, scopedOptions);
    }
    return { release: latest, output: `release "${options.releaseName}" uninstalled\n` };
  }

  const resources = parseResources(latest.manifest ?? "").sort(compareUninstallResources);
  const keptResources: string[] = [];
  if (options.dryRun) {
    for (const resource of resources) {
      if (hasKeepPolicy(resource)) {
        keptResources.push(resourceLabel(resource));
        continue;
      }
      const current = await readResource(objectApi, resource);
      if (current && !isOwnedByRelease(current, latest)) keptResources.push(`${resourceLabel(resource)} (ownership not verified)`);
    }
    return { release: latest, output: formatUninstallOutput(options.releaseName, keptResources) };
  }

  let activeRecord = releaseToStorageRecord(latest);
  if (!options.disableHooks) {
    activeRecord = await executeReleaseHookEvent(
      objectApi,
      "pre-delete",
      activeRecord,
      hookOptions(scopedOptions),
      storage,
    );
  }

  const deleted = new Date().toISOString();
  activeRecord = { ...activeRecord, status: "uninstalling", deleted, description: "Deletion in progress (or silently failed)" };
  await storage.update(activeRecord, scopedOptions);

  const errors: Error[] = [];
  const deletedResources: Record<string, unknown>[] = [];
  for (const resource of resources) {
    if (hasKeepPolicy(resource)) {
      keptResources.push(resourceLabel(resource));
      continue;
    }
    try {
      const current = await readResource(objectApi, resource);
      if (!current) continue;
      if (!isOwnedByRelease(current, latest)) {
        keptResources.push(`${resourceLabel(resource)} (ownership not verified)`);
        continue;
      }
      await objectApi.delete(
        resource as Parameters<KubernetesObjectApi["delete"]>[0],
        undefined,
        undefined,
        undefined,
        undefined,
        propagationPolicy(options.cascade),
      );
      deletedResources.push(resource);
    } catch (error) {
      if (isNotFound(error)) continue;
      errors.push(new Error(`failed to delete ${resourceLabel(resource)}: ${errorMessage(error)}`, { cause: error }));
    }
  }

  if (errors.length > 0) {
    throw new Error(`failed to delete release: ${options.releaseName}: ${errors.map((error) => error.message).join("; ")}`, { cause: errors[0] });
  }

  if (options.wait && options.wait !== "hookOnly" && deletedResources.length > 0) {
    try {
      await waitForResourceDeletion(objectApi, deletedResources, options.timeoutMs ?? 300_000);
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  }

  if (!options.disableHooks) {
    try {
      activeRecord = await executeReleaseHookEvent(
        objectApi,
        "post-delete",
        activeRecord,
        hookOptions(scopedOptions),
        storage,
      );
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  }

  activeRecord = {
    ...activeRecord,
    status: "uninstalled",
    deleted,
    description: options.description || "Uninstallation complete",
  };

  if (options.keepHistory) {
    await storage.update(activeRecord, scopedOptions);
    for (const previous of history.slice(0, -1).filter((release) => release.status === "deployed")) {
      await storage.update({ ...releaseToStorageRecord(previous), status: "superseded" }, { ...scopedOptions, namespace: previous.namespace });
    }
  } else {
    for (const release of history) {
      try {
        await storage.delete(release.name, release.revision, { ...scopedOptions, namespace: release.namespace });
      } catch (error) {
        errors.push(new Error(`failed to purge release revision ${release.revision}: ${errorMessage(error)}`, { cause: error }));
      }
    }
  }

  const completedRelease: HelmStoredRelease = {
    ...latest,
    status: "uninstalled",
    deleted,
    description: activeRecord.description ?? "Uninstallation complete",
    ...(Array.isArray(activeRecord.hooks) ? { hooks: activeRecord.hooks as NonNullable<HelmStoredRelease["hooks"]> } : {}),
  };
  if (errors.length > 0) {
    throw new Error(`uninstallation completed with ${errors.length} error(s): ${errors.map((error) => error.message).join("; ")}`, { cause: errors[0] });
  }
  return { release: completedRelease, output: formatUninstallOutput(options.releaseName, keptResources) };
}

function hookOptions(options: UninstallReleaseOptions): InstallChartOptions {
  return {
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
    ...(options.disableHooks === undefined ? {} : { disableHooks: options.disableHooks }),
    serverSideApply: true,
  };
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

function parseResources(manifest: string): Record<string, unknown>[] {
  const resources: Record<string, unknown>[] = [];
  for (const document of parseHelmYamlDocuments(manifest)) {
    if (document.errors.length > 0) throw document.errors[0];
    const object = yamlDocumentValue(document);
    if (object === null) continue;
    if (!isRecord(object)) throw new Error("unable to build Kubernetes objects from release manifest: expected a mapping");
    if (object.kind === "List" && Array.isArray(object.items)) {
      for (const item of object.items) if (isRecord(item)) resources.push(item);
    } else if (typeof object.kind === "string" && isRecord(object.metadata) && typeof object.metadata.name === "string") {
      resources.push(object);
    } else {
      throw new Error("unable to build Kubernetes objects from release manifest: resource kind and metadata.name are required");
    }
  }
  return resources;
}

function compareUninstallResources(left: Record<string, unknown>, right: Record<string, unknown>): number {
  const order = new Map(uninstallKindOrder.map((kind, index) => [kind, index]));
  return (order.get(String(left.kind ?? "")) ?? uninstallKindOrder.length) -
    (order.get(String(right.kind ?? "")) ?? uninstallKindOrder.length);
}

async function readResource(api: KubernetesObjectApi, resource: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  try {
    return await api.read({
      apiVersion: String(resource.apiVersion ?? "v1"),
      kind: String(resource.kind ?? ""),
      metadata: {
        name: String(metadata.name ?? ""),
        ...(typeof metadata.namespace === "string" ? { namespace: metadata.namespace } : {}),
      },
    } as Parameters<KubernetesObjectApi["read"]>[0]) as Record<string, unknown>;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function waitForResourceDeletion(api: KubernetesObjectApi, resources: readonly Record<string, unknown>[], timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (true) {
    const remaining: string[] = [];
    for (const resource of resources) if (await readResource(api, resource)) remaining.push(resourceLabel(resource));
    if (remaining.length === 0) return;
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) throw new Error(`timed out waiting for resources to be deleted: ${remaining.join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, timeoutMs - elapsed)));
  }
}

function isOwnedByRelease(resource: Record<string, unknown>, release: HelmStoredRelease): boolean {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const labels = isRecord(metadata.labels) ? metadata.labels : {};
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  return labels["app.kubernetes.io/managed-by"] === "Helm" &&
    annotations["meta.helm.sh/release-name"] === release.name &&
    annotations["meta.helm.sh/release-namespace"] === release.namespace;
}

function hasKeepPolicy(resource: Record<string, unknown>): boolean {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  return annotations["helm.sh/resource-policy"] === "keep";
}

function resourceLabel(resource: Record<string, unknown>): string {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  return `[${String(resource.kind ?? "Resource")}] ${String(metadata.name ?? "")}`;
}

function propagationPolicy(cascade: UninstallReleaseOptions["cascade"]): string {
  if (cascade === "foreground") return "Foreground";
  if (cascade === "orphan") return "Orphan";
  return "Background";
}

function formatUninstallOutput(name: string, keptResources: readonly string[]): string {
  const kept = keptResources.length === 0 ? "" : `Resources preserved during uninstall:\n${keptResources.map((resource) => `${resource}\n`).join("")}`;
  return `release "${name}" uninstalled\n${kept}`;
}

function validateReleaseName(name: string): void {
  if (name.length > 53 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/u.test(name)) throw new Error(`uninstall: Release name is invalid: ${name}`);
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && (error.code === 404 || error.statusCode === 404 || error.status === 404 || (isRecord(error.body) && error.body.code === 404));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
