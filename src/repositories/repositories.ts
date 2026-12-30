import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomically } from "../atomic-write.js";
import { downloadRepositoryIndex, assertRepositoryUrl, getIndexCachePath, getterOptionsFor } from "../charts/chart-downloader.js";
import { fetchContent } from "./getter.js";
import { errorMessage, isMissingFile, withErrorPrefix } from "../compat/go-errors.js";
import { encodeGoJson } from "../compat/encoding/go-json.js";
import { quoteGoString } from "../compat/go-quote.js";
import { defaultRepositoryCachePath, defaultRepositoryConfigPath } from "../helm-paths.js";
import type { PluginDirectoryOptions } from "../plugins/plugin-loader.js";
import {
  createRepository,
  isMissingRepositoryFile,
  isSameRepository,
  loadRepositoryFile,
  loadRepositoryFileIfExists,
  withRepositoryLock,
  writeRepositoryFile,
  type HelmRepositoryEntry,
  type RepositoryFile,
} from "./repository-file.js";
import {
  createRepositoryIndex,
  formatRepositoryIndex,
  indexDirectory,
  loadRepositoryIndex,
  mergeRepositoryIndex,
  parseRepositoryIndex,
  sortRepositoryIndex,
  type RepositoryIndex,
} from "./repository-index.js";
import { formatTable } from "../cli/table.js";
import { stringifyYaml } from "../yaml.js";

export { defaultRepositoryCachePath, defaultRepositoryConfigPath };
export type { HelmRepositoryEntry };

const deprecatedRepositories: Readonly<Record<string, string>> = {
  "//kubernetes-charts.storage.googleapis.com": "https://charts.helm.sh/stable",
  "//kubernetes-charts-incubator.storage.googleapis.com": "https://charts.helm.sh/incubator",
};

export interface RepositoryOperationOptions {
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly pluginsDirectory?: string;
  readonly timeoutMs?: number;
  readonly onMessage?: (message: string) => void;
  readonly onWarning?: (message: string) => void;
}

export interface AddRepositoryOptions extends RepositoryOperationOptions {
  readonly username?: string;
  readonly password?: string;
  /** Asks for the password when there is a username without one. */
  readonly readPassword?: () => Promise<string>;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly forceUpdate?: boolean;
  readonly allowDeprecatedRepos?: boolean;
}

export async function addChartRepository(name: string, repositoryUrl: string, options: AddRepositoryOptions = {}): Promise<void> {
  if (!options.allowDeprecatedRepos) assertCurrentRepository(repositoryUrl);
  const file = await loadRepositoryFileForUpdate(options.repositoryConfig);
  const { username = "" } = options;
  const password = options.password || (username === "" ? "" : await options.readPassword?.());
  if (name.includes("/")) throw new Error(`repository name (${name}) contains '/', please specify a different name without '/'`);

  const repository = createRepository({
    name,
    url: repositoryUrl,
    username,
    password: password ?? "",
    certFile: options.certFile ?? "",
    keyFile: options.keyFile ?? "",
    caFile: options.caFile ?? "",
    insecure_skip_tls_verify: options.insecureSkipTlsVerify ?? false,
    pass_credentials_all: options.passCredentialsAll ?? false,
  });
  const isKnown = (current: RepositoryFile): boolean => {
    const existing = options.forceUpdate ? undefined : current.repositories.find((entry) => entry.name === name);
    if (existing && !isSameRepository(existing, repository)) throw new Error(`repository name (${name}) already exists, please specify a different name`);
    return existing !== undefined;
  };
  const skip = (): void => options.onMessage?.(`${quoteGoString(name)} already exists with the same configuration, skipping\n`);
  if (isKnown(file)) return skip();

  await assertRepositoryUrl(repositoryUrl, options);
  await withErrorPrefix(
    `looks like ${quoteGoString(repositoryUrl)} is not a valid chart repository or cannot be reached`,
    () => downloadRepositoryIndex(repository, options),
  );
  const isAdded = await withRepositoryLock(options.repositoryConfig, async () => {
    // Another process may have changed the file during the download.
    const current = await loadRepositoryFileForUpdate(options.repositoryConfig);
    if (isKnown(current)) return false;
    const isOther = (entry: HelmRepositoryEntry): boolean => entry.name !== name;
    const repositories = current.repositories.every(isOther)
      ? [...current.repositories, repository]
      : current.repositories.map((entry) => isOther(entry) ? entry : repository);
    await writeRepositoryFile({ ...current, repositories }, options.repositoryConfig);
    return true;
  });
  if (!isAdded) return skip();
  options.onMessage?.(`${quoteGoString(name)} has been added to your repositories\n`);
}

function assertCurrentRepository(url: string): void {
  for (const [deprecatedUrl, replacement] of Object.entries(deprecatedRepositories)) {
    if (url.includes(deprecatedUrl)) throw new Error(`repo ${quoteGoString(url)} is no longer available; try ${quoteGoString(replacement)} instead`);
  }
}

/** When it cannot read the file, "helm repo add" only gives the reason. */
async function loadRepositoryFileForUpdate(filePath?: string): Promise<RepositoryFile> {
  try {
    return await loadRepositoryFileIfExists(filePath);
  } catch (error) {
    const isReadError = error instanceof Error && error.cause instanceof Error && "code" in error.cause;
    throw isReadError ? new Error(errorMessage(error.cause), { cause: error }) : error;
  }
}

/** Returns the known repositories, or none when the file is missing or broken. */
export async function listChartRepositories(options: RepositoryOperationOptions = {}): Promise<readonly HelmRepositoryEntry[]> {
  try {
    return await readChartRepositories(options);
  } catch {
    return [];
  }
}

export async function readChartRepositories(options: RepositoryOperationOptions = {}): Promise<readonly HelmRepositoryEntry[]> {
  return (await loadRepositoryFileIfExists(options.repositoryConfig)).repositories;
}

export function formatRepositoryList(
  repositories: readonly HelmRepositoryEntry[],
  options: { readonly noHeaders?: boolean; readonly output?: "table" | "json" | "yaml" } = {},
): string {
  const rows = repositories.map(({ name, url }) => ({ name, url }));
  if (options.output === "json") return `${encodeGoJson(rows)}\n`;
  if (options.output === "yaml") return stringifyYaml(rows);
  return formatTable([...(options.noHeaders ? [] : [["NAME", "URL"]]), ...rows.map(({ name, url }) => [name, url])]);
}

export async function removeChartRepositories(names: readonly string[], options: RepositoryOperationOptions = {}): Promise<void> {
  if (names.length === 0) throw new Error("at least one repository name is required");
  for (const name of names) {
    await withRepositoryLock(options.repositoryConfig, async () => {
      const file = await loadRepositoryFileOrNone(options.repositoryConfig);
      if (name === names[0] && file.repositories.length === 0) throw new Error("no repositories configured");
      const repositories = file.repositories.filter((repository) => repository.name !== name);
      if (repositories.length === file.repositories.length) throw new Error(`no repo named ${quoteGoString(name)} found`);
      await writeRepositoryFile({ ...file, repositories }, options.repositoryConfig);
    });
    await removeRepositoryCache(name, options.repositoryCache);
    options.onMessage?.(`${quoteGoString(name)} has been removed from your repositories\n`);
  }
}

/** Helm says that there are no repositories when it cannot read the file. */
async function loadRepositoryFileOrNone(filePath?: string): Promise<RepositoryFile> {
  try {
    return await loadRepositoryFile(filePath);
  } catch (error) {
    throw new Error("no repositories configured", { cause: error });
  }
}

async function removeRepositoryCache(name: string, cacheDirectory = defaultRepositoryCachePath()): Promise<void> {
  await rm(path.join(cacheDirectory, `${name}-charts.txt`), { force: true });
  const indexPath = getIndexCachePath(name, cacheDirectory);
  try {
    await rm(indexPath);
  } catch (error) {
    if (!isMissingFile(error)) throw new Error(`can't remove index file ${indexPath}: ${errorMessage(error)}`, { cause: error });
  }
}

export async function updateChartRepositories(names: readonly string[] = [], options: RepositoryOperationOptions = {}): Promise<void> {
  const noRepositories = "no repositories found. You must add one before updating";
  let file: RepositoryFile;
  try {
    file = await loadRepositoryFile(options.repositoryConfig);
  } catch (error) {
    if (isMissingRepositoryFile(error)) throw new Error(noRepositories, { cause: error });
    throw new Error(`failed loading file: ${options.repositoryConfig ?? defaultRepositoryConfigPath()}: ${errorMessage(error)}`, { cause: error });
  }
  if (file.repositories.length === 0) throw new Error(noRepositories);
  for (const requested of names) {
    if (!file.repositories.some(({ name }) => name === requested)) throw new Error(`no repositories found matching '${requested}'.  Nothing will be updated`);
  }
  const repositories = names.length === 0 ? file.repositories : file.repositories.filter(({ name }) => names.includes(name));
  await assertRepositoryUrls(repositories, options);

  options.onMessage?.("Hang tight while we grab the latest from your chart repositories...\n");
  const failures = await refreshRepositories(repositories, options);
  if (failures.length > 0) throw new Error(`failed to update the following repositories: [${failures.join(" ")}]`);
  options.onMessage?.("Update Complete. ⎈Happy Helming!⎈\n");
}

async function assertRepositoryUrls(repositories: readonly HelmRepositoryEntry[], options: RepositoryOperationOptions): Promise<void> {
  for (const { url } of repositories) await assertRepositoryUrl(url, options);
}

/** Downloads the indexes of repositories at the same time, and returns the URLs of those that failed. */
export async function refreshRepositories(repositories: readonly HelmRepositoryEntry[], options: RepositoryOperationOptions): Promise<readonly string[]> {
  await assertRepositoryUrls(repositories, options);
  const downloads = repositories.map(async (repository) => {
    try {
      await downloadRepositoryIndex(repository, options);
      return undefined;
    } catch (error) {
      return errorMessage(error);
    }
  });
  const failures: string[] = [];
  for (const [index, { name, url }] of repositories.entries()) {
    // The dependencies of a chart can name repositories that only have a generated name.
    const isUnmanaged = name.startsWith("helm-manager-");
    const displayName = quoteGoString(isUnmanaged ? url : name);
    const failure = await downloads[index];
    if (failure === undefined) options.onMessage?.(`...Successfully got an update from the ${displayName} chart repository\n`);
    else {
      failures.push(url);
      options.onMessage?.(`...Unable to get an update from the ${displayName} chart repository${isUnmanaged ? "" : ` (${url})`}:\n\t${failure}\n`);
    }
  }
  return failures;
}

export interface IndexRepositoryOptions {
  readonly directory: string;
  readonly url?: string;
  readonly merge?: string;
  readonly json?: boolean;
  readonly onWarning?: (message: string) => void;
}

export async function indexChartRepository(options: IndexRepositoryOptions): Promise<string> {
  const { merge, onWarning } = options;
  const directory = path.resolve(options.directory);
  const format = options.json ? "json" : "yaml";
  const index = await indexDirectory(directory, options.url ?? "");
  if (merge) {
    let other: RepositoryIndex;
    if (await exists(merge)) other = await withErrorPrefix("merge failed", () => loadRepositoryIndex(merge, onWarning));
    else {
      other = createRepositoryIndex();
      // Helm does not mind when the missing index cannot be created.
      await writeFileAtomically(merge, formatRepositoryIndex(other, format)).catch(() => undefined);
    }
    mergeRepositoryIndex(index, other, onWarning);
  }
  sortRepositoryIndex(index);
  const destination = path.join(directory, "index.yaml");
  await writeFileAtomically(destination, formatRepositoryIndex(index, format));
  return destination;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    return !isMissingFile(error);
  }
}

/** Reads the text of a repository index. The name of its source is used in warnings and errors. */
export async function loadRepositoryIndexFile(
  source: string,
  sourceName: string,
  options: Pick<RepositoryOperationOptions, "onWarning"> = {},
): Promise<RepositoryIndex> {
  return withErrorPrefix(`error loading ${sourceName}`, () => parseRepositoryIndex(Buffer.from(source), sourceName, options.onWarning));
}

/** Downloads a file with the credentials and certificates of a repository. */
export async function downloadRepositoryContent(
  url: string,
  repository: Omit<HelmRepositoryEntry, "name">,
  timeoutMs?: number,
  maxBytes?: number,
  options: PluginDirectoryOptions = {},
): Promise<Buffer> {
  return fetchContent(url, {
    ...getterOptionsFor({ name: "", ...repository }),
    ...options,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  });
}
