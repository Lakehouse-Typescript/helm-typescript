import path from "node:path";
import { assertCompleteChart, assertInstallableType, warnIfDeprecated } from "../charts/chart-checks.js";
import type { HelmChart } from "../charts/chart.js";
import { processChartDependencies } from "../charts/chart-values.js";
import type { ColorMode } from "../cli/environment.js";
import { ReleaseCleanupError, ReleaseNotFoundError, runHelmReleaseOperation } from "../error-definitions.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { checkUpdateSettings, createResources, updateResources } from "../kubernetes/kubernetes-apply.js";
import { findApiError, isAlreadyExists } from "../kubernetes/kubernetes-http.js";
import type { KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import { createWaiter } from "../kubernetes/kubernetes-wait.js";
import { runHooks } from "./release-hooks.js";
import { assertNewReleaseName } from "./release-names.js";
import { findExistingResources, markOwnership } from "./release-ownership.js";
import {
  createRevision, getApplyMethod, getFailure, getHookSettings, planRendering, readClusterFacts,
  type HelmDryRun, type ReleaseChangeOptions, type ReleaseRenderingOptions, type RenderingPlan,
} from "./release-plan.js";
import { validateReleaseLabels, type HelmStoredRelease } from "./release-record.js";
import type { ActiveRelease } from "./release-records.js";
import { renderRelease } from "./release-render.js";
import { ReleaseSession } from "./release-session.js";
import { formatReleaseReport, type OutputFormat } from "./release-status.js";
import { KubernetesReleaseStorage, type WritableReleaseStorage } from "./release-storage.js";
import { getChartCrds, renderNameTemplateAsync } from "../templates/render.js";
import { stringifyYaml, type Values } from "../yaml.js";

export type { HelmWaitSetting } from "./release-session.js";
export type { HelmWaitStrategy } from "../kubernetes/kubernetes-wait.js";

export interface InstallChartOptions extends ReleaseRenderingOptions, ReleaseChangeOptions {
  /** The name of the release. Without one, `nameTemplate` or `generateName` has to be set. */
  readonly releaseName?: string;
  readonly nameTemplate?: string;
  readonly generateName?: boolean;
  /** Where the chart came from. A generated name starts with the last part of it. */
  readonly chartReference?: string;
  readonly values?: Values;
  /** With "client" the cluster is not asked at all. With "server" it is asked, but not changed. */
  readonly dryRun?: HelmDryRun;
  readonly description?: string;
  readonly labels?: Readonly<Record<string, string>>;
  /** Lets the release take the name of one that failed or was uninstalled. */
  readonly replace?: boolean;
  readonly createNamespace?: boolean;
  readonly skipCrds?: boolean;
  /** Takes over objects that exist already, whoever they belong to. */
  readonly takeOwnership?: boolean;
  /** Lets the server work out the changes. This is the default. */
  readonly serverSideApply?: boolean;
  /** On failure, uninstalls the release and removes only objects created by this install. */
  readonly rollbackOnFailure?: boolean;
  /** Has no effect: the server checks objects itself. */
  readonly disableOpenApiValidation?: boolean;
  /** The version of Kubernetes for a dry run without a cluster. */
  readonly kubeVersion?: string;
  readonly output?: OutputFormat;
  readonly colorMode?: ColorMode;
  readonly hideNotes?: boolean;
  /** Adds the values, hooks and manifest to the output. */
  readonly showDetails?: boolean;
}

export interface InstallChartResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

/** Installs a chart as a new release. */
export async function installChart(
  chart: HelmChart,
  options: InstallChartOptions = {},
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<InstallChartResult> {
  return runHelmReleaseOperation("install", options.signal, async () => {
    const session = new ReleaseSession(options, storage);
    assertInstallableType(chart);
    warnIfDeprecated(chart, session.log);
    assertCompleteChart(chart);
    const release = await install(session, chart, { ...options, releaseName: await selectReleaseName(chart, options) });
    return { release, output: formatReleaseReport(release, options) };
  });
}

type NamedInstallOptions = InstallChartOptions & { readonly releaseName: string };

async function install(session: ReleaseSession, chart: HelmChart, options: NamedInstallOptions): Promise<HelmStoredRelease> {
  const { releaseName: name, dryRun = "none", serverSideApply: isServerSide = true, values = {}, labels = {} } = options;
  const { namespace, records } = session;
  const { prepared, settings } = await planInstall(session, chart, options);
  const rendered = await renderRelease(prepared, settings);
  const now = formatGoLocalTime(new Date());
  const release = createRevision(prepared.chart, rendered, {
    name, namespace, labels, config: values, revision: 1, firstDeployed: now, lastDeployed: now,
    status: "pending-install", description: "Initial install underway", applyMethod: getApplyMethod(isServerSide),
  });
  const { resources, existing } = dryRun === "client" ? { resources: [], existing: [] } : await locateResources(session, rendered.manifest, options);
  if (dryRun !== "none") return { ...release, description: "Dry run complete" };

  if (existing.length > 0) checkUpdateSettings(getUpdateSettings(options));
  if (options.createNamespace) await createNamespace(session, isServerSide);
  if (options.replace) await replaceRelease(session, release);
  await records.create(release);
  const created: KubernetesResource[] = [];
  try {
    await createObjects(session, release, resources, existing, options, created);
  } catch (error) {
    throw await failInstall(session, release, error, options, created);
  }
  release.status = "deployed";
  release.description = options.description || "Install complete";
  try {
    // The work is done, so the result counts even if the caller cancels now.
    await session.withoutSignal().records.update(release);
  } catch (error) {
    session.log.error("failed to record the release", ["error", errorMessage(error)]);
  }
  return release;
}

export interface PlanInstallOptions extends NamedInstallOptions {
  /** Makes templates believe that they are part of an upgrade. */
  readonly isUpgrade?: boolean;
  /** Kinds that the cluster is assumed to have, in a dry run without a cluster. */
  readonly apiVersions?: readonly string[];
}

/** Does everything that comes before rendering. This installs the custom resource definitions of the chart, unless it is a dry run. */
export async function planInstall(session: ReleaseSession, chart: HelmChart, options: PlanInstallOptions): Promise<RenderingPlan> {
  const { releaseName: name, dryRun = "none", values = {}, labels = {}, isUpgrade = false, kubeVersion, apiVersions } = options;
  const { log, namespace } = session;
  if (dryRun !== "client") {
    try {
      await session.checkReachable();
    } catch (error) {
      const problem = `cluster reachability check failed: ${errorMessage(error)}`;
      log.error(problem);
      throw new Error(problem, { cause: error });
    }
  }
  if (options.hideSecret && dryRun === "none") {
    const problem = "hiding Kubernetes secrets requires a dry-run mode";
    log.error(problem);
    throw new Error(problem);
  }
  try {
    assertNewReleaseName(name);
    if (dryRun === "none") await assertAvailableName(session, name, options.replace);
  } catch (error) {
    throw logFailure(session, "release name check failed", error);
  }
  validateReleaseLabels(labels);
  let processed: HelmChart;
  try {
    processed = processChartDependencies(chart, values, options);
  } catch (error) {
    throw logFailure(session, "chart dependencies processing failed", error);
  }
  if (dryRun !== "client" && !options.skipCrds && getChartCrds(processed).length > 0) {
    if (dryRun === "none") await installCrds(session, processed, options);
    else log.warn("This chart or one of its subcharts contains CRDs. Rendering may fail or contain inaccuracies.");
  }
  const facts = dryRun === "client"
    ? { ...(kubeVersion === undefined ? {} : { kubeVersion }), ...(apiVersions === undefined ? {} : { apiVersions }) }
    : await readClusterFacts(session);
  return planRendering(processed, values, { name, namespace, revision: 1, isUpgrade }, facts, options);
}

export interface LocatedResources {
  readonly resources: readonly KubernetesResource[];
  /** Those that are in the cluster already. */
  readonly existing: readonly KubernetesResource[];
}

/** Finds the place of each object in the cluster, and makes sure that the release may have it. */
export async function locateResources(session: ReleaseSession, manifest: string, options: PlanInstallOptions): Promise<LocatedResources> {
  const { releaseName: name, takeOwnership = false, isUpgrade = false } = options;
  const { namespace, objects } = session;
  const owner = { name, namespace };
  const resources = await withErrorPrefix("unable to build kubernetes objects from release manifest", () => objects.build(manifest, namespace, { isNew: true }));
  markOwnership(resources, owner);
  const existing = isUpgrade
    ? []
    : await withErrorPrefix("unable to continue with install", () => findExistingResources(objects, resources, owner, { takesOwnership: takeOwnership }));
  return { resources, existing };
}

async function createObjects(
  session: ReleaseSession,
  release: ActiveRelease,
  resources: readonly KubernetesResource[],
  existing: readonly KubernetesResource[],
  options: InstallChartOptions,
  created: KubernetesResource[],
): Promise<void> {
  const { log, objects } = session;
  const settings = getHookSettings(options, options.serverSideApply !== false, options.rollbackOnFailure);
  if (!options.disableHooks) await withErrorPrefix("failed pre-install", () => runHooks(session, release, "pre-install", settings));
  if (existing.length > 0) {
    const { created: added, error } = await updateResources(objects, existing, resources, getUpdateSettings(options), log);
    for (const resource of added) created.push(resource);
    if (error !== undefined) throw error;
  } else if (resources.length > 0) {
    await createResources(objects, resources, settings, log, options.rollbackOnFailure ? (resource) => created.push(resource) : undefined);
  }
  await createWaiter(settings.waitStrategy, objects, log)
    .waitUntilReady(resources, settings.timeoutMs, { includesJobs: options.waitForJobs === true });
  if (!options.disableHooks) await withErrorPrefix("failed post-install", () => runHooks(session, release, "post-install", settings));
}

function getUpdateSettings({ serverSideApply: isServerSide = true, forceConflicts = false, forceReplace = false, takeOwnership = false }: InstallChartOptions) {
  return {
    isServerSide,
    forcesConflicts: forceConflicts,
    replacesObjects: forceReplace,
    usesLiveCustomResource: takeOwnership && !isServerSide,
    upgradesFieldManager: true,
  };
}

/** Records that an installation failed, or removes the release again. Returns the error to report. */
async function failInstall(
  session: ReleaseSession, release: ActiveRelease, error: unknown, options: InstallChartOptions, created: readonly KubernetesResource[],
): Promise<unknown> {
  const { name } = release;
  const { cause, problem } = getFailure(session, error);
  const cleanUp = session.withoutSignal();
  if (!options.rollbackOnFailure) {
    await cleanUp.records.record({ ...release, status: "failed", description: `Release ${quoteGoString(name)} failed: ${problem}` });
    return cause;
  }
  session.log.debug("install failed and rollback-on-failure is set, uninstalling release", ["release", name]);
  const { uninstall } = await import("./release-uninstall.js");
  const { disableHooks = false, timeoutMs, wait } = options;
  try {
    await uninstall(cleanUp, {
      releaseName: name,
      disableHooks,
      wait: getHookSettings({ ...(wait === undefined ? {} : { wait }) }, true, true).waitStrategy,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }, { revision: release.revision, created });
  } catch (failure) {
    return new ReleaseCleanupError(`an error occurred while uninstalling the release. original install error: ${problem}: ${errorMessage(failure)}`, { cause });
  }
  return new ReleaseCleanupError(`release ${name} failed, and has been uninstalled due to rollback-on-failure being set: ${problem}`, { cause });
}

function logFailure({ log, options }: ReleaseSession, step: string, error: unknown): Error {
  options.signal?.throwIfAborted();
  const problem = errorMessage(error);
  log.error(step, ["error", problem]);
  return new Error(`${step}: ${problem}`, { cause: error });
}

async function assertAvailableName(session: ReleaseSession, name: string, canReplace = false): Promise<void> {
  const last = await findPredecessor(session, name);
  if (last === undefined || canReplace && (last.status === "uninstalled" || last.status === "failed")) return;
  throw new Error("cannot reuse a name that is still in use");
}

/** Finds the last release with a name. */
async function findPredecessor({ records }: ReleaseSession, name: string): Promise<HelmStoredRelease | undefined> {
  try {
    return (await records.getHistory(name)).at(-1);
  } catch (error) {
    // An account may be allowed to create releases but not to list them.
    if (error instanceof ReleaseNotFoundError || findApiError(error) !== undefined) return undefined;
    throw error;
  }
}

/** Makes a release the successor of the one that had the name before. */
async function replaceRelease(session: ReleaseSession, release: ActiveRelease): Promise<void> {
  const last = await findPredecessor(session, release.name);
  if (last === undefined) return;
  release.revision = last.revision + 1;
  if (last.status !== "failed") await session.records.update({ ...last, status: "superseded", description: "superseded by new release" });
}

async function installCrds(session: ReleaseSession, chart: HelmChart, options: InstallChartOptions): Promise<void> {
  const { log, namespace, objects } = session;
  const settings = { isServerSide: options.serverSideApply !== false, forcesConflicts: options.forceConflicts === true };
  const created: KubernetesResource[] = [];
  for (const { name, content } of getChartCrds(chart)) {
    const prefix = `failed to install CRD ${name}`;
    const resources = await withErrorPrefix(prefix, () => objects.build(content, namespace));
    if (resources.length === 0) throw new Error(`${prefix}: resources are empty`);
    try {
      await createResources(objects, resources, settings, log);
      created.push(...resources);
    } catch (error) {
      objects.signal?.throwIfAborted();
      if (!isAlreadyExists(error)) throw new Error(`${prefix}: ${errorMessage(error)}`, { cause: error });
      log.debug("CRD is already present. Skipping", ["crd", name]);
    }
  }
  if (created.length === 0) return;
  const { waitStrategy } = getHookSettings(options, settings.isServerSide, true);
  await createWaiter(waitStrategy, objects, log).waitUntilReady(created, crdTimeout);
  log.debug("clearing discovery cache");
  objects.discovery.forget();
}

const crdTimeout = 60_000;

async function createNamespace({ log, namespace, objects }: ReleaseSession, isServerSide: boolean): Promise<void> {
  const manifest = stringifyYaml({ apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { name: namespace } } });
  try {
    await createResources(objects, await objects.build(manifest, namespace), { isServerSide }, log);
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
}

async function selectReleaseName(chart: HelmChart, options: InstallChartOptions): Promise<string> {
  const { releaseName, nameTemplate, generateName = false, chartReference = chart.path } = options;
  if (generateName && releaseName !== undefined) throw new Error("cannot set --generate-name and also specify a name");
  if (nameTemplate && releaseName !== undefined) throw new Error("cannot set --name-template and also specify a name");
  if (nameTemplate) return renderNameTemplateAsync(nameTemplate);
  if (releaseName !== undefined) return releaseName;
  if (!generateName) throw new Error("must either provide a name or specify --generate-name");
  const baseName = path.basename(chartReference);
  const prefix = baseName === "" || baseName === "." ? chart.metadata.name : baseName.split(".", 1)[0] ?? "";
  return `${prefix}-${Math.floor(Date.now() / 1000)}`;
}
