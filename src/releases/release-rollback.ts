import type { ColorMode } from "../cli/environment.js";
import { ReleaseCleanupError, runHelmReleaseOperation } from "../error-definitions.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { checkUpdateSettings, deleteResources, updateResources, type UpdateSettings } from "../kubernetes/kubernetes-apply.js";
import type { KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import { createWaiter } from "../kubernetes/kubernetes-wait.js";
import { runHooks } from "./release-hooks.js";
import { assertReleaseName } from "./release-names.js";
import { isOwnedBy, markOwnership } from "./release-ownership.js";
import {
  getApplyMethod, getFailure, getHistoryMaximum, getHookSettings, resolveServerSideApply,
  type HelmDryRun, type ReleaseChangeOptions, type ServerSideApplySetting,
} from "./release-plan.js";
import type { HelmStoredRelease } from "./release-record.js";
import type { ActiveRelease } from "./release-records.js";
import { ReleaseSession } from "./release-session.js";
import { KubernetesReleaseStorage, type WritableReleaseStorage } from "./release-storage.js";

export interface RollbackReleaseOptions extends ReleaseChangeOptions {
  readonly releaseName: string;
  /** The revision to go back to. Without one, or with zero, this is the one before the last. */
  readonly revision?: number;
  /** At most 256 characters. */
  readonly description?: string;
  readonly dryRun?: HelmDryRun;
  /** Lets the server work out the changes. With "auto", the default, this is done as for the revision that comes back. */
  readonly serverSideApply?: ServerSideApplySetting;
  /** Deletes objects that a failed rollback created. */
  readonly cleanupOnFail?: boolean;
  /** How many revisions are kept. Zero means all. The default is ten. */
  readonly historyMax?: number;
  readonly colorMode?: ColorMode;
}

export interface RollbackReleaseResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

/** Brings a release back to an earlier revision. This makes a new revision. */
export async function rollbackRelease(
  options: RollbackReleaseOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<RollbackReleaseResult> {
  return runHelmReleaseOperation("rollback", options.signal, async () => {
    const release = await rollBack(new ReleaseSession(options, storage), options);
    return { release, output: "Rollback was a success! Happy Helming!\n" };
  });
}

const maxDescriptionLength = 256;

export async function rollBack(
  session: ReleaseSession,
  options: RollbackReleaseOptions,
  rollbackResources?: readonly KubernetesResource[],
): Promise<HelmStoredRelease> {
  const { releaseName: name, revision: wantedRevision = 0, description = "", dryRun = "none" } = options;
  const { log, records } = session;
  const { length } = [...description];
  if (length > maxDescriptionLength) throw new Error(`description must be ${maxDescriptionLength} characters or less, got ${length}`);
  const historyMax = getHistoryMaximum(options);
  await session.checkReachable();
  log.debug("preparing rollback", ["name", name]);
  assertReleaseName(name, "prepareRollback: Release name is invalid");
  if (!Number.isSafeInteger(wantedRevision) || wantedRevision < 0) throw new Error("invalid release revision");
  const current = await records.getLast(name);
  const revision = wantedRevision === 0 ? current.revision - 1 : wantedRevision;
  const history = await records.getHistory(name);
  if (!history.some((candidate) => candidate.revision === revision)) throw new Error(`release has no ${revision} version`);
  log.debug("rolling back", ["name", name], ["currentVersion", current.revision], ["targetVersion", revision]);
  const previous = await records.get(name, revision);
  const isServerSide = resolveServerSideApply(options.serverSideApply, previous.applyMethod);
  const updateSettings: UpdateSettings = {
    isServerSide,
    canDelete: (object) => isOwnedBy(object, current),
    forcesConflicts: options.forceConflicts === true,
    replacesObjects: options.forceReplace === true,
    upgradesFieldManager: true,
    ...(rollbackResources === undefined ? {} : { rollbackResources }),
  };
  checkUpdateSettings(updateSettings);

  const { deleted: _deleted, firstDeployed: _firstDeployed, ...restored } = previous;
  const release: ActiveRelease = {
    ...restored,
    namespace: current.namespace,
    revision: current.revision + 1,
    status: "pending-rollback",
    description: description || `Rollback to ${revision}`,
    rollbackRevision: revision,
    applyMethod: getApplyMethod(isServerSide),
    ...(current.firstDeployed === undefined ? {} : { firstDeployed: current.firstDeployed }),
    lastDeployed: formatGoLocalTime(new Date()),
  };
  if (dryRun !== "none") {
    log.debug("dry run", ["name", name]);
    return release;
  }
  const originals = await buildObjects(session, current, "current");
  const targets = await buildObjects(session, release, "new");
  markOwnership(targets, release);
  log.debug("creating rolled back release", ["name", name]);
  await records.create(release, historyMax);
  log.debug("performing rollback", ["name", name]);
  await changeObjects(session, current, release, { originals, targets }, updateSettings, options);

  // The work is done, so the result counts even if the caller cancels now.
  const { records: finalRecords } = session.withoutSignal();
  for (const deployed of await finalRecords.getDeployed(name)) {
    log.debug("superseding previous deployment", ["version", deployed.revision]);
    await finalRecords.record({ ...deployed, status: "superseded" });
  }
  release.status = "deployed";
  log.debug("updating status for rolled back release", ["name", name]);
  await finalRecords.update(release);
  return release;
}

const buildObjects = ({ namespace, objects }: ReleaseSession, { manifest = "" }: HelmStoredRelease, revision: string): Promise<KubernetesResource[]> =>
  withErrorPrefix(`unable to build kubernetes objects from ${revision} release manifest`, () => objects.build(manifest, namespace));

/** Changes the objects in the cluster. A failure is recorded, because a pending release would block all later changes. */
async function changeObjects(
  session: ReleaseSession,
  current: HelmStoredRelease,
  release: ActiveRelease,
  { originals, targets }: { readonly originals: readonly KubernetesResource[]; readonly targets: readonly KubernetesResource[] },
  updateSettings: UpdateSettings,
  options: RollbackReleaseOptions,
): Promise<void> {
  const { log, objects } = session;
  const { name } = release;
  const settings = getHookSettings(options, updateSettings.isServerSide);
  const { records: finalRecords } = session.withoutSignal();
  let created: readonly KubernetesResource[] = [];
  const recordFailure = async (error: unknown, subject: "Release" | "Rollback"): Promise<ReturnType<typeof getFailure>> => {
    const failure = getFailure(session, error);
    release.status = "failed";
    release.description = `${subject} ${quoteGoString(name)} failed: ${failure.problem}`;
    await finalRecords.record(release);
    if (options.cleanupOnFail && created.length > 0) await deleteCreated(session, created, failure.cause);
    return failure;
  };
  const runRollbackHooks = async (event: "pre-rollback" | "post-rollback"): Promise<void> => {
    if (options.disableHooks) return;
    try {
      await runHooks(session, release, event, settings);
    } catch (error) {
      throw (await recordFailure(error, "Rollback")).cause;
    }
  };

  if (options.disableHooks) log.debug("rollback hooks disabled", ["name", name]);
  await runRollbackHooks("pre-rollback");
  const result = await updateResources(objects, originals, targets, updateSettings, log);
  created = result.created;
  const { error } = result;
  if (error !== undefined) {
    log.warn(`Rollback ${quoteGoString(name)} failed: ${getFailure(session, error).problem}`);
    await finalRecords.record({ ...current, status: "superseded" });
    throw (await recordFailure(error, "Rollback")).cause;
  }
  try {
    await createWaiter(settings.waitStrategy, objects, log)
      .waitUntilReady(targets, settings.timeoutMs, { includesJobs: options.waitForJobs === true });
  } catch (failure) {
    const { cause, problem } = await recordFailure(failure, "Release");
    throw new Error(`release ${name} failed: ${problem}`, { cause });
  }
  await runRollbackHooks("post-rollback");
}

async function deleteCreated(session: ReleaseSession, created: readonly KubernetesResource[], cause: unknown): Promise<void> {
  const { log } = session;
  log.debug("cleanup on fail set, cleaning up resources", ["count", created.length]);
  const problems = await deleteResources(session.withoutSignal().objects, created, "Background", log, { requireUid: true });
  if (problems.length > 0) {
    throw new ReleaseCleanupError(`an error occurred while cleaning up resources. original rollback error: ${errorMessage(cause)}: unable to cleanup resources: ${problems.map(errorMessage).join(", ")}`, { cause });
  }
  log.debug("resource cleanup complete");
}
