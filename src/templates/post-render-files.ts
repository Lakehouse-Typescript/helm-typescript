import path from "node:path";
import { errorMessage } from "../compat/go-errors.js";
import { splitManifests } from "./manifests.js";
import { getAnnotation, hasMetadata, readResources, removeAnnotation, setAnnotation, writeResources, type Resource } from "../kubernetes/resource-yaml.js";
import { compareUtf8 } from "../string-order.js";

/* A post-renderer gets all files in one stream. An annotation of each document tells which file it belongs to. */

const filenameAnnotation = "postrenderer.helm.sh/postrender-filename";

/** Joins all files into one stream. */
export function mergeFiles(files: ReadonlyMap<string, string>): string {
  const merged: Resource[] = [];
  for (const [source, content] of [...files].sort(([left], [right]) => compareUtf8(left, right))) {
    if (path.posix.basename(source).startsWith("_")) continue;
    for (const text of splitManifests(content)) {
      for (const resource of withPrefix(`parsing ${source}`, () => readResources(text))) {
        withPrefix(`annotating ${source}`, () => setAnnotation(resource, filenameAnnotation, source));
        merged.push(resource);
      }
    }
  }
  return writeResources(merged);
}

/** Sorts the documents of a stream back into their files. Documents without a file get a name of their own, with the group in it. */
export function splitFiles(stream: string, group = ""): Map<string, string> {
  const files = new Map<string, Resource[]>();
  for (const [index, resource] of withPrefix("error parsing YAML", () => readResources(stream)).entries()) {
    if (!hasMetadata(resource)) throw new Error("getting metadata: missing Resource metadata");
    const source = getAnnotation(resource, filenameAnnotation) || `generated-by-postrender-${group === "" ? "" : `${group}-`}${index}.yaml`;
    removeAnnotation(resource, filenameAnnotation);
    const resources = files.get(source);
    if (resources) resources.push(resource);
    else files.set(source, [resource]);
  }
  return new Map(Array.from(files, ([source, resources]) => [source, writeResources(resources)]));
}

function withPrefix<T>(prefix: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    throw new Error(`${prefix}: ${errorMessage(error)}`, { cause: error });
  }
}
