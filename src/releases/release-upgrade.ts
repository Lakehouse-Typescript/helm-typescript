import { assertCompleteChart, warnIfDeprecated } from "../charts/chart-checks.js";
import type { HelmChart } from "../charts/chart.js";
import { addMissingValues, processChartDependencies } from "../charts/chart-values.js";
import { ReleaseCleanupError, ReleaseNotFoundError, runHelmReleaseOperation } from "../error-definitions.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { checkUpdateSettings, deleteResources, updateResources, type UpdateSettings } from "../kubernetes/kubernetes-apply.js";
import { isSameResource, type KubernetesObjects, type KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import { createWaiter } from "../kubernetes/kubernetes-wait.js";
import { getReleaseValues } from "./release-get.js";
import { runHooks } from "./release-hooks.js";
import type { InstallChartOptions } from "./release-install.js";
import { assertReleaseName } from "./release-names.js";
import { findExistingResources, isOwnedBy, markOwnership } from "./release-ownership.js";
import {
  createRevision, getApplyMethod, getFailure, getHistoryMaximum, getHookSettings, planRendering, readClusterFacts, resolveServerSideApply,
  type ServerSideApplySetting,
} from "./release-plan.js";
import { getUserLabels, validateReleaseLabels, type HelmStoredRelease } from "./release-record.js";
import { createNoDeployedReleasesError, type ActiveRelease, type ReleaseRecords } from "./release-records.js";
import { renderRelease } from "./release-render.js";
import { rollBack } from "./release-rollback.js";
import { ReleaseSession } from "./release-session.js";
import { formatReleaseReport } from "./release-status.js";
import { KubernetesReleaseStorage, type WritableReleaseStorage } from "./release-storage.js";
import type { Values } from "../yaml.js";

type SharedOptions = Omit<
  InstallChartOptions,
  "releaseName" | "nameTemplate" | "generateName" | "chartReference" | "replace" | "createNamespace" | "skipCrds" | "kubeVersion" | "serverSideApply" | "rollbackOnFailure"
>;

export interface UpgradeChartOptions extends SharedOptions {
  readonly releaseName: string;
  /** Lets the server work out the changes. With "auto", the default, the release stays with the way that it was made. */
  readonly serverSideApply?: ServerSideApplySetting;
  /** Keeps the values of the last revision, also those that came from its chart, and adds the given ones. */
  readonly reuseValues?: boolean;
  /** Starts from the values of the chart, even if no values are given. */
  readonly resetValues?: boolean;
  /** Starts from the values of the chart, and adds those that the user gave to the last revision, and then the given ones. */
  readonly resetThenReuseValues?: boolean;
  /** Deletes objects that a failed upgrade created. */
  readonly cleanupOnFail?: boolean;
  /** Goes back to the last revision that worked when the upgrade fails. */
  readonly rollbackOnFailure?: boolean;
  /** How many revisions are kept. Zero means all. The default is ten. */
  readonly historyMax?: number;
}

export interface UpgradeChartResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

/** Brings a release to a new chart, or to new values. */
export async function upgradeRelease(
  chart: HelmChart,
  options: UpgradeChartOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<UpgradeChartResult> {
  return runHelmReleaseOperation("upgrade", options.signal, async () => {
    const session = new ReleaseSession(options, storage);
    assertCompleteChart(chart);
    warnIfDeprecated(chart, session.log);
    const release = await upgrade(session, chart, options);
    const report = formatReleaseReport(release, options);
    const isTable = (options.output ?? "table") === "table";
    return { release, output: isTable ? `Release ${quoteGoString(release.name)} has been upgraded. Happy Helming!\n${report}` : report };
  });
}

/** The objects that an upgrade is about. */
interface UpgradeResources {
  /** Those of the last revision, and others that the release takes over. */
  readonly originals: readonly KubernetesResource[];
  readonly targets: readonly KubernetesResource[];
  /** Objects outside the last manifest that already belonged to this release before the upgrade. */
  readonly alreadyOwned: readonly KubernetesResource[];
}

async function upgrade(session: ReleaseSession, chart: HelmChart, options: UpgradeChartOptions): Promise<HelmStoredRelease> {
  const { releaseName: name, dryRun = "none", labels = {} } = options;
  const { log, records } = session;
  const historyMax = getHistoryMaximum(options);
  await session.checkReachable();
  assertReleaseName(name);
  if (options.hideSecret && dryRun === "none") throw new Error("hiding Kubernetes secrets requires a dry-run mode");
  log.debug("preparing upgrade", ["name", name]);
  const last = await findLastRelease(records, name);
  const original = last.status === "deployed" ? last : await findDeployedRelease(records, last);
  const { namespace } = original;

  const { chart: usedChart, values } = combineValues(session, chart, original, options);
  const processed = processChartDependencies(usedChart, values, options);
  const revision = last.revision + 1;
  const { lookup, ...facts } = await readClusterFacts(session);
  const canLookUp = lookup !== undefined && dryRun !== "client";
  const { prepared, settings } = planRendering(
    processed, values, { name, namespace, revision, isUpgrade: true }, { ...facts, ...(canLookUp ? { lookup } : {}) }, options,
  );
  const rendered = await renderRelease(prepared, settings);
  validateReleaseLabels(labels);
  const isServerSide = resolveServerSideApply(options.serverSideApply, last.applyMethod);
  log.debug("determined release apply method", ["server_side_apply", isServerSide], ["previous_release_apply_method", last.applyMethod ?? ""]);
  const release = createRevision(prepared.chart, rendered, {
    name, namespace, revision, config: values,
    ...(original.firstDeployed === undefined ? {} : { firstDeployed: original.firstDeployed }),
    lastDeployed: formatGoLocalTime(new Date()),
    status: "pending-upgrade", description: "Preparing upgrade", applyMethod: getApplyMethod(isServerSide),
    // The label value "null" removes a label.
    labels: Object.fromEntries(Object.entries({ ...getUserLabels(last.labels), ...labels }).filter(([, value]) => value !== "null")),
  });
  log.debug("performing update", ["name", name]);
  const resources = await locateResources(session, original, release, options.takeOwnership);
  if (dryRun !== "none") {
    log.debug("dry run for release", ["name", name]);
    return { ...release, description: options.description || "Dry run complete" };
  }
  const updateSettings: UpdateSettings = {
    isServerSide,
    canDelete: (object) => isOwnedBy(object, release),
    forcesConflicts: options.forceConflicts === true,
    replacesObjects: options.forceReplace === true,
    // Fields that Helm set with patches of its own would otherwise conflict with those that the server sets now.
    upgradesFieldManager: isServerSide && original.applyMethod !== "ssa",
  };
  checkUpdateSettings(updateSettings);
  log.debug("creating upgraded release", ["name", name]);
  await records.create(release, historyMax);
  const problem = await changeObjects(session, original, release, resources, updateSettings, options);
  if (problem !== undefined) throw await failUpgrade(session, release, problem, options);

  // The work is done, so the result counts even if the caller cancels now.
  const { records: finalRecords } = session.withoutSignal();
  await finalRecords.record({ ...original, status: "superseded" });
  release.status = "deployed";
  release.description = options.description || "Upgrade complete";
  log.debug("updating status for upgraded release", ["name", name]);
  await finalRecords.update(release);
  return release;
}

async function findLastRelease(records: ReleaseRecords, name: string): Promise<HelmStoredRelease> {
  let last: HelmStoredRelease;
  try {
    last = await records.getLast(name);
  } catch (error) {
    throw error instanceof ReleaseNotFoundError ? createNoDeployedReleasesError(name) : error;
  }
  if (last.status.startsWith("pending-")) throw new Error("another operation (install/upgrade/rollback) is in progress");
  return last;
}

/** Finds the revision that is in the cluster. After failures, this can be an older one than the last. */
async function findDeployedRelease(records: ReleaseRecords, last: HelmStoredRelease): Promise<HelmStoredRelease> {
  const [deployed] = await records.getDeployed(last.name);
  if (deployed !== undefined) return deployed;
  if (last.status === "failed" || last.status === "superseded") return last;
  throw createNoDeployedReleasesError(last.name);
}

function combineValues(
  { log }: ReleaseSession,
  chart: HelmChart,
  original: HelmStoredRelease,
  options: UpgradeChartOptions,
): { readonly chart: HelmChart; readonly values: Values } {
  const { values = {}, resetValues = false, reuseValues = false, resetThenReuseValues = false } = options;
  const { config = {} } = original;
  if (resetValues) log.debug("resetting values to the chart's original version");
  else if (reuseValues) {
    log.debug("reusing the old release's values");
    return { chart: { ...chart, values: getReleaseValues(original, true) ?? {} }, values: addMissingValues(values, config, options) };
  } else if (resetThenReuseValues) {
    log.debug("merging values from old release to new values");
    return { chart, values: addMissingValues(values, config, options) };
  } else if (Object.keys(values).length === 0 && Object.keys(config).length > 0) {
    log.debug("copying values from old release", ["name", original.name], ["version", original.revision]);
    return { chart, values: config };
  }
  return { chart, values };
}

async function locateResources(
  { namespace, objects }: ReleaseSession,
  original: HelmStoredRelease,
  release: HelmStoredRelease,
  takesOwnership = false,
): Promise<UpgradeResources> {
  const targets = await objects.build(release.manifest ?? "", namespace, { isNew: true });
  const originals = await buildOriginals(objects, original.manifest ?? "", namespace);
  markOwnership(targets, release);
  const added = targets.filter((target) => !originals.some((resource) => isSameResource(resource, target) && resource.mapping.version === target.mapping.version));
  const alreadyOwned: KubernetesResource[] = [];
  const existing = await withErrorPrefix("unable to continue with update", () => findExistingResources(objects, added, release, {
    takesOwnership, onOwned: (resource) => alreadyOwned.push(resource),
  }));
  return { originals: [...originals, ...existing], targets, alreadyOwned };
}

async function buildOriginals(objects: KubernetesObjects, manifest: string, namespace: string): Promise<KubernetesResource[]> {
  try {
    return await objects.build(manifest, namespace);
  } catch (error) {
    objects.signal?.throwIfAborted();
    const problem = errorMessage(error);
    const explanation = problem.includes('unable to recognize "": no matches for kind')
      ? "current release manifest contains removed kubernetes api(s) for this kubernetes version and it is therefore unable to build the kubernetes objects for performing the diff. error from kubernetes"
      : "unable to build kubernetes objects from current release manifest";
    throw new Error(`${explanation}: ${problem}`, { cause: error });
  }
}

/** What went wrong, and which objects are new. */
interface UpgradeProblem {
  readonly error: unknown;
  readonly created: readonly KubernetesResource[];
  readonly alreadyOwned: readonly KubernetesResource[];
}

async function changeObjects(
  session: ReleaseSession,
  original: HelmStoredRelease,
  release: ActiveRelease,
  { originals, targets, alreadyOwned }: UpgradeResources,
  updateSettings: UpdateSettings,
  options: UpgradeChartOptions,
): Promise<UpgradeProblem | undefined> {
  const { log, objects } = session;
  const settings = getHookSettings(options, updateSettings.isServerSide, options.rollbackOnFailure);
  let created: readonly KubernetesResource[] = [];
  try {
    if (options.disableHooks) log.debug("upgrade hooks disabled", ["name", release.name]);
    else await withErrorPrefix("pre-upgrade hooks failed", () => runHooks(session, release, "pre-upgrade", settings));
    const result = await updateResources(objects, originals, targets, updateSettings, log);
    created = result.created;
    try {
      if (result.error !== undefined) throw result.error;
      await createWaiter(settings.waitStrategy, objects, log)
        .waitUntilReady(targets, settings.timeoutMs, { includesJobs: options.waitForJobs === true });
    } catch (error) {
      if (!options.signal?.aborted) await session.records.record(original);
      throw error;
    }
    if (!options.disableHooks) await withErrorPrefix("post-upgrade hooks failed", () => runHooks(session, release, "post-upgrade", settings));
    return undefined;
  } catch (error) {
    return { error, created, alreadyOwned };
  }
}

/** Records that an upgrade failed, and cleans up as far as the options ask for it. Returns the error to report. */
async function failUpgrade(session: ReleaseSession, release: ActiveRelease, { error, created, alreadyOwned }: UpgradeProblem, options: UpgradeChartOptions): Promise<unknown> {
  const { name } = release;
  const { cause, problem } = getFailure(session, error);
  const fail = (text: string): Error => new ReleaseCleanupError(text, { cause });
  const { log } = session;
  log.warn("upgrade failed", ["name", name], ["error", problem]);
  release.status = "failed";
  release.description = `Upgrade ${quoteGoString(name)} failed: ${problem}`;
  const cleanUp = session.withoutSignal();
  await cleanUp.records.record(release);
  if (options.cleanupOnFail && created.length > 0) {
    log.debug("cleanup on fail set", ["cleaning_resources", created.length]);
    const problems = await deleteResources(cleanUp.objects, created, "Background", log, { requireUid: true });
    if (problems.length > 0) {
      return fail(`an error occurred while cleaning up resources. original upgrade error: ${problem}: unable to cleanup resources: ${problems.map(errorMessage).join(", ")}`);
    }
    log.debug("resource cleanup complete");
  }
  if (!options.rollbackOnFailure) return cause;

  log.debug("Upgrade failed and rollback-on-failure is set, rolling back to previous successful release");
  let history: readonly HelmStoredRelease[];
  try {
    history = await cleanUp.records.getHistory(name);
  } catch (failure) {
    return fail(`an error occurred while finding last successful release. original upgrade error: ${problem}: ${errorMessage(failure)}`);
  }
  const successful = history.findLast(({ status }) => status === "superseded" || status === "deployed");
  if (successful === undefined) return fail(`unable to find a previously successful release when attempting to rollback. original upgrade error: ${problem}`);
  const { waitStrategy, timeoutMs } = getHookSettings(options, true, true);
  const { serverSideApply = "auto", waitForJobs = false, disableHooks = false, forceReplace = false, forceConflicts = false } = options;
  // The failed manifest can include objects that we never got to or that another writer created.
  const removable = alreadyOwned.filter((resource) => !created.some((added) => isSameResource(resource, added)));
  if (!options.cleanupOnFail) removable.push(...created);
  try {
    await rollBack(cleanUp, {
      releaseName: name, revision: successful.revision, historyMax: 0,
      wait: waitStrategy, timeoutMs, serverSideApply, waitForJobs, disableHooks, forceReplace, forceConflicts,
    }, removable);
  } catch (failure) {
    return fail(`an error occurred while rolling back the release. original upgrade error: ${problem}: ${errorMessage(failure)}`);
  }
  return fail(`release ${name} failed, and has been rolled back due to rollback-on-failure being set: ${problem}`);
}
