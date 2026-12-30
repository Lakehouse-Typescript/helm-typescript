import { readFile } from "node:fs/promises";
import { quoteGoString } from "../compat/go-quote.js";
import { defaultRepositoryConfigPath } from "../helm-paths.js";

/** The first official repositories, which Helm moved in 2020. */
const movedRepositories = [
  { name: "stable", oldHost: "kubernetes-charts.storage.googleapis.com", newUrl: "https://charts.helm.sh/stable" },
  { name: "incubator", oldHost: "kubernetes-charts-incubator.storage.googleapis.com", newUrl: "https://charts.helm.sh/incubator" },
];

/** Describes the repositories that still use an address which no longer works. A broken file is reported by the commands that need it. */
export async function describeExpiredRepositories(filePath = defaultRepositoryConfigPath()): Promise<string> {
  const source = await readFile(filePath, "utf8").catch(() => "");
  // Only very old files can hold such an address, so most commands need not parse the file.
  if (!movedRepositories.some(({ oldHost }) => source.includes(oldHost))) return "";
  const { parseRepositoryFile } = await import("./repository-file.js");

  let warnings = "";
  try {
    const { repositories } = parseRepositoryFile(source);
    for (const { name, oldHost, newUrl } of movedRepositories) {
      const repository = repositories.find((candidate) => candidate.name === name);
      if (repository === undefined) break;
      if (!repository.url.includes(oldHost)) continue;
      const [quotedName, quotedUrl] = [quoteGoString(name), quoteGoString(newUrl)];
      warnings += `WARNING: ${quoteGoString(oldHost)} is deprecated for ${quotedName} and will be deleted Nov. 13, 2020.\n`
        + `WARNING: You should switch to ${quotedUrl} via:\n`
        + `WARNING: helm repo add ${quotedName} ${quotedUrl} --force-update\n`;
    }
  } catch {
    return "";
  }
  return warnings;
}
