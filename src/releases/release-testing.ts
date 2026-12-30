import type { ColorMode } from "../cli/environment.js";
import { ReleaseTestError, runHelmReleaseOperation } from "../error-definitions.js";
import { errorMessage } from "../compat/go-errors.js";
import type { KubernetesObject } from "../kubernetes/kubernetes-resources.js";
import { getContainers, readPodLog, sortHooks, startHooks } from "./release-hooks.js";
import { assertReleaseName } from "./release-names.js";
import type { HelmStoredRelease, HelmStoredReleaseHook } from "./release-record.js";
import type { ActiveRelease } from "./release-records.js";
import { defaultTimeout, ReleaseSession } from "./release-session.js";
import { formatReleaseReport, type OutputFormat } from "./release-status.js";
import { KubernetesReleaseStorage, type HelmReleaseStorageOptions, type WritableReleaseStorage } from "./release-storage.js";

export interface ReleaseTestOptions extends HelmReleaseStorageOptions {
  readonly releaseName: string;
  /** The limit for each test. The default is five minutes. */
  readonly timeoutMs?: number;
  /** Adds the logs of the test pods to the output. */
  readonly logs?: boolean;
  /** Runs only these tests. */
  readonly includeHookNames?: readonly string[];
  /** Leaves out these tests. */
  readonly excludeHookNames?: readonly string[];
  readonly output?: OutputFormat;
  readonly colorMode?: ColorMode;
  /** Adds the values, hooks and manifest to the output. */
  readonly showDetails?: boolean;
}

export interface ReleaseTestResult {
  readonly release: HelmStoredRelease;
  readonly output: string;
}

/** Runs the test hooks of a release. When one fails, the cause of the error is a `ReleaseTestError`. */
export async function runReleaseTests(
  options: ReleaseTestOptions,
  storage: WritableReleaseStorage = new KubernetesReleaseStorage(),
): Promise<ReleaseTestResult> {
  return runHelmReleaseOperation("test", options.signal, () => testRelease(new ReleaseSession(options, storage), options));
}

async function testRelease(session: ReleaseSession, options: ReleaseTestOptions): Promise<ReleaseTestResult> {
  const { releaseName, timeoutMs = defaultTimeout, includeHookNames = [], excludeHookNames = [] } = options;
  const { records } = session;
  await session.checkReachable();
  assertReleaseName(releaseName, "releaseTest: Release name is invalid");
  const release: ActiveRelease = { ...await records.getLast(releaseName) };
  const isExcluded = ({ name }: HelmStoredReleaseHook): boolean => excludeHookNames.includes(String(name));
  const isSelected = (hook: HelmStoredReleaseHook): boolean =>
    !isExcluded(hook) && (includeHookNames.length === 0 || includeHookNames.includes(String(hook.name)));

  const { error, cleanUp } = await startHooks(session, release, "test", {
    waitStrategy: "watcher", timeoutMs, isServerSide: release.applyMethod === "ssa", isSelected,
  });
  const problems: unknown[] = error === undefined ? [] : [error];
  // Like Helm, puts the hooks that were left out before the others.
  const getPlace = (hook: HelmStoredReleaseHook): number => isExcluded(hook) ? 0 : isSelected(hook) ? 2 : 1;
  release.hooks = (release.hooks ?? []).toSorted((left, right) => getPlace(left) - getPlace(right));
  try {
    await records.update(release);
  } catch (failure) {
    if (problems.length === 0) problems.push(failure);
  }
  let output = formatReleaseReport(release, { ...options, hideNotes: true });
  if (options.logs) {
    const logs = await readTestLogs(session, sortHooks(release.hooks ?? [], "test").filter(isSelected));
    output += `\n${logs.text}`;
    problems.push(...logs.problems);
  }
  try {
    await cleanUp();
  } catch (failure) {
    if (problems.length === 0) problems.push(failure);
  }
  if (problems.length > 0) throw new ReleaseTestError(problems.map(errorMessage).join("\n"), { release, output }, { cause: problems[0] });
  return { release, output };
}

async function readTestLogs(session: ReleaseSession, hooks: readonly HelmStoredReleaseHook[]): Promise<{ readonly text: string; readonly problems: readonly Error[] }> {
  const { namespace, objects } = session;
  const problems: Error[] = [];
  let text = "";
  for (const hook of hooks) {
    if (hook.kind !== "Pod" || problems.length > 0) continue;
    const name = String(hook.name);
    let pod: KubernetesObject;
    try {
      pod = await objects.getPod(namespace, name);
    } catch (error) {
      problems.push(new Error(`unable to get pod ${name}: ${errorMessage(error)}`, { cause: error }));
      continue;
    }
    for (const container of [...getContainers(pod, "initContainers"), ...getContainers(pod, "containers")]) {
      try {
        const log = await readPodLog(session, namespace, name, container);
        text += `POD LOGS: ${name} (${container})\n${log}\n`;
      } catch (error) {
        problems.push(new Error(`unable to get logs for pod ${name}, container ${container}: ${errorMessage(error)}`, { cause: error }));
      }
    }
  }
  return { text, problems };
}
