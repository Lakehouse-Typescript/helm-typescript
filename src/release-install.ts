import { runHelmReleaseOperation } from "./error-definitions.js";
import { isRecord } from "./record.js";
import { parseHelmYamlDocuments, yamlDocumentValue } from "./yaml.js";
import { HelmKubernetesObjectApi } from "./kubernetes-object-api.js";
import { createResourceMergePatch } from "./kubernetes-merge.js";
import { withoutReleaseSignal } from "./release-signals.js";
import { KubernetesObjectApi, PatchStrategy, VersionApi, Watch, type KubeConfig } from "@kubernetes/client-node";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { HelmChart, ChartFile } from "./chart.js";
import { getHelmEnvironment } from "./environment.js";
import { formatHelmReleaseOutput, formatReleaseStatus } from "./release-status.js";
import { coalesceChartValues, formatRenderedChart, getChartCrds, getRenderedChartNotes, renderChart, renderNameTemplateAsync } from "./render.js";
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
import { validateChartSchemas } from "./schema.js";
import type { HelmPostRenderer } from "./plugins.js";
import type { KubernetesRequestRateLimiter } from "./kubernetes-rate-limiter.js";
import type { AsyncTemplateFunction } from "./template-engine.js";
import type { Values } from "./yaml.js";

const helmReleaseNamePattern = String.raw`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`;
const helmReleaseNameRegExp = new RegExp(helmReleaseNamePattern, "u");
import { fetchKubernetesOpenApiV2, validateKubernetesResources } from "./kubernetes-openapi.js";

const releaseFieldManager = "helm";

export function createKubernetesLookup(api: KubernetesObjectApi): AsyncTemplateFunction {
  return async (...arguments_: unknown[]): Promise<unknown> => {
    if (arguments_.length !== 4) throw new Error(`wrong number of args for lookup: want 4 got ${arguments_.length}`);
    const apiVersion = String(arguments_[0] ?? "");
    const kind = String(arguments_[1] ?? "");
    const namespace = String(arguments_[2] ?? "");
    const name = String(arguments_[3] ?? "");
    const apiWithDiscovery = api as unknown as {
      resource(version: string, resourceKind: string): Promise<{ namespaced?: boolean } | undefined>;
    };
    const resource = await apiWithDiscovery.resource(apiVersion, kind);
    if (!resource) return {};
    if (name !== "" && resource.namespaced === true && namespace === "") return {};
    try {
      if (name !== "") {
        return await api.read({
          apiVersion,
          kind,
          metadata: {
            name,
            ...(resource.namespaced === true && namespace !== "" ? { namespace } : {}),
          },
        });
      }
      return await api.list(apiVersion, kind, resource.namespaced === true && namespace !== "" ? namespace : undefined);
    } catch (error) {
      const discoveryNotFound = error instanceof Error && error.message.startsWith("Failed to fetch resource metadata for ");
      if (isNotFound(error) && !discoveryNotFound) return {};
      throw error;
    }
  };
}

export type HelmWaitStrategy = "watcher" | "hookOnly" | "legacy";
export type HelmWaitSetting = boolean | HelmWaitStrategy;

export function resolveHelmWaitStrategy(wait: HelmWaitSetting | undefined, rollbackOnFailure = false): HelmWaitStrategy {
  if (wait === "watcher" || wait === "hookOnly" || wait === "legacy") return wait;
  if (rollbackOnFailure && (wait === undefined || wait === false)) return "watcher";
  return wait === true ? "watcher" : "hookOnly";
}

export interface InstallChartOptions extends HelmReleaseStorageOptions {
  readonly releaseName?: string;
  readonly chartReference?: string;
  readonly nameTemplate?: string;
  readonly generateName?: boolean;
  readonly values?: Values;
  readonly dryRun?: "none" | "client" | "server";
  readonly description?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly replace?: boolean;
  readonly forceReplace?: boolean;
  readonly createNamespace?: boolean;
  readonly skipCrds?: boolean;
  readonly disableHooks?: boolean;
  readonly takeOwnership?: boolean;
  readonly serverSideApply?: boolean;
  readonly forceConflicts?: boolean;
  readonly wait?: HelmWaitSetting;
  readonly waitForJobs?: boolean;
  readonly rollbackOnFailure?: boolean;
  readonly skipSchemaValidation?: boolean;
  readonly disableOpenApiValidation?: boolean;
  readonly output?: "table" | "json" | "yaml";
  readonly hideSecret?: boolean;
  readonly hideNotes?: boolean;
  readonly renderSubchartNotes?: boolean;
  readonly enableDNS?: boolean;
  readonly includeHookNames?: readonly string[];
  readonly excludeHookNames?: readonly string[];
  readonly deferHookCleanup?: boolean;
  readonly kubeVersion?: string;
  readonly colorMode?: "never" | "auto" | "always";
  readonly timeoutMs?: number;
  readonly postRenderer?: HelmPostRenderer;
}

export async function installChart(
  chart: HelmChart,
  options: InstallChartOptions = {},
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<{ readonly release: HelmStoredRelease; readonly output: string }> {
  return runHelmReleaseOperation("install", options.signal, () => installChartInternal(chart, options, storage));
}

async function installChartInternal(
  chart: HelmChart,
  options: InstallChartOptions = {},
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<{ readonly release: HelmStoredRelease; readonly output: string }> {
  options.signal?.throwIfAborted();
  if (chart.metadata.type && chart.metadata.type !== "application") throw new Error(`${chart.metadata.type} charts are not installable`);
  const missingDependencies = findMissingDependencies(chart);
  if (missingDependencies.length > 0) {
    throw new Error(`an error occurred while checking for chart dependencies. You may need to run 'helm dependency build' to fetch missing dependencies: found in Chart.yaml, but missing in charts/ directory: ${missingDependencies.join(", ")}`);
  }

  const releaseName = await selectReleaseName(chart, options);
  validateInstallReleaseName(releaseName);
  validateReleaseLabels(options.labels ?? {});
  if (options.forceConflicts && options.serverSideApply === false) throw new Error("forceConflicts enabled when serverSideApply disabled");
  if (options.forceReplace && options.forceConflicts) throw new Error("forceReplace cannot be used with forceConflicts");
  const namespace = options.namespace ?? (getHelmEnvironment(options).HELM_NAMESPACE || "default");
  const values = options.values ?? {};
  const dryRun = options.dryRun ?? "none";
  if (options.hideSecret && dryRun === "none") throw new Error("hiding Kubernetes secrets requires a dry-run mode");
  const computedValues = coalesceChartValues(chart, values);
  const schemaError = options.skipSchemaValidation ? undefined : validateChartSchemas(chart, computedValues);
  if (schemaError) throw new Error(schemaError);
  let objectApi: KubernetesObjectApi | undefined;
  let kubeConfig: KubeConfig | undefined;
  let clusterKubeVersion: string | undefined;
  let clusterApiVersions: readonly string[] | undefined;
  let releaseRevision = 1;
  if (dryRun !== "client") {
    kubeConfig = createHelmKubeConfig({ ...options, namespace });
    const versionApi = kubeConfig.makeApiClient(VersionApi);
    installHelmKubeTransport(versionApi, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
    try {
      clusterKubeVersion = await getKubernetesServerVersion(versionApi, kubeConfig);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`cluster reachability check failed: ${detail}`, { cause: error });
    }
    objectApi = HelmKubernetesObjectApi.makeApiClient(kubeConfig);
    installHelmKubeTransport(objectApi, { groups: getHelmKubeGroups(options), ...getHelmKubeRateLimitOptions(options) });
    if (dryRun === "none") {
      const existing = (await storage.list({ ...options, namespace }))
        .filter((item) => item.name === releaseName)
        .sort((left, right) => right.revision - left.revision)[0];
      if (existing && !(options.replace && (existing.status === "failed" || existing.status === "uninstalled"))) {
        throw new Error("release name check failed: cannot reuse a name that is still in use");
      }
      if (existing && options.replace) releaseRevision = existing.revision + 1;
      if (options.skipCrds !== true) await installChartCrds(objectApi, chart, computedValues, options);
    }
    clusterApiVersions = await getHelmKubeApiVersions(kubeConfig, {
      groups: getHelmKubeGroups(options),
      ...getHelmKubeRateLimitOptions(options),
    });
  }
  const kubeVersion = options.kubeVersion ?? clusterKubeVersion;
  const renderOptions = {
    name: releaseName,
    namespace,
    revision: releaseRevision,
    isInstall: true,
    values,
    ...(kubeVersion === undefined ? {} : { kubeVersion }),
    ...(clusterApiVersions === undefined ? {} : { serverApiVersions: clusterApiVersions }),
  };
  const rendered = await renderChart(chart, {
    ...renderOptions,
    ...(options.enableDNS ? { enableDNS: true } : {}),
    ...(objectApi ? { lookup: createKubernetesLookup(objectApi) } : {}),
  });
  const { manifest: renderedManifest, hooks: renderedHooks } = await postRenderReleaseChart(rendered, options.postRenderer);
  const manifest = options.hideSecret ? hideSecretDocuments(renderedManifest) : renderedManifest;
  const hooks = renderedHooks.map((hook) => options.hideSecret && typeof hook.manifest === "string"
    ? { ...hook, manifest: hideSecretDocuments(hook.manifest) }
    : hook);
  const notes = getRenderedChartNotes(rendered, chart.metadata.name, options.renderSubchartNotes);
  const now = formatLocalTimestamp(new Date());
  const baseRecord: HelmReleaseStorageRecord = {
    name: releaseName,
    namespace,
    revision: releaseRevision,
    status: "pending-install",
    firstDeployed: now,
    lastDeployed: now,
    description: "Initial install underway",
    chart: toReleaseChart(chart),
    config: values,
    manifest,
    ...(notes === "" ? {} : { notes }),
    ...(hooks.length === 0 ? {} : { hooks }),
    applyMethod: options.serverSideApply === false ? "csa" : "ssa",
    labels: options.labels ?? {},
  };
  let release: HelmStoredRelease = toStoredRelease(baseRecord);

  const resources = parseResources(manifest);
  const serverDryRun = dryRun === "server";
  let existingResources = new Map<Record<string, unknown>, Record<string, unknown> | undefined>();
  if (objectApi) {
    if (options.createNamespace && !serverDryRun) {
      await createNamespace(objectApi, namespace, options.serverSideApply !== false);
    }
    existingResources = await validateInstallResources(objectApi, resources, { ...options, releaseName, namespace });
  }

  if (dryRun !== "none") {
    release = toStoredRelease({ ...baseRecord, revision: releaseRevision, description: "Dry run complete" });
    return { release, output: formatInstallOutput(release, manifest, true, options.colorMode, options.hideNotes, options.output) };
  }

  options.signal?.throwIfAborted();
  await storage.create({ ...baseRecord, revision: releaseRevision }, { ...options, namespace });
  let activeRecord: HelmReleaseStorageRecord = { ...baseRecord, revision: releaseRevision };
  try {
    if (objectApi && kubeConfig) {
      if (!options.disableHooks) {
        activeRecord = await executeReleaseHookEvent(objectApi, "pre-install", activeRecord, { ...options, namespace }, storage);
      }
      const api = objectApi;
      await processResourceBatches(resources, async (resource) => {
        await applyResource(api, withReleaseMetadata(resource, releaseName, namespace), options, false, existingResources.get(resource));
      });
      if (options.wait !== undefined || options.rollbackOnFailure) {
        await waitForResources(
          objectApi,
          resources,
          options.timeoutMs ?? 300_000,
          options.waitForJobs === true,
          resolveHelmWaitStrategy(options.wait, options.rollbackOnFailure),
          kubeConfig,
          getHelmKubeRequestRateLimiter(options),
          options.signal,
        );
      }
      if (!options.disableHooks) {
        activeRecord = await executeReleaseHookEvent(objectApi, "post-install", activeRecord, { ...options, namespace }, storage);
      }
    }
    const deployedRecord = { ...activeRecord, status: "deployed", description: options.description || "Install complete" };
    await storage.update(deployedRecord, { ...options, namespace });
    release = toStoredRelease(deployedRecord);
  } catch (error) {
    const failedRecord = { ...activeRecord, status: "failed", description: `Release "${releaseName}" failed: ${errorMessage(error)}` };
    try {
      await storage.update(failedRecord, { ...withoutReleaseSignal(options), namespace });
    } catch {
      // Preserve the install error when release status cannot be updated.
    }
    if (options.rollbackOnFailure && !options.signal?.aborted) {
      try {
        const { uninstallRelease } = await import("./release-uninstall.js");
        const { dryRun: _dryRun, ...uninstallOptions } = options;
        await uninstallRelease({
          ...uninstallOptions,
          releaseName,
          namespace,
          keepHistory: false,
          wait: true,
        }, storage);
      } catch (uninstallError) {
        throw new Error(`an error occurred while uninstalling the release. original install error: ${errorMessage(error)}: ${errorMessage(uninstallError)}`);
      }
      throw new Error(`release ${releaseName} failed, and has been uninstalled due to rollback-on-failure being set: ${errorMessage(error)}`);
    }
    throw error;
  }
  return { release, output: formatInstallOutput(release, manifest, false, options.colorMode, options.hideNotes, options.output) };
}

export async function postRenderReleaseChart(
  rendered: ReadonlyMap<string, string>,
  postRenderer?: HelmPostRenderer,
): Promise<{ readonly manifest: string; readonly hooks: readonly Record<string, unknown>[] }> {
  let files = rendered;
  if (postRenderer) {
    const combined = formatRenderedChart(rendered, { releaseManifest: true });
    const output = (await postRenderer.run(Buffer.from(combined, "utf8"))).toString("utf8");
    const split = new Map<string, string>();
    for (const part of output.split(/^---[ \t]*(?:\r?\n|$)/mu)) {
      if (part.trim() === "") continue;
      const header = /^# Source: ([^\r\n]+)\r?\n/u.exec(part);
      const source = header?.[1] ?? "post-rendered.yaml";
      const body = header ? part.slice(header[0].length) : part;
      split.set(source, `${split.get(source) ?? ""}---\n${body}`);
    }
    files = split;
  }
  const manifest = formatRenderedChart(files, { skipHooks: true, skipTests: true, releaseManifest: true });
  return { manifest: manifest.trim() === "" ? "" : manifest, hooks: renderHooks(files) };
}

async function installChartCrds(api: KubernetesObjectApi, chart: HelmChart, values: Values, options: InstallChartOptions): Promise<void> {
  const installed: Record<string, unknown>[] = [];
  for (const content of getChartCrds(chart, values).values()) {
    for (const crd of parseResources(content)) {
      if (await readResource(api, crd)) continue;
      try {
        await applyResource(api, crd, options, false);
        installed.push(crd);
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
      }
    }
  }
  await waitForCrds(api, installed, 60_000);
}

export function formatInstallOutput(
  release: HelmStoredRelease,
  manifest: string,
  includeManifest: boolean,
  colorMode?: "never" | "auto" | "always",
  hideNotes = false,
  output: "table" | "json" | "yaml" = "table",
): string {
  if (output === "json" || output === "yaml") return formatHelmReleaseOutput(release, output);
  const statusRelease = hideNotes ? withoutReleaseNotes(release) : release;
  const status = formatReleaseStatus(statusRelease, {}, "table", colorMode);
  const notes = !hideNotes && release.notes ? `NOTES:\n${release.notes.trim()}\n` : "";
  const base = notes === "" ? status : status.slice(0, -notes.length);
  if (!includeManifest) return status;
  const hooks = (release.hooks ?? []).map((hook) => `---\n# Source: ${hook.path}\n${hook.manifest}\n`).join("");
  const printableManifest = manifest.trimEnd();
  return `${base}HOOKS:\n${hooks}MANIFEST:\n${printableManifest}${printableManifest === "" ? "\n" : "\n\n\n"}${notes}`;
}

function withoutReleaseNotes(release: HelmStoredRelease): Omit<HelmStoredRelease, "notes"> {
  const { notes: _notes, ...visibleRelease } = release;
  return visibleRelease;
}

export function formatLocalTimestamp(date: Date, subMillisecondNanoseconds = 0, trimFractionalZeros = false): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  const zone = `${sign}${String(Math.trunc(absoluteOffset / 60)).padStart(2, "0")}:${String(absoluteOffset % 60).padStart(2, "0")}`;
  const nanoseconds = date.getMilliseconds() * 1_000_000 + subMillisecondNanoseconds;
  const fraction = trimFractionalZeros
    ? String(nanoseconds).padStart(9, "0").replace(/0+$/u, "")
    : String(date.getMilliseconds()).padStart(3, "0");
  const fractionalPart = fraction === "" ? "" : `.${fraction}`;
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}${fractionalPart}${zone}`;
}

async function selectReleaseName(chart: HelmChart, options: InstallChartOptions): Promise<string> {
  if (options.generateName && options.releaseName !== undefined) throw new Error("cannot set --generate-name and also specify a name");
  if (options.nameTemplate && options.releaseName !== undefined) throw new Error("cannot set --name-template and also specify a name");
  if (options.nameTemplate) return renderNameTemplateAsync(options.nameTemplate);
  if (options.releaseName) return options.releaseName;
  if (!options.generateName) throw new Error("must either provide a name or specify --generate-name");
  const chartBase = path.basename(options.chartReference ?? chart.path);
  const name = chartBase === "." || chartBase === "" ? chart.metadata.name : chartBase.split(".", 1)[0] ?? chart.metadata.name;
  return `${name}-${Math.floor(Date.now() / 1000)}`;
}

export function validateReleaseName(name: string): void {
  if (getReleaseNameValidationError(name) !== undefined) throw new Error(`release name is invalid: ${name}`);
}

export function validateInstallReleaseName(name: string): void {
  const validationError = getReleaseNameValidationError(name);
  if (validationError !== undefined) {
    throw new Error(`release name check failed: release name ${JSON.stringify(name)}: ${validationError}`);
  }
}

export function getReleaseNameValidationError(name: string): string | undefined {
  if (name === "") return "no name provided";
  if (name.length > 53 || !helmReleaseNameRegExp.test(name)) {
    return `invalid release name, must match regex ${helmReleaseNamePattern} and the length must not be longer than 53`;
  }
  return undefined;
}

export function findMissingDependencies(chart: HelmChart): string[] {
  const declarations = Array.isArray(chart.metadata.dependencies) ? chart.metadata.dependencies : [];
  return declarations.flatMap((dependency) => {
    if (!dependency || typeof dependency.name !== "string") return [];
    const alias = dependency.alias;
    const found = chart.dependencies.some((child) => child.metadata.name === dependency.name || (typeof alias === "string" && child.metadata.name === alias));
    return found ? [] : [dependency.name];
  });
}

export function toReleaseChart(chart: HelmChart): Record<string, unknown> {
  const lockData = chart.raw.get("Chart.lock");
  const lockDocument = lockData ? parseHelmYamlDocuments(lockData.toString("utf8"))[0] : undefined;
  const lock = lockDocument ? yamlDocumentValue(lockDocument) : undefined;
  const schema = chart.raw.get("values.schema.json");
  const schemaModTime = chart.rawModTimes?.get("values.schema.json");
  const chartModTime = chart.rawModTimes?.get("Chart.yaml");
  return {
    metadata: chart.metadata,
    ...(lock === undefined ? {} : { lock }),
    templates: chart.templates.map(chartFileToReleaseFile),
    values: chart.values,
    schema: schema?.toString("base64") ?? "",
    schemamodtime: schemaModTime === undefined ? "0001-01-01T00:00:00Z" : formatChartTimestamp(schemaModTime, chart.rawModTimesNanoseconds?.get("values.schema.json")),
    files: chart.files.map(chartFileToReleaseFile),
    ...(chartModTime === undefined ? {} : { modtime: formatChartTimestamp(chartModTime, chart.rawModTimesNanoseconds?.get("Chart.yaml")) }),
  };
}

function formatChartTimestamp(date: Date, nanoseconds?: bigint): string {
  const subMillisecondNanoseconds = nanoseconds === undefined ? 0 : Number((nanoseconds % 1_000_000n + 1_000_000n) % 1_000_000n);
  return formatLocalTimestamp(date, subMillisecondNanoseconds, true);
}

function chartFileToReleaseFile(file: ChartFile): Record<string, unknown> {
  return {
    name: file.name,
    data: file.data.toString("base64"),
    ...(file.modTime === undefined ? {} : { modtime: formatChartTimestamp(file.modTime, file.modTimeNanoseconds) }),
  };
}

export function renderHooks(rendered: ReadonlyMap<string, string>): readonly Record<string, unknown>[] {
  const hooks: Record<string, unknown>[] = [];
  for (const [source, content] of rendered) {
    if (path.posix.basename(source) === "NOTES.txt" || content.trim() === "") continue;
    for (const document of parseHelmYamlDocuments(content)) {
      if (document.errors.length > 0) throw document.errors[0];
      const object = yamlDocumentValue(document);
      if (!isRecord(object) || !isRecord(object.metadata) || !isRecord(object.metadata.annotations)) continue;
      const eventValue = object.metadata.annotations["helm.sh/hook"];
      if (typeof eventValue !== "string") continue;
      const events = eventValue.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
      if (events.some((event) => !isKnownHookEvent(event))) continue;
      const hookManifest = document.toString().replace(/^---\s*\n/u, "");
      hooks.push({
        name: isRecord(object.metadata) ? String(object.metadata.name ?? "") : "",
        kind: String(object.kind ?? ""),
        path: source,
        manifest: hookManifest,
        events,
        weight: Number.parseInt(String(object.metadata.annotations["helm.sh/hook-weight"] ?? "0"), 10) || 0,
        delete_policies: String(object.metadata.annotations["helm.sh/hook-delete-policy"] ?? "").toLowerCase().split(",").map((entry) => entry.trim()).filter(Boolean),
        output_log_policies: String(object.metadata.annotations["helm.sh/hook-output-log-policy"] ?? "").toLowerCase().split(",").map((entry) => entry.trim()).filter(Boolean),
        last_run: { phase: "" },
      });
    }
  }
  return hooks.sort((left, right) => Number(left.weight ?? 0) - Number(right.weight ?? 0) || String(left.name ?? "").localeCompare(String(right.name ?? "")));
}

export function hideSecretDocuments(manifest: string): string {
  const parts = manifest.split(/(^---[ \t]*(?:\r?\n|$))/mu);
  return parts.map((part, index) => {
    if (index % 2 === 1 || part.trim() === "") return part;
    try {
      const document = parseHelmYamlDocuments(part).find((candidate) => candidate.errors.length === 0);
      const object = document ? yamlDocumentValue(document) : undefined;
      if (!isRecord(object) || object.kind !== "Secret") return part;
      const sourceHeader = /^\s*(# Source:.*)$/mu.exec(part)?.[1];
      return `${sourceHeader === undefined ? "" : `${sourceHeader}\n`}# HIDDEN: The Secret output has been suppressed\n`;
    } catch {
      return part;
    }
  }).join("");
}

export async function executeReleaseHookEvent(
  api: KubernetesObjectApi,
  event: "pre-install" | "post-install" | "pre-delete" | "post-delete" | "pre-upgrade" | "post-upgrade" | "pre-rollback" | "post-rollback" | "test" | "test-success",
  record: HelmReleaseStorageRecord,
  options: InstallChartOptions,
  storage: WritableReleaseStorage,
): Promise<HelmReleaseStorageRecord> {
  const hooks = [...(record.hooks ?? [])].filter(isRecord);
  const selected = hooks
    .filter((hook) => Array.isArray(hook.events) && hook.events.includes(event) &&
      (options.includeHookNames === undefined || options.includeHookNames.length === 0 || options.includeHookNames.includes(String(hook.name ?? ""))) &&
      !(options.excludeHookNames ?? []).includes(String(hook.name ?? "")))
    .sort((left, right) => Number(left.weight ?? 0) - Number(right.weight ?? 0) || String(left.name ?? "").localeCompare(String(right.name ?? "")));
  let activeRecord = record;
  const successfulCleanup: Record<string, unknown>[][] = [];
  const successfulHooks: Array<{ hook: Record<string, unknown>; resources: Record<string, unknown>[] }> = [];
  for (const hook of selected) {
    const originalIndex = hooks.indexOf(hook);
    const declaredPolicies = Array.isArray(hook.delete_policies) ? hook.delete_policies.map(String) : [];
    const policies = declaredPolicies.length > 0 ? declaredPolicies : ["before-hook-creation"];
    const resourceObjects = parseResources(String(hook.manifest ?? ""));
    hooks[originalIndex] = { ...hook, delete_policies: policies };
    if (policies.includes("before-hook-creation")) await deleteReleaseHookResources(api, resourceObjects, options.timeoutMs ?? 300_000);

    const startedAt = formatLocalTimestamp(new Date());
    hooks[originalIndex] = { ...hooks[originalIndex], last_run: { started_at: startedAt, phase: "Running" } };
    activeRecord = { ...activeRecord, hooks };
    await storage.update(activeRecord, options);

    try {
      for (const resource of resourceObjects) await applyResource(api, resource, options, false);
      await waitForHookResources(api, resourceObjects, options.timeoutMs ?? 300_000);
      hooks[originalIndex] = {
        ...hooks[originalIndex],
        last_run: { started_at: startedAt, completed_at: formatLocalTimestamp(new Date()), phase: "Succeeded" },
      };
      activeRecord = { ...activeRecord, hooks };
      await storage.update(activeRecord, options);
      successfulHooks.push({ hook, resources: resourceObjects });
      if (policies.includes("hook-succeeded") && !options.deferHookCleanup) successfulCleanup.push(resourceObjects);
    } catch (error) {
      hooks[originalIndex] = {
        ...hooks[originalIndex],
        last_run: { started_at: startedAt, completed_at: formatLocalTimestamp(new Date()), phase: "Failed" },
      };
      activeRecord = { ...activeRecord, hooks };
      try {
        await storage.update(activeRecord, options);
      } catch {
        // Keep the hook error as the primary install failure.
      }
      await outputHookLogs(api, hook, resourceObjects, "hook-failed", options);
      for (const entry of successfulHooks.reverse()) await outputHookLogs(api, entry.hook, entry.resources, "hook-succeeded", options);
      if (policies.includes("hook-failed")) {
        try {
          await deleteReleaseHookResources(api, resourceObjects, options.timeoutMs ?? 300_000);
        } catch {
          // Keep the hook error as the primary install failure.
        }
      }
      for (const resources of successfulCleanup) {
        try {
          await deleteReleaseHookResources(api, resources, options.timeoutMs ?? 300_000);
        } catch {
          // Keep the hook failure as the primary error.
        }
      }
      throw new Error(`failed ${event}: warning: Hook ${event} ${String(hook.path ?? "")} failed: ${errorMessage(error)}`, { cause: error });
    }
  }
  for (const entry of successfulHooks.reverse()) await outputHookLogs(api, entry.hook, entry.resources, "hook-succeeded", options);
  for (const resources of successfulCleanup.reverse()) await deleteReleaseHookResources(api, resources, options.timeoutMs ?? 300_000);
  return activeRecord;
}

async function outputHookLogs(
  api: KubernetesObjectApi,
  hook: Record<string, unknown>,
  resources: readonly Record<string, unknown>[],
  policy: string,
  options: InstallChartOptions,
): Promise<void> {
  if (!options.onHookLog || !(api instanceof HelmKubernetesObjectApi) ||
    !Array.isArray(hook.output_log_policies) || !hook.output_log_policies.includes(policy)) return;
  for (const resource of resources) {
    if (resource.kind !== "Pod" && resource.kind !== "Job") continue;
    const metadata = isRecord(resource.metadata) ? resource.metadata : {};
    const name = String(metadata.name ?? "");
    const namespace = String(metadata.namespace || options.namespace || "default");
    try {
      const pods = await api.list("v1", "Pod", namespace, undefined, undefined, undefined,
        resource.kind === "Pod" ? `metadata.name=${name}` : undefined,
        resource.kind === "Job" ? `job-name=${name}` : undefined);
      for (const pod of pods.items) {
        const item = pod as unknown as Record<string, unknown>;
        const podName = isRecord(item.metadata) ? String(item.metadata.name ?? "") : "";
        const spec = isRecord(item.spec) ? item.spec : {};
        for (const container of Array.isArray(spec.containers) ? spec.containers.filter(isRecord) : []) {
          const containerName = String(container.name ?? "");
          options.onHookLog(await api.readPodLog(namespace, podName, containerName));
        }
      }
    } catch (error) {
      options.onHookLog(`Unable to read hook logs for ${name}: ${errorMessage(error)}\n`);
    }
  }
}

export async function deleteReleaseHookResources(api: KubernetesObjectApi, resources: readonly Record<string, unknown>[], timeoutMs: number): Promise<void> {
  for (const resource of resources) {
    if (resource.kind === "CustomResourceDefinition") continue;
    const current = await readResource(api, resource);
    if (!current) continue;
    await api.delete(resource as Parameters<KubernetesObjectApi["delete"]>[0], undefined, undefined, undefined, undefined, "Background");
    const startedAt = Date.now();
    while (await readResource(api, resource)) {
      if (Date.now() - startedAt >= timeoutMs) throw new Error(`timed out waiting for hook resource ${resourceString(resource)} to be deleted`);
      await delay(Math.min(250, Math.max(0, timeoutMs - (Date.now() - startedAt))));
    }
  }
}

async function waitForHookResources(api: KubernetesObjectApi, resources: readonly Record<string, unknown>[], timeoutMs: number): Promise<void> {
  const waitable = resources.filter((resource) => resource.kind === "Job" || resource.kind === "Pod");
  const startedAt = Date.now();
  for (const resource of waitable) {
    while (true) {
      const current = await readResource(api, resource);
      if (!current) throw new Error(`hook resource ${resourceString(resource)} was not found`);
      const status = isRecord(current.status) ? current.status : {};
      const conditions = Array.isArray(status.conditions) ? status.conditions.filter(isRecord) : [];
      const completeCondition = conditions.find((condition) => condition.type === "Complete" && condition.status === "True");
      const failedCondition = conditions.find((condition) => condition.type === "Failed" && condition.status === "True");
      if (resource.kind === "Job") {
        if (completeCondition) break;
        if (failedCondition) throw new Error(`hook Job ${resourceString(resource)} failed: ${String(failedCondition.reason ?? "")}`.trim());
      } else {
        if (status.phase === "Succeeded") break;
        if (status.phase === "Failed") throw new Error(`hook Pod ${resourceString(resource)} failed`);
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) throw new Error(`timed out waiting for hook resource ${resourceString(resource)}`);
      await delay(Math.min(500, Math.max(0, timeoutMs - elapsed)));
    }
  }
}

function isKnownHookEvent(value: string): boolean {
  return ["pre-install", "post-install", "pre-delete", "post-delete", "pre-upgrade", "post-upgrade", "pre-rollback", "post-rollback", "test", "test-success"].includes(value);
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  await sleep(milliseconds, undefined, signal === undefined ? undefined : { signal });
}

export function parseResources(manifest: string): Record<string, unknown>[] {
  const resources: Record<string, unknown>[] = [];
  const append = (object: unknown, inheritedVersion?: string, inheritedKind?: string): void => {
    if (object === null) return;
    if (!isRecord(object)) throw new Error("unable to build Kubernetes objects from release manifest: expected a mapping");
    const kind = typeof object.kind === "string" ? object.kind : inheritedKind;
    const apiVersion = typeof object.apiVersion === "string" ? object.apiVersion : inheritedVersion;
    if (kind?.endsWith("List") && Array.isArray(object.items)) {
      const itemKind = kind === "List" ? undefined : kind.slice(0, -4);
      for (const item of object.items) append(item, apiVersion, itemKind);
      return;
    }
    if (kind === undefined || !isRecord(object.metadata) || typeof object.metadata.name !== "string") {
      throw new Error("unable to build Kubernetes objects from release manifest: resource kind and metadata.name are required");
    }
    resources.push({ ...(apiVersion === undefined ? {} : { apiVersion }), ...object, kind });
  };
  for (const document of parseHelmYamlDocuments(manifest, true)) {
    if (document.errors.length > 0) throw document.errors[0];
    append(yamlDocumentValue(document, true));
  }
  return resources;
}

export function withReleaseMetadata(resource: Record<string, unknown>, releaseName: string, namespace: string): Record<string, unknown> {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const labels = isRecord(metadata.labels) ? metadata.labels : {};
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  return {
    ...resource,
    metadata: {
      ...metadata,
      labels: { ...labels, "app.kubernetes.io/managed-by": "Helm" },
      annotations: {
        ...annotations,
        "meta.helm.sh/release-name": releaseName,
        "meta.helm.sh/release-namespace": namespace,
      },
    },
  };
}

async function createNamespace(api: KubernetesObjectApi, namespace: string, serverSideApply: boolean): Promise<void> {
  const object = { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { name: namespace } } };
  try {
    if (serverSideApply) await api.patch(object, undefined, undefined, releaseFieldManager, false, PatchStrategy.ServerSideApply);
    else await api.create(object);
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
}

async function waitForCrds(api: KubernetesObjectApi, resources: readonly Record<string, unknown>[], timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  for (const resource of resources) {
    while (true) {
      const current = await readResource(api, resource);
      if (!current) throw new Error(`CustomResourceDefinition ${resourceString(resource)} was not found after creation`);
      const status = isRecord(current.status) ? current.status : {};
      const conditions = Array.isArray(status.conditions) ? status.conditions.filter(isRecord) : [];
      const established = conditions.some((condition) => condition.type === "Established" && condition.status === "True");
      const namesAccepted = conditions.some((condition) => condition.type === "NamesAccepted" && condition.status === "False");
      if (established || namesAccepted) break;
      if (Date.now() - startedAt >= timeoutMs) throw new Error(`timed out waiting for CustomResourceDefinition ${resourceString(resource)} to be established`);
      await delay(Math.min(250, Math.max(0, timeoutMs - (Date.now() - startedAt))));
    }
  }
}

export async function waitForResources(
  api: KubernetesObjectApi,
  resources: readonly Record<string, unknown>[],
  timeoutMs: number,
  waitForJobs: boolean,
  strategy: HelmWaitStrategy = "legacy",
  kubeConfig?: KubeConfig,
  rateLimiter?: KubernetesRequestRateLimiter,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (strategy === "hookOnly") return;
  if (strategy === "watcher") {
    if (!kubeConfig) throw new Error("Kubernetes configuration is required for watcher wait strategy");
    const watcher = new Watch(kubeConfig);
    const deadline = Date.now() + timeoutMs;
    const controllers = new Set<AbortController>();
    const watcherRateLimiter = rateLimiter ?? getHelmKubeRequestRateLimiter();
    try {
      await Promise.all(resources.map((resource) => waitForWatchedResource(api, watcher, resource, waitForJobs, deadline, controllers, watcherRateLimiter, signal)));
    } catch (error) {
      for (const controller of controllers) controller.abort();
      throw error;
    }
    return;
  }

  const waitable = resources.filter((resource) => isWaitableKind(String(resource.kind ?? ""), waitForJobs));
  const startedAt = Date.now();
  for (const resource of waitable) {
    while (true) {
      signal?.throwIfAborted();
      const current = await readResource(api, resource);
      if (!current) throw new Error(`resource ${resourceString(resource)} was not found while waiting for readiness`);
      const failure = resourceReadinessFailure(resource, current, waitForJobs, "legacy");
      if (failure) throw new Error(failure);
      if (await isResourceReady(api, resource, current, waitForJobs, "legacy")) break;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) throw new Error(`timed out waiting for the condition on ${resourceString(resource)}`);
      await delay(Math.min(2_000, Math.max(0, timeoutMs - elapsed)), signal);
    }
  }
}

async function waitForWatchedResource(
  api: KubernetesObjectApi,
  watcher: Watch,
  resource: Record<string, unknown>,
  waitForJobs: boolean,
  deadline: number,
  controllers: Set<AbortController>,
  rateLimiter: KubernetesRequestRateLimiter,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let current = await readResource(api, resource);
  if (!current) throw new Error(`resource ${resourceString(resource)} was not found while waiting for readiness`);
  while (true) {
    const failure = resourceReadinessFailure(resource, current, waitForJobs, "watcher");
    if (failure) throw new Error(failure);
    if (await isResourceReady(api, resource, current, waitForJobs, "watcher")) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`timed out waiting for the condition on ${resourceString(resource)}`);
    const metadata = isRecord(current.metadata) ? current.metadata : {};
    const name = String(metadata.name ?? "");
    if (name === "") throw new Error(`resource ${resourceString(resource)} has no name while waiting for readiness`);
    const watchPath = await getResourceWatchPath(api, resource);
    await waitForWatchRateLimit(rateLimiter, deadline, resource, signal);
    const outcome = await new Promise<"ready" | "reconnect">((resolve, reject) => {
      let controller: AbortController | undefined;
      let settled = false;
      const timer = setTimeout(() => finish(new Error(`timed out waiting for the condition on ${resourceString(resource)}`)), Math.max(1, remaining));
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (controller) {
          controllers.delete(controller);
          controller.abort();
        }
      };
      const finish = (error?: Error, result?: "ready" | "reconnect"): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(result ?? "reconnect");
      };
      const onAbort = (): void => finish(signal?.reason instanceof Error ? signal.reason : new Error("release operation interrupted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      const watchError = (error: unknown): void => {
        const statusCode = isRecord(error) ? Number(error.statusCode ?? error.code) : undefined;
        const errorName = error instanceof Error ? error.name : "";
        if (statusCode === 410 || errorName === "TimeoutError") finish(undefined, "reconnect");
        else if (error instanceof Error) finish(error);
        else finish(new Error(String(error)));
      };
      void watcher.watch(
        watchPath,
        {
          fieldSelector: `metadata.name=${name}`,
          resourceVersion: String(metadata.resourceVersion ?? "0"),
          timeoutSeconds: Math.max(1, Math.ceil(remaining / 1_000)),
        },
        (phase, eventResource) => {
          if (phase === "ERROR") {
            const status = isRecord(eventResource) ? eventResource : {};
            if (Number(status.code) === 410) finish(undefined, "reconnect");
            else finish(new Error(String(status.message ?? `watch failed for ${resourceString(resource)}`)));
            return;
          }
          if (phase === "DELETED") {
            finish(new Error(`resource ${resourceString(resource)} was deleted while waiting for readiness`));
            return;
          }
          if (phase !== "ADDED" && phase !== "MODIFIED") return;
          if (!isRecord(eventResource)) return;
          void (async () => {
            const failure = resourceReadinessFailure(resource, eventResource, waitForJobs, "watcher");
            if (failure) finish(new Error(failure));
            else if (await isResourceReady(api, resource, eventResource, waitForJobs, "watcher")) finish(undefined, "ready");
          })().catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
        },
        watchError,
      ).then((activeController) => {
        controller = activeController;
        if (settled) activeController.abort();
        else controllers.add(activeController);
      }, watchError);
    });
    if (outcome === "ready") return;
    current = await readResource(api, resource);
    if (!current) throw new Error(`resource ${resourceString(resource)} was not found while waiting for readiness`);
  }
}

async function waitForWatchRateLimit(
  rateLimiter: KubernetesRequestRateLimiter,
  deadline: number,
  resource: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`timed out waiting for the condition on ${resourceString(resource)}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out waiting for the condition on ${resourceString(resource)}`)), Math.max(1, remaining));
  try {
    await rateLimiter.wait(signal ? AbortSignal.any([controller.signal, signal]) : controller.signal);
  } catch (error) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for the condition on ${resourceString(resource)}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function getResourceWatchPath(api: KubernetesObjectApi, resource: Record<string, unknown>): Promise<string> {
  const dynamicApi = api as unknown as {
    specUriPath(spec: Record<string, unknown>, action: "read"): Promise<string>;
  };
  const resourcePath = await dynamicApi.specUriPath(resource, "read");
  const separator = resourcePath.lastIndexOf("/");
  if (separator <= 0) throw new Error(`unable to determine watch path for ${resourceString(resource)}`);
  return resourcePath.slice(0, separator);
}

function isWaitableKind(kind: string, waitForJobs: boolean): boolean {
  return ["Pod", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "ReplicationController", "PersistentVolumeClaim", "Service", "CustomResourceDefinition"].includes(kind) || (kind === "Job" && waitForJobs);
}

async function isResourceReady(api: KubernetesObjectApi, resource: Record<string, unknown>, current: Record<string, unknown>, waitForJobs: boolean, strategy: "legacy" | "watcher"): Promise<boolean> {
  const kind = String(resource.kind ?? "");
  if (strategy === "legacy" && kind === "Deployment") return legacyDeploymentReady(api, resource, current);
  if (strategy === "legacy" && (kind === "ReplicaSet" || kind === "ReplicationController")) {
    const spec = isRecord(current.spec) ? current.spec : {};
    const metadata = isRecord(current.metadata) ? current.metadata : {};
    const status = isRecord(current.status) ? current.status : {};
    if (!legacyGenerationObserved(metadata, status)) return false;
    const namespace = typeof metadata.namespace === "string" ? metadata.namespace : resourceNamespace(resource);
    const selector = getResourceLabelSelector(spec.selector);
    const pods = await listResources(api, "v1", "Pod", namespace, selector);
    const podResource = { apiVersion: "v1", kind: "Pod", metadata: {} };
    return pods.every((pod) => isResourceReadySnapshot(podResource, pod, false, "legacy"));
  }
  const ready = isResourceReadySnapshot(resource, current, waitForJobs, strategy);
  if (strategy === "watcher" && kind === "Deployment") {
    await readDeploymentGeneratedResources(api, resource, current);
  }
  if (strategy === "watcher" && (kind === "StatefulSet" || kind === "ReplicaSet")) {
    const pods = await listGeneratedPods(api, resource, current);
    if (!ready) {
      const failedPods = pods.filter(isWatcherPodFailure);
      if (failedPods.length > 0) throw new Error(`${kind} ${resourceString(resource)} failed: ${failedPods.length} pods have failed`);
    }
  }
  return ready;
}

function isResourceReadySnapshot(resource: Record<string, unknown>, current: Record<string, unknown>, waitForJobs: boolean, strategy: "legacy" | "watcher"): boolean {
  const kind = String(resource.kind ?? "");
  const spec = isRecord(current.spec) ? current.spec : {};
  const status = isRecord(current.status) ? current.status : {};
  const metadata = isRecord(current.metadata) ? current.metadata : {};
  const conditions = Array.isArray(status.conditions) ? status.conditions.filter(isRecord) : [];
  const desired = typeof spec.replicas === "number" ? spec.replicas : 1;
  const ready = numberField(status, "readyReplicas");
  const generation = typeof metadata.generation === "number" ? metadata.generation : undefined;
  const observed = typeof status.observedGeneration === "number" ? status.observedGeneration : undefined;
  if (strategy === "legacy") {
    if (kind === "Pod") return hasCondition(conditions, "Ready", "True");
    if (kind === "Job") return !waitForJobs || typeof spec.completions !== "number" || numberField(status, "succeeded") >= spec.completions;
    if (kind === "Deployment") {
      if (spec.paused === true) return true;
      if (!legacyGenerationObserved(metadata, status)) return false;
      const expectedReady = Math.max(0, desired - deploymentMaxUnavailable(spec, desired));
      return numberField(status, "updatedReplicas") >= expectedReady && ready >= expectedReady;
    }
    if (kind === "StatefulSet") {
      if (!legacyGenerationObserved(metadata, status)) return false;
      const updateStrategy = isRecord(spec.updateStrategy) ? spec.updateStrategy : {};
      if (typeof updateStrategy.type === "string" && updateStrategy.type !== "RollingUpdate") return true;
      const rollingUpdate = isRecord(updateStrategy.rollingUpdate) ? updateStrategy.rollingUpdate : {};
      const partition = typeof rollingUpdate.partition === "number" ? rollingUpdate.partition : 0;
      if (numberField(status, "updatedReplicas") < desired - partition || ready !== desired) return false;
      return partition !== 0 || status.currentRevision === status.updateRevision;
    }
    if (kind === "DaemonSet") {
      if (!legacyGenerationObserved(metadata, status)) return false;
      const updateStrategy = isRecord(spec.updateStrategy) ? spec.updateStrategy : {};
      if (typeof updateStrategy.type === "string" && updateStrategy.type !== "RollingUpdate") return true;
      const desiredPods = numberField(status, "desiredNumberScheduled");
      const rollingUpdate = isRecord(updateStrategy.rollingUpdate) ? updateStrategy.rollingUpdate : {};
      const maxUnavailable = scaledValue(rollingUpdate.maxUnavailable, desiredPods, true, 1);
      return numberField(status, "updatedNumberScheduled") === desiredPods && numberField(status, "numberReady") >= desiredPods - maxUnavailable;
    }
    if (kind === "ReplicaSet" || kind === "ReplicationController") return legacyGenerationObserved(metadata, status) && ready >= desired;
    if (kind === "PersistentVolumeClaim") return status.phase === "Bound";
    if (kind === "Service") return isLegacyServiceReady(spec, status);
    if (kind === "CustomResourceDefinition") return hasCondition(conditions, "Established", "True") || hasCondition(conditions, "NamesAccepted", "False");
    return true;
  }

  if (typeof metadata.deletionTimestamp === "string" && metadata.deletionTimestamp !== "") return false;
  if (generation !== undefined && observed !== undefined && observed !== generation) return false;
  if (conditions.some((condition) => condition.type === "Reconciling" && condition.status === "True")) return false;
  if (kind === "Deployment" && spec.paused === true) return true;
  if (kind === "Pod") {
    if (status.phase === "Succeeded" || status.phase === "Failed") return true;
    return status.phase === "Running" && hasCondition(conditions, "Ready", "True");
  }
  if (kind === "Job") return hasCondition(conditions, "Complete", "True") || (!waitForJobs && typeof status.startTime === "string" && status.startTime !== "");
  if (kind === "Deployment") {
    const statusReplicas = numberField(status, "replicas");
    const updated = numberField(status, "updatedReplicas");
    const available = numberField(status, "availableReplicas");
    const progressing = typeof spec.progressDeadlineSeconds !== "number" || conditions.some((condition) =>
      condition.type === "Progressing" && condition.status === "True" && condition.reason === "NewReplicaSetAvailable");
    return statusReplicas >= desired && updated >= desired && statusReplicas <= desired && updated <= available && ready >= desired && progressing && hasCondition(conditions, "Available", "True");
  }
  if (kind === "StatefulSet") {
    const updateStrategy = isRecord(spec.updateStrategy) ? spec.updateStrategy : {};
    if (updateStrategy.type === "OnDelete") return true;
    const statusReplicas = numberField(status, "replicas");
    if (statusReplicas < desired || ready < desired || statusReplicas > desired) return false;
    const rollingUpdate = isRecord(updateStrategy.rollingUpdate) ? updateStrategy.rollingUpdate : {};
    const partition = typeof rollingUpdate.partition === "number" ? rollingUpdate.partition : -1;
    if (partition !== -1) return numberField(status, "updatedReplicas") >= desired - partition;
    return numberField(status, "currentReplicas") >= desired && status.currentRevision === status.updateRevision;
  }
  if (kind === "DaemonSet") {
    if (generation === undefined || observed === undefined || observed !== generation || typeof status.desiredNumberScheduled !== "number") return false;
    const desiredPods = status.desiredNumberScheduled;
    return numberField(status, "currentNumberScheduled") >= desiredPods && numberField(status, "updatedNumberScheduled") >= desiredPods && numberField(status, "numberAvailable") >= desiredPods && numberField(status, "numberReady") >= desiredPods;
  }
  if (kind === "ReplicaSet") {
    if (hasCondition(conditions, "ReplicaFailure", "True")) return false;
    return numberField(status, "fullyLabeledReplicas") >= desired && numberField(status, "availableReplicas") >= desired && ready >= desired && numberField(status, "replicas") <= desired;
  }
  if (kind === "PersistentVolumeClaim") return status.phase === "Bound";
  if (kind === "Service") return String(spec.type ?? "ClusterIP") !== "LoadBalancer" || (typeof spec.clusterIP === "string" && spec.clusterIP !== "");
  if (kind === "CustomResourceDefinition") return hasCondition(conditions, "Established", "True");
  if (["Secret", "ConfigMap", "CronJob", "PodDisruptionBudget"].includes(kind)) return true;
  const readyCondition = conditions.find((condition) => condition.type === "Ready");
  return readyCondition === undefined || readyCondition.status === "True";
}

async function legacyDeploymentReady(api: KubernetesObjectApi, resource: Record<string, unknown>, current: Record<string, unknown>): Promise<boolean> {
  const spec = isRecord(current.spec) ? current.spec : {};
  const metadata = isRecord(current.metadata) ? current.metadata : {};
  const status = isRecord(current.status) ? current.status : {};
  if (spec.paused === true) return true;
  if (!legacyGenerationObserved(metadata, status)) return false;
  const namespace = typeof metadata.namespace === "string" ? metadata.namespace : resourceNamespace(resource);
  const selector = getResourceLabelSelector(spec.selector);
  const replicaSets = await listResources(api, "apps/v1", "ReplicaSet", namespace, selector);
  const template = spec.template;
  const deploymentUid = typeof metadata.uid === "string" ? metadata.uid : undefined;
  const matchingReplicaSets = replicaSets.filter((replicaSet) => {
    const replicaSetMetadata = isRecord(replicaSet.metadata) ? replicaSet.metadata : {};
    const ownerReferences = Array.isArray(replicaSetMetadata.ownerReferences) ? replicaSetMetadata.ownerReferences.filter(isRecord) : [];
    const controlledByDeployment = deploymentUid !== undefined && ownerReferences.some((owner) =>
      owner.kind === "Deployment" && owner.uid === deploymentUid && owner.controller === true);
    const replicaSetSpec = isRecord(replicaSet.spec) ? replicaSet.spec : {};
    return controlledByDeployment && podTemplatesEqualIgnoringHash(template, replicaSetSpec.template);
  });
  matchingReplicaSets.sort(compareReplicaSetCreationOrder);
  const newReplicaSet = matchingReplicaSets[0];
  if (!newReplicaSet) return false;
  const replicaSetMetadata = isRecord(newReplicaSet.metadata) ? newReplicaSet.metadata : {};
  const replicaSetStatus = isRecord(newReplicaSet.status) ? newReplicaSet.status : {};
  if (!legacyGenerationObserved(replicaSetMetadata, replicaSetStatus)) return false;
  const desired = typeof spec.replicas === "number" ? spec.replicas : 1;
  const expectedReady = Math.max(0, desired - deploymentMaxUnavailable(spec, desired));
  return numberField(replicaSetStatus, "readyReplicas") >= expectedReady;
}

async function readDeploymentGeneratedResources(api: KubernetesObjectApi, resource: Record<string, unknown>, current: Record<string, unknown>): Promise<void> {
  const spec = isRecord(current.spec) ? current.spec : {};
  const metadata = isRecord(current.metadata) ? current.metadata : {};
  const namespace = typeof metadata.namespace === "string" ? metadata.namespace : resourceNamespace(resource);
  const replicaSets = await listResources(api, "apps/v1", "ReplicaSet", namespace, getResourceLabelSelector(spec.selector));
  for (const replicaSet of replicaSets) await listGeneratedPods(api, replicaSet, replicaSet, namespace);
}

async function listGeneratedPods(
  api: KubernetesObjectApi,
  resource: Record<string, unknown>,
  current: Record<string, unknown>,
  fallbackNamespace?: string,
): Promise<Record<string, unknown>[]> {
  const spec = isRecord(current.spec) ? current.spec : {};
  const metadata = isRecord(current.metadata) ? current.metadata : {};
  const namespace = typeof metadata.namespace === "string" ? metadata.namespace : fallbackNamespace ?? resourceNamespace(resource);
  return listResources(api, "v1", "Pod", namespace, getResourceLabelSelector(spec.selector));
}

function isWatcherPodFailure(pod: Record<string, unknown>): boolean {
  const metadata = isRecord(pod.metadata) ? pod.metadata : {};
  if (typeof metadata.deletionTimestamp === "string" && metadata.deletionTimestamp !== "") return false;
  const status = isRecord(pod.status) ? pod.status : {};
  if (typeof metadata.generation === "number" && typeof status.observedGeneration === "number" && metadata.generation !== status.observedGeneration) return false;
  const conditions = Array.isArray(status.conditions) ? status.conditions.filter(isRecord) : [];
  const genericCondition = conditions.find((condition) =>
    (condition.type === "Reconciling" || condition.type === "Stalled") && condition.status === "True");
  if (genericCondition?.type === "Reconciling") return false;
  if (genericCondition?.type === "Stalled") return true;
  return status.phase === "Running" && !hasCondition(conditions, "Ready", "True") && hasCrashLoopingContainer(pod);
}

async function listResources(
  api: KubernetesObjectApi,
  apiVersion: string,
  kind: string,
  namespace: string | undefined,
  labelSelector: string,
): Promise<Record<string, unknown>[]> {
  const resources: Record<string, unknown>[] = [];
  let continueToken: string | undefined;
  do {
    const page = await api.list(apiVersion, kind, namespace, undefined, undefined, undefined, undefined, labelSelector || undefined, 500, continueToken);
    const pageRecord = page as unknown as Record<string, unknown>;
    const items = Array.isArray(pageRecord.items) ? pageRecord.items.filter(isRecord) : [];
    resources.push(...items);
    const pageMetadata = isRecord(pageRecord.metadata) ? pageRecord.metadata : {};
    const nextToken = typeof pageMetadata.continue === "string" && pageMetadata.continue !== "" ? pageMetadata.continue : undefined;
    if (nextToken !== undefined && nextToken === continueToken) throw new Error(`Kubernetes ${kind} list returned a repeated continuation token`);
    continueToken = nextToken;
  } while (continueToken !== undefined);
  return resources;
}

function getResourceLabelSelector(selectorValue: unknown): string {
  if (!isRecord(selectorValue)) throw new Error("resource selector is missing or invalid");
  const hasSelectorShape = "matchLabels" in selectorValue || "matchExpressions" in selectorValue;
  const labelMap = hasSelectorShape
    ? selectorValue.matchLabels === undefined ? {} : selectorValue.matchLabels
    : selectorValue;
  if (!isRecord(labelMap)) throw new Error("resource selector matchLabels must be a mapping");
  const requirements: string[] = [];
  for (const [key, value] of Object.entries(labelMap)) {
    if (typeof value !== "string") throw new Error(`resource selector label ${key} must be a string`);
    requirements.push(`${key}=${value}`);
  }
  const expressions = selectorValue.matchExpressions;
  if (expressions !== undefined && !Array.isArray(expressions)) throw new Error("resource selector matchExpressions must be a list");
  for (const expressionValue of Array.isArray(expressions) ? expressions : []) {
    if (!isRecord(expressionValue) || typeof expressionValue.key !== "string" || typeof expressionValue.operator !== "string") {
      throw new Error("resource selector expression is invalid");
    }
    const values = Array.isArray(expressionValue.values) ? expressionValue.values.filter((value): value is string => typeof value === "string") : [];
    if (expressionValue.operator === "In" || expressionValue.operator === "NotIn") {
      const operator = expressionValue.operator === "In" ? "in" : "notin";
      requirements.push(`${expressionValue.key} ${operator} (${values.join(",")})`);
    } else if (expressionValue.operator === "Exists") requirements.push(expressionValue.key);
    else if (expressionValue.operator === "DoesNotExist") requirements.push(`!${expressionValue.key}`);
    else throw new Error(`unsupported resource selector operator ${JSON.stringify(expressionValue.operator)}`);
  }
  return requirements.join(",");
}

function resourceNamespace(resource: Record<string, unknown>): string | undefined {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  return typeof metadata.namespace === "string" ? metadata.namespace : undefined;
}

function podTemplatesEqualIgnoringHash(left: unknown, right: unknown): boolean {
  if (!isRecord(left) || !isRecord(right)) return false;
  const normalizedLeft = structuredClone(left);
  const normalizedRight = structuredClone(right);
  for (const template of [normalizedLeft, normalizedRight]) {
    const metadata = isRecord(template.metadata) ? template.metadata : {};
    const labels = isRecord(metadata.labels) ? metadata.labels : {};
    delete labels["pod-template-hash"];
  }
  return isDeepStrictEqual(normalizedLeft, normalizedRight);
}

function compareReplicaSetCreationOrder(left: Record<string, unknown>, right: Record<string, unknown>): number {
  const leftMetadata = isRecord(left.metadata) ? left.metadata : {};
  const rightMetadata = isRecord(right.metadata) ? right.metadata : {};
  const leftTime = typeof leftMetadata.creationTimestamp === "string" ? Date.parse(leftMetadata.creationTimestamp) : Number.NaN;
  const rightTime = typeof rightMetadata.creationTimestamp === "string" ? Date.parse(rightMetadata.creationTimestamp) : Number.NaN;
  const normalizedLeftTime = Number.isFinite(leftTime) ? leftTime : 0;
  const normalizedRightTime = Number.isFinite(rightTime) ? rightTime : 0;
  if (normalizedLeftTime !== normalizedRightTime) return normalizedLeftTime - normalizedRightTime;
  const leftName = typeof leftMetadata.name === "string" ? leftMetadata.name : "";
  const rightName = typeof rightMetadata.name === "string" ? rightMetadata.name : "";
  return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
}

function resourceReadinessFailure(resource: Record<string, unknown>, current: Record<string, unknown>, waitForJobs: boolean, strategy: "legacy" | "watcher"): string | undefined {
  const kind = String(resource.kind ?? "Resource");
  const spec = isRecord(current.spec) ? current.spec : {};
  const status = isRecord(current.status) ? current.status : {};
  const conditions = Array.isArray(status.conditions) ? status.conditions.filter(isRecord) : [];
  const metadata = isRecord(current.metadata) ? current.metadata : {};
  const generation = typeof metadata.generation === "number" ? metadata.generation : undefined;
  const observed = typeof status.observedGeneration === "number" ? status.observedGeneration : undefined;
  if (strategy === "legacy") {
    if (kind === "Job" && waitForJobs) {
      const backoffLimit = typeof spec.backoffLimit === "number" ? spec.backoffLimit : 6;
      if (numberField(status, "failed") > backoffLimit) return `Job ${resourceString(resource)} failed`;
    }
    return undefined;
  }
  if (typeof metadata.deletionTimestamp === "string" && metadata.deletionTimestamp !== "") return undefined;
  if (generation !== undefined && observed !== undefined && observed !== generation) return undefined;
  const genericCondition = conditions.find((condition) =>
    (condition.type === "Reconciling" || condition.type === "Stalled") && condition.status === "True");
  if (genericCondition?.type === "Reconciling") return undefined;
  if (genericCondition?.type === "Stalled") {
    const reason = genericCondition.reason ? `: ${String(genericCondition.reason)}` : "";
    const message = genericCondition.message ? ` ${String(genericCondition.message)}` : "";
    return `${kind} ${resourceString(resource)} failed${reason}${message}`;
  }
  if (kind === "Job") {
    const failedCondition = conditions.find((condition) => condition.type === "Failed" && condition.status === "True");
    if (failedCondition) return `Job ${resourceString(resource)} failed${failedCondition.reason ? `: ${String(failedCondition.reason)}` : ""}`;
  }
  if (kind === "Deployment" && conditions.some((condition) => condition.type === "Progressing" && condition.reason === "ProgressDeadlineExceeded")) {
    return `Deployment ${resourceString(resource)} failed: ProgressDeadlineExceeded`;
  }
  if (kind === "Pod") {
    const phase = status.phase;
    if (phase === "Running" && !hasCondition(conditions, "Ready", "True") && hasCrashLoopingContainer(current)) {
      return `Pod ${resourceString(resource)} failed: ContainerCrashLooping`;
    }
    const unschedulable = phase === "Pending" && conditions.some((condition) => condition.type === "PodScheduled" && condition.status === "False" && condition.reason === "Unschedulable");
    const createdAt = typeof metadata.creationTimestamp === "string" ? Date.parse(metadata.creationTimestamp) : Number.NaN;
    if (unschedulable && Number.isFinite(createdAt) && Date.now() - createdAt >= 15_000) return `Pod ${resourceString(resource)} failed: PodUnschedulable`;
  }
  if (kind === "CustomResourceDefinition") {
    const namesRejected = conditions.find((condition) => condition.type === "NamesAccepted" && condition.status === "False");
    const establishmentFailed = conditions.find((condition) => condition.type === "Established" && condition.status === "False" && condition.reason !== "Installing");
    const failure = namesRejected ?? establishmentFailed;
    if (failure) return `CustomResourceDefinition ${resourceString(resource)} failed${failure.reason ? `: ${String(failure.reason)}` : ""}`;
  }
  return undefined;
}

function hasCrashLoopingContainer(resource: Record<string, unknown>): boolean {
  const status = isRecord(resource.status) ? resource.status : {};
  const containerStatuses = Array.isArray(status.containerStatuses) ? status.containerStatuses.filter(isRecord) : [];
  return containerStatuses.some((container) => {
    const state = isRecord(container.state) ? container.state : {};
    const waiting = isRecord(state.waiting) ? state.waiting : {};
    return waiting.reason === "CrashLoopBackOff";
  });
}

function numberField(record: Record<string, unknown>, field: string): number {
  return typeof record[field] === "number" ? record[field] as number : 0;
}

function hasCondition(conditions: readonly Record<string, unknown>[], type: string, status: string): boolean {
  return conditions.some((condition) => condition.type === type && condition.status === status);
}

function legacyGenerationObserved(metadata: Record<string, unknown>, status: Record<string, unknown>): boolean {
  const generation = typeof metadata.generation === "number" ? metadata.generation : 0;
  const observed = typeof status.observedGeneration === "number" ? status.observedGeneration : 0;
  return observed === generation;
}

function scaledValue(value: unknown, desired: number, roundUp: boolean, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  if (typeof value !== "string") return fallback;
  if (!value.endsWith("%")) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
  }
  const percentage = Number(value.slice(0, -1));
  if (!Number.isFinite(percentage)) return fallback;
  const scaled = desired * percentage / 100;
  return Math.max(0, roundUp ? Math.ceil(scaled) : Math.floor(scaled));
}

function deploymentMaxUnavailable(spec: Record<string, unknown>, desired: number): number {
  if (desired === 0) return 0;
  const strategy = isRecord(spec.strategy) ? spec.strategy : {};
  if (typeof strategy.type === "string" && strategy.type !== "RollingUpdate") return 0;
  const rollingUpdate = isRecord(strategy.rollingUpdate) ? strategy.rollingUpdate : {};
  const maxUnavailable = scaledValue(rollingUpdate.maxUnavailable, desired, false, Math.floor(desired * 0.25));
  const maxSurge = scaledValue(rollingUpdate.maxSurge, desired, true, Math.ceil(desired * 0.25));
  if (maxUnavailable === 0 && maxSurge === 0) return 1;
  return Math.min(desired, maxUnavailable);
}

function isLegacyServiceReady(spec: Record<string, unknown>, status: Record<string, unknown>): boolean {
  const serviceType = String(spec.type ?? "ClusterIP");
  if (serviceType === "ExternalName") return true;
  if (typeof spec.clusterIP !== "string" || spec.clusterIP === "") return false;
  if (serviceType !== "LoadBalancer") return true;
  if (Array.isArray(spec.externalIPs) && spec.externalIPs.length > 0) return true;
  const loadBalancer = isRecord(status.loadBalancer) ? status.loadBalancer : {};
  return Array.isArray(loadBalancer.ingress) && loadBalancer.ingress.length > 0;
}

export async function readResource(api: KubernetesObjectApi, resource: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  try {
    const result = await api.read({
      apiVersion: String(resource.apiVersion ?? "v1"),
      kind: String(resource.kind ?? ""),
      metadata: {
        name: String(metadata.name ?? ""),
        ...(typeof metadata.namespace === "string" ? { namespace: metadata.namespace } : {}),
      },
    } as Parameters<KubernetesObjectApi["read"]>[0]);
    return result as Record<string, unknown>;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

export async function applyResource(
  api: KubernetesObjectApi,
  resource: Record<string, unknown>,
  options: InstallChartOptions,
  dryRun: boolean,
  existing?: Record<string, unknown>,
  previous?: Record<string, unknown>,
): Promise<void> {
  if (options.forceReplace && existing) {
    if (options.forceConflicts) throw new Error("forceReplace cannot be used with forceConflicts");
    if (options.serverSideApply !== false) throw new Error("forceReplace cannot be used with serverSideApply");
    const metadata = isRecord(resource.metadata) ? resource.metadata : {};
    const existingMetadata = isRecord(existing.metadata) ? existing.metadata : {};
    const resourceVersion = typeof existingMetadata.resourceVersion === "string" ? existingMetadata.resourceVersion : undefined;
    await api.replace({
      ...resource,
      metadata: { ...metadata, ...(resourceVersion === undefined ? {} : { resourceVersion }) },
    } as Parameters<KubernetesObjectApi["replace"]>[0], undefined, dryRun ? "All" : undefined, releaseFieldManager);
    return;
  }
  if (options.serverSideApply === false) {
    if (existing) {
      const patch = createResourceMergePatch(previous ?? {}, resource, existing);
      if (Object.keys(patch).length === 0) return;
      const metadata = isRecord(existing.metadata) ? existing.metadata : {};
      if (typeof metadata.resourceVersion === "string") {
        patch.metadata = { ...(isRecord(patch.metadata) ? patch.metadata : {}), resourceVersion: metadata.resourceVersion };
      }
      if (!(api instanceof HelmKubernetesObjectApi)) throw new Error("client-side updates require the Helm Kubernetes client");
      await api.patchDocument(resource, patch, dryRun, releaseFieldManager);
    } else if (dryRun) await api.create(resource, undefined, "All");
    else await api.create(resource);
    return;
  }
  await api.patch(
    resource,
    undefined,
    dryRun ? "All" : undefined,
    releaseFieldManager,
    options.forceConflicts ?? false,
    PatchStrategy.ServerSideApply,
  );
}

function validateReleaseLabels(labels: Readonly<Record<string, string>>): void {
  const systemLabels = ["name", "owner", "status", "version", "createdAt", "modifiedAt"];
  if (systemLabels.some((label) => Object.hasOwn(labels, label))) {
    throw new Error(`user supplied labels contains system reserved label name. System labels: [${systemLabels.join(" ")}]`);
  }
}

function checkResourceOwnership(resource: Record<string, unknown>, releaseName: string, releaseNamespace: string): void {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  const labels = isRecord(metadata.labels) ? metadata.labels : {};
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  const errors: string[] = [];
  if (labels["app.kubernetes.io/managed-by"] !== "Helm") {
    errors.push('label validation error: missing or invalid "app.kubernetes.io/managed-by": must equal "Helm"');
  }
  if (annotations["meta.helm.sh/release-name"] !== releaseName) {
    errors.push(`annotation validation error: missing or invalid "meta.helm.sh/release-name": must equal "${releaseName}"`);
  }
  if (annotations["meta.helm.sh/release-namespace"] !== releaseNamespace) {
    errors.push(`annotation validation error: missing or invalid "meta.helm.sh/release-namespace": must equal "${releaseNamespace}"`);
  }
  if (errors.length === 0) return;
  throw new Error(`${resourceString(resource)} exists and cannot be imported into the current release: invalid ownership metadata; ${errors.join("; ")}`);
}

function resourceString(resource: Record<string, unknown>): string {
  const metadata = isRecord(resource.metadata) ? resource.metadata : {};
  return `${String(resource.kind ?? "resource")} "${String(metadata.name ?? "")}" in namespace "${String(metadata.namespace ?? "default")}"`;
}

export async function validateInstallResources(
  api: KubernetesObjectApi,
  resources: readonly Record<string, unknown>[],
  options: HelmReleaseStorageOptions & {
    readonly releaseName: string;
    readonly disableOpenApiValidation?: boolean;
    readonly takeOwnership?: boolean;
    readonly isUpgrade?: boolean;
  },
): Promise<Map<Record<string, unknown>, Record<string, unknown> | undefined>> {
  const existing = new Map<Record<string, unknown>, Record<string, unknown> | undefined>();
  if (!options.disableOpenApiValidation) {
    validateKubernetesResources(resources, await fetchKubernetesOpenApiV2(options));
  }
  if (options.isUpgrade) return existing;
  await processResourceBatches(resources, async (resource) => {
    const current = await readResource(api, resource);
    if (current && !options.takeOwnership) checkResourceOwnership(current, options.releaseName, options.namespace ?? "default");
    existing.set(resource, current);
  });
  return existing;
}

async function processResourceBatches(
  resources: readonly Record<string, unknown>[],
  operation: (resource: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  let start = 0;
  while (start < resources.length) {
    const first = resources[start];
    let end = start + 1;
    while (end < resources.length && end - start < 16 &&
      resources[end]?.apiVersion === first?.apiVersion && resources[end]?.kind === first?.kind) end += 1;
    const results = await Promise.allSettled(resources.slice(start, end).map(operation));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    start = end;
  }
}

function toStoredRelease(record: HelmReleaseStorageRecord): HelmStoredRelease {
  const chart = isRecord(record.chart) && isRecord(record.chart.metadata) ? record.chart : undefined;
  const chartMetadata = chart && isRecord(chart.metadata) ? chart.metadata : {};
  const storedChart: HelmStoredReleaseChart | undefined = chart ? {
    ...chart,
    metadata: chartMetadata,
    values: isRecord(chart.values) ? chart.values as Values : {},
    dependencies: Array.isArray(chart.dependencies)
      ? chart.dependencies.flatMap((dependency) => isRecord(dependency) ? [dependency as unknown as HelmStoredReleaseChart] : [])
      : [],
  } : undefined;
  const storedHooks: HelmStoredReleaseHook[] = (record.hooks ?? []).flatMap((hook) => {
    if (!isRecord(hook) || typeof hook.path !== "string" || typeof hook.manifest !== "string") return [];
    return [{ ...hook, path: hook.path, manifest: hook.manifest }];
  });
  return {
    name: record.name,
    namespace: record.namespace,
    revision: record.revision,
    status: record.status,
    ...(record.firstDeployed === undefined ? {} : { firstDeployed: record.firstDeployed }),
    ...(record.lastDeployed === undefined ? {} : { lastDeployed: record.lastDeployed }),
    ...(record.deleted === undefined ? {} : { deleted: record.deleted }),
    ...(typeof chartMetadata.name === "string" ? { chartName: chartMetadata.name } : {}),
    ...(typeof chartMetadata.version === "string" ? { chartVersion: chartMetadata.version } : {}),
    ...(typeof chartMetadata.appVersion === "string" ? { appVersion: chartMetadata.appVersion } : {}),
    description: record.description ?? "",
    ...(record.rollbackRevision ? { rollbackRevision: record.rollbackRevision } : {}),
    ...(storedChart === undefined ? {} : { chart: storedChart }),
    ...(record.config === undefined ? {} : { config: record.config }),
    ...(record.manifest === undefined ? {} : { manifest: record.manifest }),
    ...(record.notes === undefined ? {} : { notes: record.notes }),
    ...(storedHooks.length > 0 ? { hooks: storedHooks } : {}),
    ...(record.applyMethod === undefined ? {} : { applyMethod: record.applyMethod }),
    labels: record.labels,
  };
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && (error.code === 404 || error.statusCode === 404 || error.status === 404 || (isRecord(error.body) && error.body.code === 404));
}

function isAlreadyExists(error: unknown): boolean {
  return isRecord(error) && (error.code === 409 || error.statusCode === 409 || error.status === 409 || (isRecord(error.body) && error.body.code === 409));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
