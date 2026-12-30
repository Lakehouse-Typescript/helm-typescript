import { errorMessage } from "../compat/go-errors.js";
import type { HelmLog } from "../helm-log.js";
import { splitApiVersion } from "../kubernetes/kubernetes-discovery.js";
import { isNotFound } from "../kubernetes/kubernetes-http.js";
import { getCollectionPath, getPath, type KubernetesObject, type KubernetesObjects } from "../kubernetes/kubernetes-resources.js";

/** Creates the template function `lookup`, which reads objects of a cluster. What doesn't exist gives an empty map. */
export function createLookup(objects: KubernetesObjects, log: HelmLog): (...args: unknown[]) => Promise<KubernetesObject> {
  return async (...args) => {
    const [apiVersion = "", kind = "", namespace = "", name = ""] = args.map(String);
    const { group, version } = splitApiVersion(apiVersion);
    const kinds = await listKinds(objects, log, apiVersion, `${group}/${version}, Kind=${kind}`);
    const found = kinds.find((candidate) => candidate.kind === kind && !candidate.name.includes("/"));
    if (found === undefined) return {};
    const mapping = { group, version, kind, resource: found.name, isNamespaced: found.isNamespaced };
    const path = name === "" ? getCollectionPath(mapping, namespace) : getPath({ mapping, namespace, name });
    try {
      const { body } = await objects.client.request({ path, ...(objects.signal === undefined ? {} : { signal: objects.signal }) });
      return body as KubernetesObject;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const place = [["apiVersion", apiVersion], ["kind", kind], ["namespace", namespace]] as const;
      if (name === "") log.debug("lookup: resource list not found", ...place);
      else log.debug("lookup: resource not found", ...place, ["name", name]);
      return {};
    }
  };
}

async function listKinds(objects: KubernetesObjects, log: HelmLog, apiVersion: string, description: string): ReturnType<KubernetesObjects["discovery"]["getResources"]> {
  try {
    return await objects.discovery.getResources(apiVersion);
  } catch (error) {
    objects.signal?.throwIfAborted();
    const problem = errorMessage(error);
    log.error("unable to retrieve resource list", ["GroupVersion", apiVersion], ["error", problem]);
    log.error("unable to get apiresource", ["groupVersionKind", description], ["error", problem]);
    throw new Error(`unable to get apiresource from unstructured: ${description}: ${problem}`, { cause: error });
  }
}
