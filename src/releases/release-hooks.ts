import { errorMessage } from "../compat/go-errors.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { createResources, deleteResources } from "../kubernetes/kubernetes-apply.js";
import { getKubernetesClient } from "../kubernetes/kubernetes-http.js";
import { getMetadata, type KubernetesObject, type KubernetesResource } from "../kubernetes/kubernetes-resources.js";
import { createWaiter, type HelmWaitStrategy, type Waiter } from "../kubernetes/kubernetes-wait.js";
import { readKubernetesDocuments } from "../kubernetes/kubernetes-yaml.js";
import { isRecord } from "../record.js";
import type { HelmStoredReleaseHook } from "./release-record.js";
import type { ActiveRelease } from "./release-records.js";
import type { ReleaseSession } from "./release-session.js";
import { compareUtf8 } from "../string-order.js";

/* Runs the hooks of a release: objects that Helm creates at certain points of an action and then waits for. */

export type HookEvent =
  | "pre-install" | "post-install" | "pre-upgrade" | "post-upgrade" | "pre-rollback" | "post-rollback" | "pre-delete" | "post-delete" | "test";

export interface HookSettings {
  readonly waitStrategy: HelmWaitStrategy;
  readonly timeoutMs: number;
  readonly isServerSide: boolean;
  /** Leaves out some of the hooks. */
  readonly isSelected?: (hook: HelmStoredReleaseHook) => boolean;
}

/** The result of running hooks whose objects are still there. */
export interface HookRun {
  /** Set when a hook failed. The hooks after it did not run. */
  readonly error?: unknown;
  /** Prints the logs of hooks and deletes their objects, as far as the hooks ask for it. */
  cleanUp(): Promise<void>;
}

/** Runs the hooks for an event, and cleans up after them. */
export async function runHooks(session: ReleaseSession, release: ActiveRelease, event: HookEvent, settings: HookSettings): Promise<void> {
  const { error, cleanUp } = await startHooks(session, release, event, settings);
  await cleanUp();
  if (error !== undefined) throw error;
}

export async function startHooks(session: ReleaseSession, release: ActiveRelease, event: HookEvent, settings: HookSettings): Promise<HookRun> {
  const runner = new HookRunner(session, release, settings);
  return runner.run(event);
}

/** Returns the hooks for an event, in the order in which they run. */
export function sortHooks(hooks: readonly HelmStoredReleaseHook[], event: HookEvent): readonly HelmStoredReleaseHook[] {
  return hooks.filter((hook) => getTexts(hook, "events").includes(event))
    .sort((left, right) => getWeight(left) - getWeight(right) || compareUtf8(getText(left, "name"), getText(right, "name")));
}

class HookRunner {
  private readonly waiter: Waiter;

  constructor(private readonly session: ReleaseSession, private readonly release: ActiveRelease, private readonly settings: HookSettings) {
    this.waiter = createWaiter(settings.waitStrategy, session.objects, session.log);
  }

  async run(event: HookEvent): Promise<HookRun> {
    const { isSelected = () => true } = this.settings;
    const hooks = sortHooks(this.release.hooks ?? [], event).filter(isSelected);
    const finished: HelmStoredReleaseHook[] = [];
    const nothing = async (): Promise<void> => undefined;
    for (const found of hooks) {
      const hook = this.update(found, getTexts(found, "delete_policies").length === 0 ? { delete_policies: ["before-hook-creation"] } : {});
      try {
        await this.deleteObjects(hook, "before-hook-creation");
      } catch (error) {
        return { error, cleanUp: nothing };
      }
      let resources: KubernetesResource[];
      try {
        resources = await this.build(hook);
      } catch (error) {
        return { error: new Error(`unable to build kubernetes object for ${event} hook ${hook.path}: ${errorMessage(error)}`, { cause: error }), cleanUp: nothing };
      }
      const { log, objects, options } = this.session;
      const started_at = getTime();
      const running = this.update(hook, { last_run: { started_at, phase: "Running" } });
      // Nobody knows how a hook ends when the caller cancels before that.
      const recordFailure = (): HelmStoredReleaseHook =>
        this.update(running, { last_run: options.signal?.aborted ? { started_at, phase: "Unknown" } : { started_at, completed_at: getTime(), phase: "Failed" } });
      await this.session.records.record(this.release);
      try {
        await createResources(objects, resources, { isServerSide: this.settings.isServerSide }, log);
      } catch (error) {
        recordFailure();
        return { error: new Error(`warning: Hook ${event} ${hook.path} failed: ${errorMessage(error)}`, { cause: error }), cleanUp: nothing };
      }
      try {
        await this.waiter.waitForHooks(resources, this.settings.timeoutMs);
      } catch (error) {
        const failed = recordFailure();
        return { error, cleanUp: () => this.cleanUpFailure(failed, finished) };
      }
      finished.push(this.update(running, { last_run: { started_at, completed_at: getTime(), phase: "Succeeded" } }));
    }
    return { cleanUp: () => this.cleanUpSuccess(finished) };
  }

  /** Changes a hook of the release. */
  private update(hook: HelmStoredReleaseHook, fields: Readonly<Record<string, unknown>>): HelmStoredReleaseHook {
    const updated = { ...hook, ...fields };
    this.release.hooks = (this.release.hooks ?? []).map((candidate) => candidate === hook ? updated : candidate);
    return updated;
  }

  private async cleanUpSuccess(hooks: readonly HelmStoredReleaseHook[]): Promise<void> {
    for (const hook of hooks.toReversed()) {
      await this.printLogs(hook, "hook-succeeded");
      await this.deleteObjects(hook, "hook-succeeded");
    }
  }

  private async cleanUpFailure(failed: HelmStoredReleaseHook, finished: readonly HelmStoredReleaseHook[]): Promise<void> {
    await this.printLogs(failed, "hook-failed");
    try {
      await this.deleteObjects(failed, "hook-failed");
    } catch (error) {
      this.session.log.info(`error deleting the hook resource on hook failure: ${errorMessage(error)}`);
    }
    for (const hook of finished) await this.deleteObjects(hook, "hook-succeeded");
  }

  private build({ manifest }: HelmStoredReleaseHook): Promise<KubernetesResource[]> {
    return this.session.objects.build(manifest, this.session.namespace, { isNew: true });
  }

  private async deleteObjects(hook: HelmStoredReleaseHook, policy: string): Promise<void> {
    // Deleting a definition would also delete all objects of the kind.
    if (hook.kind === "CustomResourceDefinition" || !getTexts(hook, "delete_policies").includes(policy)) return;
    const { log, objects } = this.session;
    let resources: KubernetesResource[];
    try {
      resources = await this.build(hook);
    } catch (error) {
      throw new Error(`unable to build kubernetes object for deleting hook ${hook.path}: ${errorMessage(error)}`, { cause: error });
    }
    const problems = await deleteResources(objects, resources, "Background", log);
    if (problems.length > 0) throw new AggregateError(problems, problems.map(({ message }) => message).join("; "));
    await this.waiter.waitUntilDeleted(resources, this.settings.timeoutMs);
  }

  private async printLogs(hook: HelmStoredReleaseHook, policy: string): Promise<void> {
    if (!getTexts(hook, "output_log_policies").includes(policy)) return;
    const name = getText(hook, "name");
    try {
      if (hook.kind === "Job") await this.printPodLogs(hook, { labelSelector: `job-name=${name}` });
      else if (hook.kind === "Pod") await this.printPodLogs(hook, { fieldSelector: `metadata.name=${name}` });
    } catch (error) {
      this.session.log.info(`error outputting logs for hook failure: ${errorMessage(error)}`);
    }
  }

  private async printPodLogs(hook: HelmStoredReleaseHook, query: Readonly<Record<string, string>>): Promise<void> {
    const { objects, options } = this.session;
    if (options.onHookLog === undefined) return;
    const namespace = getNamespace(hook) || this.release.namespace;
    let pods: readonly KubernetesObject[];
    try {
      pods = await objects.findPods(namespace, query);
    } catch (error) {
      throw new Error(`failed to get pod list with options: ${JSON.stringify(query)} with error: ${errorMessage(error)}`, { cause: error });
    }
    for (const pod of pods) {
      const name = String(getMetadata(pod).name);
      for (const container of getContainers(pod, "containers")) {
        let log: string;
        try {
          log = await readPodLog(this.session, namespace, name, container);
        } catch (error) {
          throw new Error(`failed to stream pod logs for pod: ${name}, container: ${container}`, { cause: error });
        }
        options.onHookLog(log);
      }
    }
  }
}

export async function readPodLog({ options }: ReleaseSession, namespace: string, pod: string, container: string): Promise<string> {
  const stream = await getKubernetesClient(options).stream({
    path: `/api/v1/namespaces/${namespace}/pods/${pod}/log`,
    query: { container },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

export function getContainers({ spec }: KubernetesObject, field: "initContainers" | "containers"): readonly string[] {
  const containers = isRecord(spec) ? spec[field] : undefined;
  return (Array.isArray(containers) ? containers.filter(isRecord) : []).map(({ name }) => String(name));
}

function getNamespace({ manifest }: HelmStoredReleaseHook): string {
  for (const { object } of readKubernetesDocuments(manifest)) {
    if (!isRecord(object)) return "";
    const { namespace } = getMetadata(object);
    return typeof namespace === "string" ? namespace : "";
  }
  return "";
}

const getTime = (): string => formatGoLocalTime(new Date());
const getText = (hook: HelmStoredReleaseHook, field: string): string => typeof hook[field] === "string" ? hook[field] : "";
const getWeight = ({ weight }: HelmStoredReleaseHook): number => typeof weight === "number" ? weight : 0;

function getTexts(hook: HelmStoredReleaseHook, field: string): readonly string[] {
  const value = hook[field];
  return Array.isArray(value) ? value.map(String) : [];
}
