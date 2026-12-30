import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage } from "../compat/go-errors.js";
import { formatGoDuration } from "../compat/time/go-time.js";
import type { HelmLog } from "../helm-log.js";
import { findApiError, isNotFound } from "./kubernetes-http.js";
import { getGroupVersion, getMetadata, type KubernetesObject, type KubernetesObjects, type KubernetesResource } from "./kubernetes-resources.js";
import { computeJobResult, computePodResult, computeStatus, isUnschedulable, readField, schedulingTime, type ObjectStatus, type StatusRule } from "./kubernetes-status.js";
import { watchObjects, type WatchTarget } from "./kubernetes-watch.js";
import { isRecord } from "../record.js";

/** How Helm finds out that objects are ready: "watcher" follows them, "legacy" asks again and again, "hookOnly" only looks at hooks. */
export type HelmWaitStrategy = "watcher" | "hookOnly" | "legacy";

/** Waits for objects of a cluster. Each function throws when the objects don't get there in time. */
export interface Waiter {
  waitUntilReady(resources: readonly KubernetesResource[], timeoutMs: number, options?: { readonly includesJobs?: boolean }): Promise<void>;
  /** Waits for hooks: jobs and pods have to finish. */
  waitForHooks(resources: readonly KubernetesResource[], timeoutMs: number): Promise<void>;
  waitUntilDeleted(resources: readonly KubernetesResource[], timeoutMs: number): Promise<void>;
}

const strategies = ["watcher", "hookOnly", "legacy"];

export function createWaiter(strategy: HelmWaitStrategy, objects: KubernetesObjects, log: HelmLog): Waiter {
  switch (strategy) {
    case "watcher": return new StatusWaiter(objects, log);
    case "hookOnly": return new HookWaiter(objects, log);
    case "legacy": return new LegacyWaiter(objects, log);
    default: throw new Error(`unknown wait strategy (s${String(strategy)}). Valid values are: ${strategies.join(", ")}`);
  }
}

/** Runs an action with a signal that ends it after the given time. Zero means no limit. */
async function withDeadline<T>(timeoutMs: number, signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stop = (): void => controller.abort(new Error("context canceled"));
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error("context deadline exceeded")), timeoutMs) : undefined;
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  try {
    return await action(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

const formatTime = (milliseconds: number): string => formatGoDuration(BigInt(Math.round(milliseconds)) * 1_000_000n);

// Following objects

const defaultWatchTime = 30_000;
/** Objects are looked at again after this time, even without a change. */
const reviewTime = 180_000;

class StatusWaiter implements Waiter {
  constructor(protected readonly objects: KubernetesObjects, protected readonly log: HelmLog) {}

  async waitUntilReady(resources: readonly KubernetesResource[], timeoutMs: number, { includesJobs = false }: { readonly includesJobs?: boolean } = {}): Promise<void> {
    const rule: StatusRule = (object) => includesJobs && isBuiltIn(object, "batch", "Job") ? computeJobResult(object) : computeStatus(object);
    await this.waitForStatus(resources, timeoutMs, rule);
  }

  async waitForHooks(resources: readonly KubernetesResource[], timeoutMs: number): Promise<void> {
    await this.waitForStatus(resources, timeoutMs, (object) => {
      if (isBuiltIn(object, "batch", "Job")) return computeJobResult(object);
      if (isBuiltIn(object, "", "Pod")) return computePodResult(object);
      return { status: "Current", message: "Resource is current" };
    });
  }

  async waitUntilDeleted(resources: readonly KubernetesResource[], timeoutMs: number): Promise<void> {
    const time = timeoutMs === 0 ? defaultWatchTime : timeoutMs;
    this.log.debug("waiting for resources to be deleted", ["count", resources.length], ["timeout", formatTime(time)]);
    await withDeadline(time, this.objects.signal, async (signal) => {
      const statuses = await this.follow(resources, "NotFound", computeStatus, signal);
      const problems = statuses.filter(({ status }) => status !== "NotFound" && status !== "Unknown")
        .map(({ resource, status, message }) => `resource ${formatPlace(resource)} still exists. status: ${status}, message: ${message}`);
      throwProblems(problems, signal);
    });
  }

  private async waitForStatus(resources: readonly KubernetesResource[], timeoutMs: number, rule: StatusRule): Promise<void> {
    const time = timeoutMs === 0 ? defaultWatchTime : timeoutMs;
    this.log.debug("waiting for resources", ["count", resources.length], ["timeout", formatTime(time)]);
    const watched = resources.filter(({ mapping, object }) => getGroupVersion(mapping) !== "apps/v1" || mapping.kind !== "Deployment" || readField(object, "spec", "paused") !== true);
    await withDeadline(time, this.objects.signal, async (signal) => {
      const statuses = await this.follow(watched, "Current", rule, signal);
      const problems = statuses.filter(({ status }) => status !== "Current")
        .map(({ resource, status, message }) => `resource ${formatPlace(resource)} not ready. status: ${status}, message: ${message}`);
      throwProblems(problems, signal);
    });
  }

  /** Follows the objects until all have the status, or have failed. Also returns when the signal ends the wait. */
  private async follow(
    resources: readonly KubernetesResource[],
    desired: "Current" | "NotFound",
    rule: StatusRule,
    outerSignal: AbortSignal,
  ): Promise<(ObjectStatus & { readonly resource: KubernetesResource })[]> {
    const tracked = new Map(resources.map((resource) => [keyOf(resource), { resource, status: "Unknown", message: "" } as ObjectStatus & { readonly resource: KubernetesResource }]));
    const targets = groupTargets(resources);
    const controller = new AbortController();
    const signal = AbortSignal.any([outerSignal, controller.signal]);
    let waiting = targets.length;
    const check = (): void => {
      if (waiting > 0) return;
      const relevant = [...tracked.values()].filter(({ status }) => desired === "NotFound" ? status !== "Unknown" : status !== "Failed");
      const others = relevant.filter(({ status }) => status !== desired).sort((left, right) => left.resource.name < right.resource.name ? -1 : 1);
      const [first] = others;
      if (first === undefined) {
        this.log.debug("all resources achieved desired status", ["desiredStatus", desired], ["resourceCount", relevant.length]);
        controller.abort();
        return;
      }
      const { resource: { namespace, name, mapping }, status } = first;
      this.log.debug("waiting for resource", ["namespace", namespace], ["name", name], ["kind", mapping.kind], ["expectedStatus", desired], ["actualStatus", status]);
    };
    const timers = new Set<NodeJS.Timeout>();
    signal.addEventListener("abort", () => timers.forEach((timer) => clearTimeout(timer)));
    if (targets.length === 0) return [];

    try {
      await Promise.all(targets.map(async ({ mapping, namespace, names }) => {
        const present = new Map<string, KubernetesObject>();
        const evaluate = async (object: KubernetesObject): Promise<void> => {
          const key = keyOf({ mapping, namespace, name: String(getMetadata(object).name) });
          const entry = tracked.get(key);
          if (entry === undefined) return;
          present.set(key, object);
          const status = await this.readStatus(object, rule, signal);
          // A newer state may have come in during the request.
          if (signal.aborted || present.get(key) !== object) return;
          tracked.set(key, { resource: entry.resource, ...status });
          if (status.status === "InProgress" && isUnschedulable(object)) {
            const timer = setTimeout(() => void evaluate(object), schedulingTime);
            timers.add(timer);
          }
          check();
        };
        const review = setInterval(() => present.forEach((object) => void evaluate(object)), reviewTime);
        timers.add(review);
        const [name] = names;
        const target: WatchTarget = { mapping, namespace, ...(names.size === 1 && name !== undefined ? { name } : {}) };
        await watchObjects(this.objects, target, {
          onChange: (object) => void evaluate(object),
          onDelete: (object) => {
            const key = keyOf({ mapping, namespace, name: String(getMetadata(object).name) });
            const entry = tracked.get(key);
            present.delete(key);
            if (entry !== undefined) tracked.set(key, { resource: entry.resource, status: "NotFound", message: "Resource not found" });
            check();
          },
          onReady: () => {
            waiting -= 1;
            // The objects that were just reported come first.
            setImmediate(() => signal.aborted || check());
          },
        }, signal);
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      }));
    } finally {
      controller.abort();
    }
    return resources.map((resource) => tracked.get(keyOf(resource))).filter((entry) => entry !== undefined);
  }

  private async readStatus(object: KubernetesObject, rule: StatusRule, signal: AbortSignal): Promise<ObjectStatus> {
    try {
      const status = rule(object);
      if (status.status !== "InProgress" || !hasOwnPods(object)) return status;
      const failures = await this.countFailedPods(object);
      return failures === 0 ? status : { status: "Failed", message: `${failures} pods have failed` };
    } catch (error) {
      if (signal.aborted) return { status: "Unknown", message: "" };
      return isNotFound(error) ? { status: "NotFound", message: "Resource not found" } : { status: "Unknown", message: "" };
    }
  }

  private async countFailedPods(object: KubernetesObject): Promise<number> {
    const selector = readField(object, "spec", "selector");
    if (!isRecord(selector)) throw new Error("no selector found");
    const pods = await this.objects.findPods(String(getMetadata(object).namespace), { labelSelector: formatLabelSelector(selector) });
    return pods.map((pod): KubernetesObject => ({ ...pod, apiVersion: "v1", kind: "Pod" })).filter((pod) => computeStatus(pod).status === "Failed" && !isUnschedulable(pod)).length;
  }
}

class HookWaiter extends StatusWaiter {
  override async waitUntilReady(): Promise<void> {}
  override async waitUntilDeleted(): Promise<void> {}
}

function throwProblems(problems: readonly string[], signal: AbortSignal): void {
  const all = signal.aborted ? [...problems, errorMessage(signal.reason)] : problems;
  if (all.length > 0) throw new Error(all.join("\n"));
}

function groupTargets(resources: readonly KubernetesResource[]): readonly { readonly mapping: KubernetesResource["mapping"]; readonly namespace: string; readonly names: ReadonlySet<string> }[] {
  const targets = new Map<string, { readonly mapping: KubernetesResource["mapping"]; readonly namespace: string; readonly names: Set<string> }>();
  for (const { mapping, namespace, name } of resources) {
    const key = `${mapping.group}/${mapping.kind}/${namespace}`;
    const target = targets.get(key) ?? { mapping, namespace, names: new Set<string>() };
    target.names.add(name);
    targets.set(key, target);
  }
  return [...targets.values()];
}

const keyOf = ({ mapping: { group, kind }, namespace, name }: Pick<KubernetesResource, "mapping" | "namespace" | "name">): string => `${group}/${kind}/${namespace}/${name}`;
const formatPlace = ({ mapping, namespace, name }: KubernetesResource): string => `${mapping.kind}/${namespace}/${name}`;

function isBuiltIn({ apiVersion, kind }: KubernetesObject, group: string, name: string): boolean {
  const text = String(apiVersion);
  return kind === name && (text.includes("/") ? text.slice(0, text.indexOf("/")) : "") === group;
}

const hasOwnPods = (object: KubernetesObject): boolean => isBuiltIn(object, "apps", "StatefulSet") || isBuiltIn(object, "apps", "ReplicaSet");

/** Writes the selector of an object as the text that the API server takes. */
export function formatLabelSelector({ matchLabels, matchExpressions }: KubernetesObject): string {
  const parts: (readonly [key: string, text: string])[] = Object.entries(isRecord(matchLabels) ? matchLabels : {}).map(([key, value]) => [key, `${key}=${String(value)}`]);
  for (const expression of Array.isArray(matchExpressions) ? matchExpressions.filter(isRecord) : []) {
    const { operator, values } = expression;
    const key = String(expression.key);
    const list = `(${(Array.isArray(values) ? values.map(String) : []).sort().join(",")})`;
    if (operator === "In") parts.push([key, `${key} in ${list}`]);
    else if (operator === "NotIn") parts.push([key, `${key} notin ${list}`]);
    else if (operator === "Exists") parts.push([key, key]);
    else if (operator === "DoesNotExist") parts.push([key, `!${key}`]);
    else throw new Error(`${JSON.stringify(operator)} is not a valid label selector operator`);
  }
  return parts.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, text]) => text).join(",");
}

// Asking again and again

const pollTime = 2000;
const maxFailures = 30;

class LegacyWaiter implements Waiter {
  constructor(private readonly objects: KubernetesObjects, private readonly log: HelmLog) {}

  async waitUntilReady(resources: readonly KubernetesResource[], timeoutMs: number, { includesJobs = false }: { readonly includesJobs?: boolean } = {}): Promise<void> {
    this.log.debug("beginning wait for resources", ["count", resources.length], ["timeout", formatTime(timeoutMs)]);
    const { isReady } = await import("./kubernetes-ready.js");
    const failures = new Map<KubernetesResource, number>();
    await this.poll(timeoutMs, async () => {
      for (const resource of resources) {
        try {
          if (!await isReady(this.objects, resource, { includesJobs, log: this.log })) return false;
          failures.delete(resource);
        } catch (error) {
          this.objects.signal?.throwIfAborted();
          if (!this.mayPass(resource, error)) throw error;
          const count = (failures.get(resource) ?? 0) + 1;
          failures.set(resource, count);
          if (count > maxFailures) {
            this.log.debug("max number of retries reached", ["resource", resource.name], ["retries", count]);
            throw error;
          }
          this.log.debug("retrying resource readiness", ["resource", resource.name], ["currentRetries", count - 1], ["maxRetries", maxFailures]);
          return false;
        }
      }
      return true;
    });
  }

  async waitUntilDeleted(resources: readonly KubernetesResource[], timeoutMs: number): Promise<void> {
    this.log.debug("beginning wait for resources to be deleted", ["count", resources.length], ["timeout", formatTime(timeoutMs)]);
    const start = Date.now();
    const elapsed = (): string => formatTime(Math.round((Date.now() - start) / 1000) * 1000);
    try {
      await this.poll(timeoutMs, async () => {
        for (const resource of resources) {
          try {
            await this.objects.refresh(resource);
            return false;
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
        return true;
      });
    } catch (error) {
      this.log.debug("wait for resources failed", ["elapsed", elapsed()], ["error", errorMessage(error)]);
      throw error;
    }
    this.log.debug("wait for resources succeeded", ["elapsed", elapsed()]);
  }

  async waitForHooks(resources: readonly KubernetesResource[], timeoutMs: number): Promise<void> {
    if (resources.length === 0) throw new Error("no objects visited");
    const results = await Promise.allSettled(resources.map((resource) => this.waitForHook(resource, timeoutMs)));
    const problems = results.flatMap((result) => result.status === "rejected" ? [errorMessage(result.reason)] : []);
    if (problems.length > 0) throw new Error(problems.join("\n"));
  }

  private async waitForHook(resource: KubernetesResource, timeoutMs: number): Promise<void> {
    const { mapping, name, namespace } = resource;
    const { kind } = mapping;
    if (kind !== "Job" && kind !== "Pod") return;
    this.log.debug("watching for resource changes", ["kind", kind], ["resource", name], ["timeout", formatTime(timeoutMs)]);
    const controller = new AbortController();
    let problem: Error | undefined;
    let isDone = false;
    const finish = (error?: Error): void => {
      if (isDone) return;
      problem = error;
      isDone = true;
      controller.abort();
    };
    await withDeadline(timeoutMs, this.objects.signal, (deadline) => watchObjects(this.objects, { mapping, namespace, name }, {
      onChange: (object) => {
        this.log.debug("add/modify event received", ["resource", name]);
        const { status } = kind === "Job" ? computeJobResult(object) : computePodResult(object);
        if (status === "Current") finish();
        if (status !== "Failed") return;
        const { reason } = findFailure(object);
        if (kind === "Job") this.log.error("job failed", ["job", name], ["reason", reason]);
        else this.log.error("pod failed", ["pod", name]);
        finish(new Error(kind === "Job" ? `job ${name} failed: ${reason}` : `pod ${name} failed`));
      },
      onDelete: () => {
        this.log.debug("deleted event received", ["resource", name]);
        finish();
      },
      onReady: () => undefined,
    }, AbortSignal.any([deadline, controller.signal])));
    if (problem !== undefined) throw problem;
    if (!isDone) throw new Error("timed out waiting for the condition");
  }

  private async poll(timeoutMs: number, check: () => Promise<boolean>): Promise<void> {
    await withDeadline(timeoutMs, this.objects.signal, async (signal) => {
      while (true) {
        signal.throwIfAborted();
        if (await check()) return;
        try {
          await sleep(pollTime, undefined, { signal });
        } catch {
          throw signal.reason;
        }
      }
    });
  }

  private mayPass(resource: KubernetesResource, error: unknown): boolean {
    this.log.debug("error received when checking resource status", ["resource", resource.name], ["error", errorMessage(error)]);
    const code = findApiError(error)?.code;
    if (code === undefined) {
      this.log.debug("retryable error assumed", ["resource", resource.name]);
      return true;
    }
    const retryable = code === 0 || code === 429 || code >= 500 && code !== 501;
    this.log.debug("status code received", ["resource", resource.name], ["statusCode", code], ["retryable", retryable]);
    return retryable;
  }
}

function findFailure(object: KubernetesObject): { readonly reason: string } {
  const conditions = readField(object, "status", "conditions");
  const condition = (Array.isArray(conditions) ? conditions : []).find((entry) => isRecord(entry) && entry.type === "Failed" && entry.status === "True") as KubernetesObject | undefined;
  return { reason: String(condition?.reason ?? "") };
}
