import { mkdir } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomically } from "../atomic-write.js";
import { getContentCachePath, readCachedContent, sha256ContentDigest, writeCachedContent } from "../repositories/content-cache.js";
import { getHelmEnvironment } from "../cli/environment.js";
import { canFetchScheme, fetchContent, type GetterOptions } from "../repositories/getter.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { goBaseName } from "../compat/go-path.js";
import { formatGoUrl, isSameGoUrl, parseGoUrl, resolveRepositoryUrl, type GoUrl } from "../compat/encoding/go-url.js";
import { quoteGoString } from "../compat/go-quote.js";
import { helmCacheHome } from "../helm-paths.js";
import { isOciUrl, parseChartReference } from "../registry/oci-reference.js";
import { createRegistryClient, getOciArchiveName, type RegistryClient } from "../registry/oci-registry.js";
import { defaultRepositoryCachePath } from "../helm-paths.js";
import { loadRepositoryFileIfExists, type HelmRepositoryEntry } from "../repositories/repository-file.js";
import { findChartVersion, loadRepositoryIndex, parseRepositoryIndex, type RepositoryIndex } from "../repositories/repository-index.js";

const maxIndexBytes = 100 * 1024 * 1024;
const chartAcceptHeader = "application/gzip,application/octet-stream";

export interface ChartDownloadOptions extends GetterOptions {
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly contentCache?: string;
  /** Also saves what was downloaded in the content cache. */
  readonly savesToCache?: boolean;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
  /** Shares the logins of registries between downloads. Without it, each download logs in again. */
  readonly registryClient?: RegistryClient;
  readonly onMessage?: (message: string) => void;
  readonly onWarning?: (message: string) => void;
}

export interface DownloadedChart {
  readonly archive: Buffer;
  readonly fileName: string;
  readonly url: string;
  /** Where the archive is in the content cache, if it was saved there. */
  readonly cachePath: string;
  /** Downloads the provenance file, or returns undefined after a warning when it is missing and not required. */
  readonly fetchProvenance: (isRequired: boolean) => Promise<Buffer | undefined>;
}

interface ResolvedChart {
  readonly url: GoUrl;
  readonly digest: string;
  readonly getter: GetterOptions;
}

/** Downloads the index of a repository and stores it for the commands that only read the cache. */
export async function downloadRepositoryIndex(
  repository: HelmRepositoryEntry,
  options: Pick<ChartDownloadOptions, "repositoryCache" | "timeoutMs" | "pluginsDirectory" | "onWarning">,
): Promise<RepositoryIndex> {
  const index = await fetchRepositoryIndex(repository, options);
  const cacheDirectory = options.repositoryCache ?? defaultRepositoryCachePath();
  await mkdir(cacheDirectory, { recursive: true });
  const chartNames = Object.keys(index.content.entries).map((name) => `${name}\n`).join("");
  await Promise.all([
    writeFileAtomically(path.join(cacheDirectory, `${repository.name}-charts.txt`), chartNames),
    writeFileAtomically(getIndexCachePath(repository.name, cacheDirectory), index.source),
  ]);
  return index.content;
}

export function getIndexCachePath(repositoryName: string, cacheDirectory = defaultRepositoryCachePath()): string {
  return path.join(cacheDirectory, `${repositoryName}-index.yaml`);
}

async function fetchRepositoryIndex(
  repository: HelmRepositoryEntry,
  options: Pick<ChartDownloadOptions, "timeoutMs" | "pluginsDirectory" | "onWarning">,
): Promise<{ readonly source: Buffer; readonly content: RepositoryIndex }> {
  await assertRepositoryUrl(repository.url, options);
  const source = await fetchContent(resolveRepositoryUrl(repository.url, "index.yaml"), {
    ...getterOptionsFor(repository),
    maxBytes: maxIndexBytes,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.pluginsDirectory === undefined ? {} : { pluginsDirectory: options.pluginsDirectory }),
  });
  return { source, content: parseRepositoryIndex(source, repository.url, options.onWarning) };
}

export async function assertRepositoryUrl(url: string, options: Pick<GetterOptions, "pluginsDirectory">): Promise<void> {
  let scheme: string;
  try {
    ({ scheme } = parseGoUrl(url));
  } catch (error) {
    throw new Error(`invalid chart URL format: ${url}`, { cause: error });
  }
  if (!await canFetchScheme(scheme, options)) throw new Error(`could not find protocol handler for: ${scheme}`);
}

export function getterOptionsFor(repository: HelmRepositoryEntry): GetterOptions {
  return {
    url: repository.url,
    username: repository.username,
    password: repository.password,
    passCredentialsAll: repository.pass_credentials_all,
    certFile: repository.certFile,
    keyFile: repository.keyFile,
    caFile: repository.caFile,
    insecureSkipTlsVerify: repository.insecure_skip_tls_verify,
  };
}

/** Finds the URL of a chart in a repository that need not be in the repositories file. */
export async function findChartUrl(
  repository: HelmRepositoryEntry,
  name: string,
  version: string,
  options: Pick<ChartDownloadOptions, "timeoutMs" | "pluginsDirectory" | "onWarning"> = {},
): Promise<string> {
  await assertRepositoryUrl(repository.url, options);
  const { content } = await withErrorPrefix(
    `looks like ${quoteGoString(repository.url)} is not a valid chart repository or cannot be reached`,
    () => fetchRepositoryIndex(repository, options),
  );
  const description = `chart ${quoteGoString(name)}${version === "" ? "" : ` version ${quoteGoString(version)}`}`;
  let urls: readonly string[] | undefined;
  try {
    ({ urls } = findChartVersion(content, name, version, options.onWarning));
  } catch (error) {
    throw new Error(`${description} not found in ${repository.url} repository`, { cause: error });
  }
  const url = urls?.[0];
  if (url === undefined) throw new Error(`${description} has no downloadable URLs`);
  return withErrorPrefix("failed to make chart URL absolute", () => resolveRepositoryUrl(repository.url, url));
}

/** Downloads a chart from a URL, a registry, or a repository ("name/chart") of the repositories file. */
export async function downloadChart(reference: string, version: string, options: ChartDownloadOptions = {}): Promise<DownloadedChart> {
  if (isOciUrl(reference)) return downloadChartFromRegistry(reference, version, options, parseChartReference(reference).registry);
  return downloadResolvedChart(reference, await resolveChart(reference, version, options), version, options);
}

/** Downloads a chart from a URL that the index of a repository gave. */
export async function downloadChartFromRepository(
  url: string,
  digest: string,
  repository: HelmRepositoryEntry,
  options: ChartDownloadOptions = {},
): Promise<DownloadedChart> {
  const getter = { ...options, ...getterOptionsFor(repository), acceptHeader: chartAcceptHeader };
  return downloadResolvedChart(url, { url: parseGoUrl(url), digest, getter }, "", options);
}

async function downloadResolvedChart(
  reference: string,
  { url, digest, getter }: ResolvedChart,
  version: string,
  options: ChartDownloadOptions,
): Promise<DownloadedChart> {
  if (url.scheme === "oci") return downloadChartFromRegistry(formatGoUrl(url), version, options, options.url === undefined ? "" : parseGoUrl(options.url).host);
  if (!await canFetchScheme(url.scheme, options)) throw new Error(`scheme ${quoteGoString(url.scheme)} not supported`);

  const chartUrl = formatGoUrl(url);
  const cache = createCache(options);
  const expectedDigest = parseDigest(digest);
  let archive = expectedDigest === undefined ? undefined : await cache.read(expectedDigest, "chart");
  let contentDigest = expectedDigest ?? "";
  if (archive === undefined) {
    archive = await fetchContent(chartUrl, getter);
    contentDigest = sha256ContentDigest(archive);
    if (expectedDigest !== undefined && contentDigest !== expectedDigest) {
      throw new Error(`chart ${quoteGoString(reference)} downloaded content digest mismatched: expected sha256:${expectedDigest}, got sha256:${contentDigest}`);
    }
    await cache.write(contentDigest, archive, "chart");
  }
  return {
    archive,
    fileName: path.basename(goBaseName(url.path)),
    url: chartUrl,
    cachePath: cache.getChartPath(contentDigest),
    fetchProvenance: createProvenanceFetcher(reference, chartUrl, options.savesToCache ? contentDigest : expectedDigest, options, () => fetchContent(`${chartUrl}.prov`, getter)),
  };
}

async function downloadChartFromRegistry(
  reference: string,
  version: string,
  options: ChartDownloadOptions,
  credentialRegistry: string,
): Promise<DownloadedChart> {
  const client = options.registryClient ?? await createRegistryClient({ ...options, ...(options.passCredentialsAll ? {} : { credentialRegistry }) });
  const url = await client.resolve(reference, version);
  const archive = await client.downloadChart(url);
  const digest = sha256ContentDigest(archive);
  const cache = createCache(options);
  await cache.write(digest, archive, "chart");
  return {
    archive,
    fileName: getOciArchiveName(url),
    url,
    cachePath: cache.getChartPath(digest),
    fetchProvenance: createProvenanceFetcher(reference, url, options.savesToCache ? digest : undefined, options, () => client.downloadProvenance(url)),
  };
}

/** Without the digest of the chart, the provenance always comes from the server. */
function createProvenanceFetcher(
  reference: string,
  chartUrl: string,
  digest: string | undefined,
  options: ChartDownloadOptions,
  fetchProvenance: () => Promise<Buffer>,
): DownloadedChart["fetchProvenance"] {
  return async (isRequired) => {
    const cache = createCache(options);
    const cached = digest === undefined ? undefined : await cache.read(digest, "provenance");
    if (cached !== undefined) return cached;
    let provenance: Buffer;
    try {
      provenance = await fetchProvenance();
    } catch (error) {
      if (isRequired) throw new Error(`failed to fetch provenance ${quoteGoString(`${chartUrl}.prov`)}`, { cause: error });
      options.onMessage?.(`WARNING: Verification not found for ${reference}: ${errorMessage(error)}\n`);
      return undefined;
    }
    if (digest !== undefined) await cache.write(digest, provenance, "provenance");
    return provenance;
  };
}

interface ContentCache {
  readonly getChartPath: (digest: string) => string;
  readonly read: (digest: string, kind: "chart" | "provenance") => Promise<Buffer | undefined>;
  readonly write: (digest: string, content: Buffer, kind: "chart" | "provenance") => Promise<void>;
}

function createCache({ contentCache, savesToCache = false }: ChartDownloadOptions): ContentCache {
  const root = contentCache ?? getHelmEnvironment().HELM_CONTENT_CACHE ?? path.join(helmCacheHome(), "content");
  return {
    getChartPath: (digest) => getContentCachePath(root, digest, "chart"),
    async read(digest, kind) {
      try {
        return await readCachedContent(root, digest, kind);
      } catch (error) {
        // Helm can still download the file when it does not have to save it.
        if (savesToCache) throw error;
        return undefined;
      }
    },
    async write(digest, content, kind) {
      if (savesToCache) await writeCachedContent(root, digest, content, kind);
    },
  };
}

function parseDigest(digest: string): string | undefined {
  if (digest === "") return undefined;
  const text = digest.slice(digest.indexOf(":") + 1);
  const invalidByte = /[^\da-f]/iu.exec(text)?.[0];
  if (invalidByte !== undefined) {
    const codePoint = invalidByte.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
    throw new Error(`unable to decode digest: encoding/hex: invalid byte: U+${codePoint} '${invalidByte}'`);
  }
  if (text.length % 2 !== 0) throw new Error("unable to decode digest: encoding/hex: odd length hex string");
  if (text.length !== 64) throw new Error(`invalid digest length: ${text.length / 2}`);
  return text.toLowerCase();
}

async function resolveChart(reference: string, version: string, options: ChartDownloadOptions): Promise<ResolvedChart> {
  let url: GoUrl;
  try {
    url = parseGoUrl(reference);
  } catch (error) {
    throw new Error(`invalid chart URL format: ${reference}`, { cause: error });
  }
  const { repositories } = await loadRepositoryFileIfExists(options.repositoryConfig);
  const getter = { ...options, acceptHeader: chartAcceptHeader };
  if (url.scheme !== "" && url.host !== "" && url.path !== "") {
    const owner = await findOwnerOfUrl(reference, repositories, options);
    return { url, digest: "", getter: owner === undefined ? { ...getter, url: options.url ?? reference } : withRepositoryAccess(getter, owner) };
  }

  const slash = url.path.indexOf("/");
  if (slash < 0) throw new Error(`non-absolute URLs should be in form of repo_name/path_to_chart, got: ${formatGoUrl(url)}`);
  const repositoryName = url.path.slice(0, slash);
  const chartName = url.path.slice(slash + 1);
  const repository = repositories.find(({ name }) => name === repositoryName);
  if (repository === undefined) throw new Error(`repo ${repositoryName} not found`);
  if (repository.url === "") throw new Error(`no URL found for repository ${repositoryName}`);
  await assertRepositoryUrl(repository.url, options);

  const index = await loadCachedIndex(repository, options);
  const { urls, digest = "" } = await withErrorPrefix(
    `chart ${quoteGoString(chartName)} matching ${version} not found in ${repositoryName} index. (try 'helm repo update')`,
    () => findChartVersion(index, chartName, version, options.onWarning),
  );
  const chartUrl = urls?.[0];
  if (chartUrl === undefined) throw new Error(`chart ${quoteGoString(reference)} has no downloadable URLs`);
  let resolvedUrl: string;
  try {
    resolvedUrl = resolveRepositoryUrl(repository.url, chartUrl);
  } catch (error) {
    throw new Error(`invalid chart URL format: ${reference}`, { cause: error });
  }
  return { url: parseGoUrl(resolvedUrl), digest, getter: withRepositoryAccess(getter, repository) };
}

async function loadCachedIndex(repository: HelmRepositoryEntry, options: ChartDownloadOptions): Promise<RepositoryIndex> {
  return withErrorPrefix(
    "no cached repo found. (try 'helm repo update')",
    () => loadRepositoryIndex(getIndexCachePath(repository.name, options.repositoryCache), options.onWarning),
  );
}

/** Finds the repository that lists a URL, because its credentials and certificates may be needed. */
async function findOwnerOfUrl(
  url: string,
  repositories: readonly HelmRepositoryEntry[],
  options: ChartDownloadOptions,
): Promise<HelmRepositoryEntry | undefined> {
  for (const repository of repositories) {
    await assertRepositoryUrl(repository.url, options);
    const { entries } = await loadCachedIndex(repository, options);
    for (const versions of Object.values(entries)) {
      if (versions.some(({ urls }) => urls?.some((candidate) => candidate === url || isSameGoUrl(url, candidate)))) return repository;
    }
  }
  return undefined;
}

function withRepositoryAccess(options: GetterOptions, repository: HelmRepositoryEntry): GetterOptions {
  const { url, certFile, keyFile, caFile, username, password } = repository;
  return {
    ...options,
    url,
    ...(certFile || keyFile || caFile ? { certFile, keyFile, caFile } : {}),
    ...(username && password ? { username, password, passCredentialsAll: repository.pass_credentials_all } : {}),
  };
}
