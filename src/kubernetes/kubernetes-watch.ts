import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage } from "../compat/go-errors.js";
import type { ResourceMapping } from "./kubernetes-discovery.js";
import { findApiError, isForbidden, isNotFound } from "./kubernetes-http.js";
import { parseKubernetesJson } from "./kubernetes-json.js";
import { getCollectionPath, getMetadata, type KubernetesObject, type KubernetesObjects } from "./kubernetes-resources.js";
import { isRecord } from "../record.js";

export interface WatchTarget {
  readonly mapping: ResourceMapping;
  readonly namespace: string;
  /** Watches only the object with this name. */
  readonly name?: string;
}

export interface WatchHandlers {
  /** Receives every object at the start, and then each change. */
  readonly onChange: (object: KubernetesObject) => void;
  readonly onDelete: (object: KubernetesObject) => void;
  /** Runs once all objects that exist at the start have been reported. */
  readonly onReady: () => void;
}

const firstDelay = 800;
const maxDelay = 30_000;
const pageSize = 500;
/** The server ends a watch after this time. The client then starts the next one. */
const watchSeconds = 300;

/**
 * Follows the objects of a kind until the signal ends it. Problems with the connection only cause a pause.
 * It fails when the user may not see the objects, and returns when the cluster no longer has the kind.
 */
export async function watchObjects(objects: KubernetesObjects, target: WatchTarget, handlers: WatchHandlers, signal: AbortSignal): Promise<void> {
  const known = new Map<string, KubernetesObject>();
  const keyOf = (object: KubernetesObject): string => String(getMetadata(object).name);
  const report = (object: KubernetesObject): void => {
    known.set(keyOf(object), object);
    handlers.onChange(object);
  };
  const remove = (object: KubernetesObject): void => {
    known.delete(keyOf(object));
    handlers.onDelete(object);
  };
  let resourceVersion = "";
  let delay = firstDelay;
  let isReady = false;
  while (!signal.aborted) {
    try {
      if (resourceVersion === "") {
        const list = await listObjects(objects, target, signal);
        const names = new Set(list.items.map(keyOf));
        for (const [name, object] of known) if (!names.has(name)) remove(object);
        for (const object of list.items) report(object);
        ({ resourceVersion } = list);
        if (!isReady) handlers.onReady();
        isReady = true;
      }
      for await (const { type, object } of readEvents(objects, target, resourceVersion, signal)) {
        if (type === "ERROR") {
          resourceVersion = "";
          break;
        }
        delay = firstDelay;
        resourceVersion = String(getMetadata(object).resourceVersion ?? resourceVersion);
        if (type === "ADDED" || type === "MODIFIED") report(object);
        else if (type === "DELETED") remove(object);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (isForbidden(error)) throw error;
      if (isNotFound(error)) return;
      if (findApiError(error)?.code === 410) resourceVersion = "";
    }
    try {
      await sleep(delay * (1 + Math.random()), undefined, { signal });
    } catch {
      return;
    }
    delay = Math.min(delay * 2, maxDelay);
  }
}

async function listObjects(objects: KubernetesObjects, target: WatchTarget, signal: AbortSignal): Promise<{ readonly items: readonly KubernetesObject[]; readonly resourceVersion: string }> {
  const items: KubernetesObject[] = [];
  let next: string | undefined;
  while (true) {
    const query = { ...selectName(target), limit: pageSize, continue: next };
    let list: KubernetesObject;
    try {
      const { body } = await objects.client.request({ path: getCollectionPath(target.mapping, target.namespace), query, signal });
      list = isRecord(body) ? body : {};
    } catch (error) {
      throw new Error(`failed to list *unstructured.Unstructured: ${errorMessage(error)}`, { cause: error });
    }
    const { group, version, kind } = target.mapping;
    // The items of a list don't say what they are.
    const head = { apiVersion: group === "" ? version : `${group}/${version}`, kind };
    for (const item of Array.isArray(list.items) ? list.items : []) if (isRecord(item)) items.push({ ...head, ...item });
    const metadata = getMetadata(list);
    if (typeof metadata.continue !== "string" || metadata.continue === "") return { items, resourceVersion: String(metadata.resourceVersion ?? "") };
    next = metadata.continue;
  }
}

async function* readEvents(
  objects: KubernetesObjects,
  target: WatchTarget,
  resourceVersion: string,
  signal: AbortSignal,
): AsyncGenerator<{ readonly type: string; readonly object: KubernetesObject }> {
  const query = { ...selectName(target), watch: true, allowWatchBookmarks: true, resourceVersion, timeoutSeconds: watchSeconds + Math.floor(Math.random() * watchSeconds) };
  const stream = await objects.client.stream({ path: getCollectionPath(target.mapping, target.namespace), query, signal });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (line === "") continue;
      const event = parseKubernetesJson(line);
      if (isRecord(event) && typeof event.type === "string" && isRecord(event.object)) yield { type: event.type, object: event.object };
    }
  } finally {
    stream.destroy();
  }
}

function selectName({ name }: WatchTarget): { readonly fieldSelector?: string } {
  return name === undefined ? {} : { fieldSelector: `metadata.name=${name}` };
}
