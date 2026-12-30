import { ReleaseNotFoundError, runHelmReleaseOperation } from "../error-definitions.js";
import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import type { HelmLogAttribute } from "../helm-log.js";
import { deleteResources } from "../kubernetes/kubernetes-apply.js";
import { getPath, type KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import { createWaiter } from "../kubernetes/kubernetes-wait.js";
import { sortByKind, sortManifests, splitManifests, uninstallRank, type RenderedManifest } from "../templates/manifests.js";
import { runHooks } from "./release-hooks.js";
import { assertReleaseName } from "./release-names.js";
import { checkOwnership, type ResourceOwnership } from "./release-ownership.js";
import { getHookSettings, type ReleaseChangeOptions } from "./release-plan.js";
import type { HelmStoredRelease } from "./release-record.js";
import type { ActiveRelease } from "./release-records.js";
import { ReleaseSession } from "./release-session.js";
import { KubernetesReleaseStorage, type WritableReleaseStorage } from "./release-storage.js";

export interface UninstallReleaseOptions extends Omit<ReleaseChangeOptions, "forceReplace" | "forceConflicts" | "waitForJobs"> {
  readonly releaseName: string;
  /** Only says what would be kept. */
  readonly dryRun?: boolean;
  /** Treats a release that doesn't exist as uninstalled. */
  readonly ignoreNotFound?: boolean;
  /** Keeps the record of the release, with the status "uninstalled". */
  readonly keepHistory?: boolean;
  readonly description?: string;
  /** What happens to the objects that belong to deleted ones, such as the pods of a deployment. The default is "background". */
  readonly cascade?: "background" | "foreground" | "orphan";
}

export interface UninstallReleaseResult {
  /** Missing when there was no such release. */
  readonly release?: HelmStoredRelease;
  readonly output: string;
}

/** Deletes the objects of a release, and its record. */
export async function uninstallRelease(
  options: UninstallReleaseOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<UninstallReleaseResult> {
  return runHelmReleaseOperation("uninstall", options.signal, async () => {
    const { release, notes = "" } = await uninstall(new ReleaseSession(options, storage), options);
    return {
      ...(release === undefined ? {} : { release }),
      output: `${notes === "" ? "" : `${notes}\n`}release "${options.releaseName}" uninstalled\n`,
    };
  });
}

interface UninstallResult {
  readonly release?: HelmStoredRelease;
  /** Lists the objects that were not deleted. */
  readonly notes?: string;
}

interface FailedInstall {
  readonly revision: number;
  readonly created: readonly KubernetesResource[];
}

export async function uninstall(session: ReleaseSession, options: UninstallReleaseOptions, failedInstall?: FailedInstall): Promise<UninstallResult> {
  const { releaseName: name, ignoreNotFound = false } = options;
  await session.checkReachable();
  if (options.dryRun) return previewUninstall(session, options);
  assertReleaseName(name, "uninstall: Release name is invalid");
  let history: readonly HelmStoredRelease[];
  try {
    history = await session.records.getHistory(name);
  } catch (error) {
    session.options.signal?.throwIfAborted();
    // Helm ignores all problems here, but only this one means that there is nothing left to do.
    if (ignoreNotFound && error instanceof ReleaseNotFoundError) return {};
    throw new Error(`uninstall: Release not loaded: ${name}: ${errorMessage(error)}`, { cause: error });
  }
  const release: ActiveRelease = { ...history.at(-1) as HelmStoredRelease };
  if (failedInstall && (release.revision !== failedInstall.revision || release.status !== "pending-install")) {
    throw new Error(`cannot clean up install of ${name} revision ${failedInstall.revision}: the release has changed`);
  }
  if (release.status !== "uninstalled") return deleteRelease(session, release, history, options, failedInstall);
  if (options.keepHistory) throw new Error(`the release named ${quoteGoString(name)} is already deleted`);
  await deleteHistory(session, history);
  return { release };
}

async function deleteRelease(
  session: ReleaseSession,
  release: ActiveRelease,
  history: readonly HelmStoredRelease[],
  options: UninstallReleaseOptions,
  failedInstall?: FailedInstall,
): Promise<UninstallResult> {
  const { log, objects, records } = session;
  const { name } = release;
  const settings = getHookSettings(options, true);
  const waiter = createWaiter(settings.waitStrategy, objects, log);
  log.debug("uninstall: deleting release", ["name", name]);
  release.status = "uninstalling";
  release.deleted = formatGoLocalTime(new Date());
  release.description = "Deletion in progress (or silently failed)";
  if (options.disableHooks) log.debug("delete hooks disabled", ["release", name]);
  else await runHooks(session, release, "pre-delete", settings);
  await updateRecord(session, release);

  const { deleted, notes } = await deleteObjects(session, release, options.cascade, failedInstall);
  const problems: unknown[] = [];
  const attempt = async (action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (error) {
      session.options.signal?.throwIfAborted();
      problems.push(error);
    }
  };
  await attempt(() => waiter.waitUntilDeleted(deleted, settings.timeoutMs));
  if (!options.disableHooks) await attempt(() => runHooks(session, release, "post-delete", settings));
  release.status = "uninstalled";
  release.description = options.description || "Uninstallation complete";

  if (options.keepHistory) {
    await updateRecord(session, release);
    for (const deployed of await records.getDeployed(name)) {
      log.debug("superseding previous deployment", ["version", deployed.revision]);
      await updateRecord(session, { ...deployed, status: "superseded" });
    }
  } else {
    log.debug("purge requested", ["release", name]);
    await attempt(() => deleteHistory(session, history));
  }
  if (problems.length > 0) throw new Error(`uninstallation completed with ${problems.length} error(s): ${problems.map(errorMessage).join("; ")}`, { cause: problems[0] });
  return { release, notes };
}

async function updateRecord({ log, records, options }: ReleaseSession, release: HelmStoredRelease): Promise<void> {
  try {
    await records.update(release);
  } catch (error) {
    options.signal?.throwIfAborted();
    log.debug("uninstall: Failed to store updated release", ["error", errorMessage(error)]);
  }
}

async function deleteHistory({ records }: ReleaseSession, history: readonly HelmStoredRelease[]): Promise<void> {
  try {
    for (const revision of history) await records.delete(revision);
  } catch (error) {
    throw new Error(`uninstall: Failed to purge the release: ${errorMessage(error)}`, { cause: error });
  }
}

const propagationPolicies = { background: "Background", foreground: "Foreground", orphan: "Orphan" } as const;

async function deleteObjects(
  session: ReleaseSession,
  release: HelmStoredRelease,
  cascade: keyof typeof propagationPolicies = "background",
  failedInstall?: FailedInstall,
): Promise<{ readonly deleted: readonly KubernetesResource[]; readonly notes: string }> {
  const { log, objects } = session;
  const { name } = release;
  const fail = (problem: string, cause?: unknown): Error => {
    log.debug("uninstall: Failed to delete release", ["error", `[${problem}]`]);
    const detail = failedInstall === undefined ? "" : `: ${problem}`;
    return new Error(`failed to delete release: ${name}${detail}`, { cause });
  };
  let kept: readonly RenderedManifest[];
  let ownership: ResourceOwnership;
  try {
    const manifests = splitByPolicy(release);
    kept = manifests.kept;
    ownership = await findObjects(session, release, manifests.others);
  } catch (error) {
    objects.signal?.throwIfAborted();
    throw fail(errorMessage(error), error);
  }

  const { foreign, unknown } = ownership;
  // Keep manifest policy and deletion order, but never replace a creation UID with a later GET.
  let owned = ownership.owned;
  if (failedInstall) {
    const created = new Map(failedInstall.created.map((resource) => [getPath(resource), resource]));
    owned = owned.flatMap((resource) => created.get(getPath(resource)) ?? []);
  }
  for (const resource of foreign) log.warn("skipping delete of resource not owned by this release", ...describe(resource), ["release", name]);
  for (const { resource, problem } of unknown) {
    log.warn("skipping delete of resource because ownership could not be verified", ...describe(resource), ["release", name], ["error", problem]);
  }
  for (const resource of owned) log.debug("deleting resource owned by this release", ...describe(resource), ["release", name]);
  const problems = owned.length === 0 ? [] : await deleteResources(objects, owned, propagationPolicies[cascade], log, { requireUid: true });
  if (problems.length > 0) throw fail(problems.map(errorMessage).join(" "), problems[0]);
  return {
    deleted: owned,
    notes: [
      formatKept(kept),
      formatSkipped(foreign.map(formatName), "they are not owned by this release"),
      formatSkipped(unknown.map(({ resource, problem }) => `${formatName(resource)}: ${problem}`), "their ownership could not be verified"),
    ].filter((text) => text !== "").join("\n"),
  };
}

/** Separates the objects that stay in the cluster from those to delete, in the order in which Helm deletes them. */
function splitByPolicy({ manifest = "" }: HelmStoredRelease): { readonly kept: readonly RenderedManifest[]; readonly others: readonly RenderedManifest[] } {
  let manifests: readonly RenderedManifest[];
  try {
    const files = new Map(splitManifests(manifest).map((content, index) => [`manifest-${index}`, content]));
    manifests = sortByKind(sortManifests(files).manifests, ({ head }) => head.kind ?? "", uninstallRank);
  } catch (error) {
    throw new Error(`corrupted release record. You must manually delete the resources: ${errorMessage(error)}`, { cause: error });
  }
  const getPolicy = ({ head }: RenderedManifest): string | undefined => head.metadata?.annotations?.["helm.sh/resource-policy"];
  return {
    kept: manifests.filter((candidate) => getPolicy(candidate)?.trim().toLowerCase() === "keep"),
    others: manifests.filter((candidate) => getPolicy(candidate) === undefined),
  };
}

async function findObjects({ namespace, objects }: ReleaseSession, release: HelmStoredRelease, manifests: readonly RenderedManifest[]): Promise<ResourceOwnership> {
  let resources: readonly KubernetesResource[];
  try {
    resources = await objects.build(manifests.map(({ content }) => `\n---\n${content}`).join(""), namespace);
  } catch (error) {
    throw new Error(`unable to build kubernetes objects for delete: ${errorMessage(error)}`, { cause: error });
  }
  return checkOwnership(objects, resources, release);
}

async function previewUninstall(session: ReleaseSession, { releaseName, ignoreNotFound = false }: UninstallReleaseOptions): Promise<UninstallResult> {
  const { log, records, options } = session;
  assertReleaseName(releaseName, "releaseContent: Release name is invalid");
  let release: HelmStoredRelease;
  try {
    release = await records.getLast(releaseName);
  } catch (error) {
    if (ignoreNotFound && error instanceof ReleaseNotFoundError) return {};
    throw error;
  }
  const { name } = release;
  try {
    const { kept, others } = splitByPolicy(release);
    const { owned, foreign, unknown } = await findObjects(session, release, others);
    if (foreign.length > 0) {
      log.warn("dry-run: resources would be skipped because they are not owned by this release", ["release", name], ["count", foreign.length]);
      for (const resource of foreign) log.warn("dry-run: would skip resource", ...describe(resource));
    }
    if (unknown.length > 0) {
      log.warn("dry-run: resources would be skipped because their ownership could not be verified", ["release", name], ["count", unknown.length]);
      for (const { resource, problem } of unknown) log.warn("dry-run: would skip resource (ownership could not be verified)", ...describe(resource), ["error", problem]);
    }
    if (owned.length > 0) {
      log.debug("dry-run: resources would be deleted", ["release", name], ["count", owned.length]);
      for (const resource of owned) log.debug("dry-run: would delete resource", ...describe(resource));
    }
    return { release, notes: formatKept(kept) };
  } catch (error) {
    options.signal?.throwIfAborted();
    log.warn("dry-run: could not find out what would be deleted", ["release", name], ["error", errorMessage(error)]);
    return { release };
  }
}

function describe({ mapping, name, namespace }: KubernetesResource): HelmLogAttribute[] {
  return [["kind", mapping.kind], ["name", name], ["namespace", namespace]];
}

const formatName = ({ mapping, name }: KubernetesResource): string => `[${mapping.kind}] ${name}`;

function formatKept(manifests: readonly RenderedManifest[]): string {
  if (manifests.length === 0) return "";
  const names = manifests.map(({ head: { kind, metadata } }) => `[${kind}] ${metadata?.name ?? ""}\n`);
  return `These resources were kept due to the resource policy:\n${names.join("")}`;
}

function formatSkipped(lines: readonly string[], reason: string): string {
  return lines.length === 0 ? "" : `${lines.length} resource(s) were not deleted because ${reason}:\n${lines.map((line) => `${line}\n`).join("")}`;
}
