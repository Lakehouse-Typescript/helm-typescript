import { isRecord } from "./record.js";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Scalar, stringify as stringifyYaml } from "yaml";
import semver from "semver";
import { loadChart, validateChartMetadata, type ChartMetadata } from "./chart.js";
import { parseHelmVersion } from "./helm-version.js";
import { parseYamlDocument } from "./yaml.js";
import { parseRepositoryYaml } from "./repository-yaml.js";
import { helmCacheHome, helmConfigHome } from "./helm-paths.js";
import { invokePluginGetter } from "./plugin-getter.js";
import type { PluginDirectoryOptions } from "./plugins.js";
import { requestBounded } from "./http-request.js";
import { compareUtf8 } from "./string-order.js";

const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024 * 1024;
const MAX_REPOSITORY_INDEX_BYTES = 100 * 1024 * 1024;
const MAX_REPOSITORY_INDEX_ENTRIES = 100_000;
const MAX_REPOSITORY_REDIRECTS = 10;
const repositoryIndexFields = new Set(["apiVersion", "generated", "entries", "publicKeys", "annotations", "serverInfo"]);
const chartMetadataFields = new Set([
  "name", "home", "sources", "version", "description", "keywords", "maintainers", "icon", "apiVersion",
  "condition", "tags", "appVersion", "deprecated", "annotations", "kubeVersion", "dependencies", "type",
]);
const chartVersionFields = new Set([
  ...chartMetadataFields, "urls", "created", "removed", "digest", "checksum", "engine", "tillerVersion", "url",
]);

export interface HelmRepositoryEntry {
  readonly name: string;
  readonly url: string;
  readonly username: string;
  readonly password: string;
  readonly certFile: string;
  readonly keyFile: string;
  readonly caFile: string;
  readonly insecure_skip_tls_verify: boolean;
  readonly pass_credentials_all: boolean;
}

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
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly forceUpdate?: boolean;
  readonly allowDeprecatedRepos?: boolean;
}

interface RepositoryFile {
  readonly apiVersion: string;
  readonly generated: string;
  readonly repositories: readonly HelmRepositoryEntry[];
}

interface LoadedRepositoryIndex {
  readonly apiVersion: string;
  readonly generated?: string;
  readonly entries: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  readonly [field: string]: unknown;
}

interface HttpResult {
  readonly statusCode: number;
  readonly statusMessage: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
}

export function defaultRepositoryConfigPath(): string {
  if (process.env.HELM_REPOSITORY_CONFIG) return process.env.HELM_REPOSITORY_CONFIG;
  return path.join(helmConfigHome(), "repositories.yaml");
}

export function defaultRepositoryCachePath(): string {
  if (process.env.HELM_REPOSITORY_CACHE) return process.env.HELM_REPOSITORY_CACHE;
  return path.join(helmCacheHome(), "repository");
}

export async function addChartRepository(
  name: string,
  repositoryUrl: string,
  options: AddRepositoryOptions = {},
): Promise<void> {
  if (name.includes("/")) throw new Error(`repository name (${name}) contains '/', please specify a different name without '/'`);
  if (!options.allowDeprecatedRepos) {
    const deprecated = new Map([
      ["//kubernetes-charts.storage.googleapis.com", "https://charts.helm.sh/stable"],
      ["//kubernetes-charts-incubator.storage.googleapis.com", "https://charts.helm.sh/incubator"],
    ]);
    for (const [oldUrl, replacement] of deprecated) {
      if (repositoryUrl.includes(oldUrl)) throw new Error(`repo ${JSON.stringify(repositoryUrl)} is no longer available; try ${JSON.stringify(replacement)} instead`);
    }
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(repositoryUrl);
  } catch {
    throw new Error(`invalid chart URL format: ${repositoryUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`could not find protocol handler for: ${parsedUrl.protocol.replace(/:$/u, "")}`);
  }
  const normalizedUrl = parsedUrl.toString().replace(/\/+$/u, "");
  const repository: HelmRepositoryEntry = {
    name,
    url: repositoryUrl,
    username: options.username ?? "",
    password: options.password ?? "",
    certFile: options.certFile ?? "",
    keyFile: options.keyFile ?? "",
    caFile: options.caFile ?? "",
    insecure_skip_tls_verify: options.insecureSkipTlsVerify ?? false,
    pass_credentials_all: options.passCredentialsAll ?? false,
  };

  const config = await loadRepositoryFile(options.repositoryConfig);
  const existing = config.repositories.find((entry) => entry.name === name);
  if (!options.forceUpdate && existing) {
    if (sameRepository(existing, repository)) {
      options.onMessage?.(`${JSON.stringify(name)} already exists with the same configuration, skipping\n`);
      return;
    }
    throw new Error(`repository name (${name}) already exists, please specify a different name`);
  }

  const indexUrl = resolveReferenceUrl(normalizedUrl, "index.yaml");
  const indexBytes = await downloadRepositoryContent(indexUrl, repository, options.timeoutMs, MAX_REPOSITORY_INDEX_BYTES, options);
  const index = parseRepositoryIndex(indexBytes, normalizedUrl, options);
  await saveRepositoryIndexCache(index, indexBytes, name, options);

  await withRepositoryLock(options.repositoryConfig, async () => {
    const latest = await loadRepositoryFile(options.repositoryConfig);
    const current = latest.repositories.find((entry) => entry.name === name);
    if (current && !options.forceUpdate) {
      if (sameRepository(current, repository)) return;
      throw new Error(`repository name (${name}) already exists, please specify a different name`);
    }
    const repositories = latest.repositories.filter((entry) => entry.name !== name);
    repositories.push(repository);
    await writeRepositoryFile(options.repositoryConfig, { ...latest, repositories });
  });
  options.onMessage?.(`${JSON.stringify(name)} has been added to your repositories\n`);
}

export async function listChartRepositories(options: RepositoryOperationOptions = {}): Promise<readonly HelmRepositoryEntry[]> {
  try {
    return await readChartRepositories(options);
  } catch {
    return [];
  }
}

export async function readChartRepositories(options: RepositoryOperationOptions = {}): Promise<readonly HelmRepositoryEntry[]> {
  return (await loadRepositoryFile(options.repositoryConfig)).repositories;
}

export function formatRepositoryList(
  repositories: readonly HelmRepositoryEntry[],
  options: { readonly noHeaders?: boolean; readonly output?: "table" | "json" | "yaml" } = {},
): string {
  const format = options.output ?? "table";
  const rows = repositories.map(({ name, url }) => ({ name, url }));
  if (format === "json") return `${JSON.stringify(rows)}\n`;
  if (format === "yaml") return stringifyYaml(rows, { indentSeq: false });
  if (rows.length === 0) return "";

  const nameWidth = Math.max(options.noHeaders ? 0 : 4, ...rows.map((entry) => entry.name.length));
  const urlWidth = Math.max(options.noHeaders ? 0 : 3, ...rows.map((entry) => entry.url.length));
  const renderRow = (name: string, url: string): string => `${name.padEnd(nameWidth)}\t${url.padEnd(urlWidth)}`;
  return `${options.noHeaders ? "" : `${renderRow("NAME", "URL")}\n`}${rows.map((entry) => renderRow(entry.name, entry.url)).join("\n")}\n`;
}

export async function removeChartRepositories(
  names: readonly string[],
  options: RepositoryOperationOptions = {},
): Promise<void> {
  if (names.length === 0) throw new Error("at least one repository name is required");
  for (const name of names) {
    await withRepositoryLock(options.repositoryConfig, async () => {
      const config = await loadRepositoryFile(options.repositoryConfig);
      if (config.repositories.length === 0) throw new Error("no repositories configured");
      if (!config.repositories.some((repository) => repository.name === name)) throw new Error(`no repo named ${JSON.stringify(name)} found`);
      await writeRepositoryFile(options.repositoryConfig, { ...config, repositories: config.repositories.filter((repository) => repository.name !== name) });
    });
    await removeRepositoryCache(name, options.repositoryCache);
    options.onMessage?.(`${JSON.stringify(name)} has been removed from your repositories\n`);
  }
}

async function withRepositoryLock<T>(configPath: string | undefined, action: () => Promise<T>): Promise<T> {
  const destination = configPath ?? defaultRepositoryConfigPath();
  const lockPath = `${destination}.lock`;
  await mkdir(path.dirname(destination), { recursive: true });
  const deadline = Date.now() + 15_000;
  let lock: Awaited<ReturnType<typeof open>>;
  while (true) {
    try {
      lock = await open(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for repository configuration lock ${lockPath}`, { cause: error });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await action();
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

export async function updateChartRepositories(
  names: readonly string[] = [],
  options: RepositoryOperationOptions = {},
): Promise<void> {
  const config = await loadRepositoryFile(options.repositoryConfig);
  if (config.repositories.length === 0) throw new Error("no repositories found. You must add one before updating");
  if (names.length > 0) {
    for (const requestedName of names) {
      if (!config.repositories.some((repository) => repository.name === requestedName)) {
        throw new Error(`no repositories found matching '${requestedName}'.  Nothing will be updated`);
      }
    }
  }
  const requested = names.length === 0
    ? config.repositories
    : config.repositories.filter((repository) => names.includes(repository.name));
  options.onMessage?.("Hang tight while we grab the latest from your chart repositories...\n");
  const failures: string[] = [];
  for (const repository of requested) {
    try {
      const indexUrl = resolveReferenceUrl(repository.url, "index.yaml");
      const bytes = await downloadRepositoryContent(indexUrl, repository, options.timeoutMs, MAX_REPOSITORY_INDEX_BYTES, options);
      const index = parseRepositoryIndex(bytes, repository.url, options);
      await saveRepositoryIndexCache(index, bytes, repository.name, options);
      options.onMessage?.(`...Successfully got an update from the ${JSON.stringify(repository.name)} chart repository\n`);
    } catch (error) {
      const message = errorMessage(error);
      options.onMessage?.(`...Unable to get an update from the ${JSON.stringify(repository.name)} chart repository (${repository.url}):\n\t${message}\n`);
      failures.push(repository.url);
    }
  }
  if (failures.length > 0) throw new Error(`failed to update the following repositories: ${failures.join(",")}`);
  options.onMessage?.("Update Complete. ⎈Happy Helming!⎈\n");
}

export interface IndexRepositoryOptions {
  readonly directory: string;
  readonly url?: string;
  readonly merge?: string;
  readonly json?: boolean;
  readonly onWarning?: (message: string) => void;
}

export async function indexChartRepository(options: IndexRepositoryOptions): Promise<string> {
  const directory = path.resolve(options.directory);
  const files = await findChartArchives(directory);
  const entries: Record<string, Record<string, unknown>[]> = {};
  for (const archivePath of files) {
    const relativePath = path.relative(directory, archivePath).split(path.sep).join("/");
    let chart;
    try {
      chart = await loadChart(await realpath(archivePath));
    } catch {
      continue;
    }
    const url = options.url ? resolveRepositoryChartUrl(options.url, relativePath) : relativePath;
    const metadata = metadataForIndex(chart.metadata as unknown as Record<string, unknown>);
    const entry: Record<string, unknown> = {
      ...metadata,
      urls: [url],
      created: quotedLocalTimestamp(new Date()),
      digest: createHash("sha256").update(await readFile(archivePath)).digest("hex"),
    };
    let chartEntries = entries[chart.metadata.name];
    if (!Object.hasOwn(entries, chart.metadata.name)) {
      chartEntries = [];
      setRepositoryEntries(entries, chart.metadata.name, chartEntries);
    }
    chartEntries?.push(entry);
  }

  if (options.merge) {
    let existing: LoadedRepositoryIndex | undefined;
    try {
      existing = parseRepositoryIndex(await readFile(options.merge), options.merge, options);
    } catch (error) {
      if (!isMissingFile(error)) throw new Error(`merge failed: ${errorMessage(error)}`, { cause: error });
      const emptyIndex = { apiVersion: "v1", generated: quotedLocalTimestamp(new Date()), entries: {} };
      await writeFileAtomically(options.merge, serializeRepositoryIndex(emptyIndex, options.json), 0o644);
    }
    if (existing) {
      for (const [name, charts] of Object.entries(existing.entries)) {
        let target = entries[name];
        if (!Object.hasOwn(entries, name)) {
          target = [];
          setRepositoryEntries(entries, name, target);
        }
        if (!target) continue;
        for (const chart of charts) {
          if (!target.some((candidate) => candidate.version === chart.version)) target.push(chart);
        }
      }
    }
  }

  for (const charts of Object.values(entries)) {
    charts.sort(compareRepositoryVersionsDescending);
  }

  const index = { apiVersion: "v1", generated: quotedLocalTimestamp(new Date()), entries };
  const destination = path.join(directory, "index.yaml");
  const serialized = serializeRepositoryIndex(index, options.json);
  await writeFileAtomically(destination, serialized, 0o644, false);
  return destination;
}

export async function loadRepositoryIndexFile(
  source: string,
  sourceName: string,
  options: Pick<RepositoryOperationOptions, "onWarning"> = {},
): Promise<LoadedRepositoryIndex> {
  return parseRepositoryIndex(Buffer.from(source), sourceName, options);
}

export async function downloadRepositoryContent(
  url: string,
  repository: Pick<HelmRepositoryEntry, "url" | "username" | "password" | "certFile" | "keyFile" | "caFile" | "insecure_skip_tls_verify" | "pass_credentials_all">,
  timeoutMs = 120_000,
  maxBytes = MAX_HTTP_RESPONSE_BYTES,
  options: PluginDirectoryOptions = {},
): Promise<Buffer> {
  const original = new URL(url);
  if (original.protocol !== "http:" && original.protocol !== "https:") {
    const pluginContent = await invokePluginGetter(url, {
      ...(options.pluginsDirectory === undefined ? {} : { pluginsDirectory: options.pluginsDirectory }),
      url,
      certFile: repository.certFile,
      keyFile: repository.keyFile,
      caFile: repository.caFile,
      insecureSkipVerifyTLS: repository.insecure_skip_tls_verify,
      username: repository.username,
      password: repository.password,
      passCredentialsAll: repository.pass_credentials_all,
      timeoutMs,
    });
    if (pluginContent === undefined) {
      throw new Error("unsupported chart repository scheme " + JSON.stringify(original.protocol));
    }
    if (pluginContent.length > maxBytes) {
      throw new Error("response body exceeds the maximum size of " + maxBytes + " bytes");
    }
    return pluginContent;
  }
  let credentialOrigin: string;
  try {
    credentialOrigin = repository.pass_credentials_all ? original.origin : new URL(repository.url).origin;
  } catch {
    credentialOrigin = original.origin;
  }
  const signal = timeoutMs > 0 ? AbortSignal.timeout(Math.min(timeoutMs, 2_147_483_647)) : undefined;
  try {
    return await requestRepositoryUrl(url, repository, maxBytes, 0, credentialOrigin, signal);
  } catch (error) {
    if (signal?.aborted) throw new Error(`request timed out after ${timeoutMs}ms`, { cause: error });
    throw error;
  }
}

async function requestRepositoryUrl(
  url: string,
  repository: Pick<HelmRepositoryEntry, "username" | "password" | "certFile" | "keyFile" | "caFile" | "insecure_skip_tls_verify" | "pass_credentials_all">,
  maxBytes: number,
  redirectCount: number,
  originalOrigin: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (redirectCount > MAX_REPOSITORY_REDIRECTS) throw new Error(`stopped after ${MAX_REPOSITORY_REDIRECTS} redirects`);
  const parsedUrl = new URL(url);
  const isHttps = parsedUrl.protocol === "https:";
  if (!isHttps && parsedUrl.protocol !== "http:") throw new Error(`unsupported chart repository scheme ${JSON.stringify(parsedUrl.protocol)}`);
  const headers: Record<string, string> = {};
  const canSendCredentials = parsedUrl.origin === originalOrigin;
  if (canSendCredentials && (repository.username !== "" || repository.password !== "")) {
    headers.Authorization = `Basic ${Buffer.from(`${repository.username}:${repository.password}`).toString("base64")}`;
  }

  const tlsOptions = isHttps ? {
    ...(repository.caFile === "" ? {} : { ca: await readFile(repository.caFile) }),
    ...(!canSendCredentials || repository.certFile === "" ? {} : { cert: await readFile(repository.certFile) }),
    ...(!canSendCredentials || repository.keyFile === "" ? {} : { key: await readFile(repository.keyFile) }),
    rejectUnauthorized: !repository.insecure_skip_tls_verify,
  } : {};
  const response: HttpResult = await requestBounded(parsedUrl.toString(), {
    headers,
    ...(isHttps ? { tls: tlsOptions } : {}),
    ...(signal === undefined ? {} : { signal }),
    maxBytes,
    temporaryDirectoryPrefix: "helm-repository-download-",
  });

  const location = response.headers.location;
  if ([301, 302, 303, 307, 308].includes(response.statusCode) && typeof location === "string") {
    return requestRepositoryUrl(new URL(location, parsedUrl).toString(), repository, maxBytes, redirectCount + 1, originalOrigin, signal);
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`failed to download ${url}: ${response.statusCode} ${response.statusMessage || STATUS_CODES[response.statusCode] || "Unknown"}`);
  }
  return response.body;
}

async function loadRepositoryFile(configPath?: string): Promise<RepositoryFile> {
  const sourcePath = configPath ?? defaultRepositoryConfigPath();
  let source: string;
  try {
    source = await readFile(sourcePath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return emptyRepositoryFile();
    throw error;
  }
  const parsed = parseYamlDocument(source, sourcePath);
  if (parsed === null || parsed === undefined) return emptyRepositoryFile();
  if (!isRecord(parsed)) throw new Error(`failed to load ${sourcePath}: expected a mapping`);
  const repositories = parsed.repositories;
  if (repositories === undefined || repositories === null) return emptyRepositoryFile();
  if (!Array.isArray(repositories)) throw new Error(`failed to load ${sourcePath}: repositories must be a list`);
  return {
    apiVersion: typeof parsed.apiVersion === "string" ? parsed.apiVersion : "",
    generated: typeof parsed.generated === "string" ? parsed.generated : "0001-01-01T00:00:00Z",
    repositories: repositories.flatMap((value): HelmRepositoryEntry[] => {
      if (!isRecord(value) || typeof value.name !== "string" || typeof value.url !== "string") return [];
      return [{
        name: value.name,
        url: value.url,
        username: typeof value.username === "string" || typeof value.username === "number" ? String(value.username) : "",
        password: typeof value.password === "string" || typeof value.password === "number" ? String(value.password) : "",
        certFile: typeof value.certFile === "string" ? value.certFile : "",
        keyFile: typeof value.keyFile === "string" ? value.keyFile : "",
        caFile: typeof value.caFile === "string" ? value.caFile : "",
        insecure_skip_tls_verify: value.insecure_skip_tls_verify === true,
        pass_credentials_all: value.pass_credentials_all === true,
      }];
    }),
  };
}

function emptyRepositoryFile(): RepositoryFile {
  return { apiVersion: "", generated: "0001-01-01T00:00:00Z", repositories: [] };
}

async function writeRepositoryFile(configPath: string | undefined, config: RepositoryFile): Promise<void> {
  const destination = configPath ?? defaultRepositoryConfigPath();
  const yaml = stringifyYaml({
    apiVersion: config.apiVersion,
    generated: quotedTimestamp(new Date(config.generated)),
    repositories: config.repositories.map((repository) => ({
      name: repository.name,
      url: repository.url,
      username: repository.username,
      password: repository.password,
      certFile: repository.certFile,
      keyFile: repository.keyFile,
      caFile: repository.caFile,
      insecure_skip_tls_verify: repository.insecure_skip_tls_verify,
      pass_credentials_all: repository.pass_credentials_all,
    })),
  }, { sortMapEntries: true, indentSeq: false });
  await writeFileAtomically(destination, yaml, 0o600);
}

async function writeFileAtomically(destination: string, contents: string, mode: number, createDirectory = true): Promise<void> {
  const directory = path.dirname(destination);
  if (createDirectory) await mkdir(directory, { recursive: true, mode: 0o755 });
  const temporaryPath = createDirectory
    ? path.join(directory, `.${path.basename(destination)}.${process.pid}.${Date.now()}.tmp`)
    : `${destination}${process.pid}${Date.now()}`;
  try {
    await writeFile(temporaryPath, contents, { mode, flag: "wx" });
    await rename(temporaryPath, destination);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    if (!createDirectory && typeof error === "object" && error !== null && "code" in error) {
      if (error.code === "ENOENT") throw new Error(`open ${temporaryPath}: no such file or directory`, { cause: error });
      if (error.code === "ENOTDIR") throw new Error(`open ${temporaryPath}: not a directory`, { cause: error });
    }
    throw error;
  }
}

async function saveRepositoryIndexCache(
  index: LoadedRepositoryIndex,
  source: Buffer,
  name: string,
  options: RepositoryOperationOptions,
): Promise<void> {
  const cacheDirectory = path.resolve(options.repositoryCache ?? defaultRepositoryCachePath());
  await mkdir(cacheDirectory, { recursive: true, mode: 0o755 });
  await writeFileAtomically(path.join(cacheDirectory, `${name}-index.yaml`), source.toString("utf8"), 0o644);
  const chartNames = Object.keys(index.entries).sort((left, right) => left.localeCompare(right, "en"));
  await writeFileAtomically(path.join(cacheDirectory, `${name}-charts.txt`), chartNames.map((chartName) => `${chartName}\n`).join(""), 0o644);
}

async function removeRepositoryCache(name: string, cachePath?: string): Promise<void> {
  const cacheDirectory = path.resolve(cachePath ?? defaultRepositoryCachePath());
  for (const suffix of ["charts.txt", "index.yaml"]) {
    const filename = path.join(cacheDirectory, `${name}-${suffix}`);
    try {
      await rm(filename);
    } catch (error) {
      if (!isMissingFile(error)) throw new Error(`can't remove index file ${filename}: ${errorMessage(error)}`, { cause: error });
    }
  }
}

function parseRepositoryIndex(
  source: Buffer | string,
  sourceName: string,
  options: Pick<RepositoryOperationOptions, "onWarning"> = {},
): LoadedRepositoryIndex {
  const content = Buffer.isBuffer(source) ? source.toString("utf8") : source;
  let parsed: unknown;
  let strictYaml: boolean;
  try {
    parsed = JSON.parse(content) as unknown;
    strictYaml = false;
  } catch {
    parsed = parseRepositoryYaml(content, sourceName);
    strictYaml = true;
  }
  if (!isRecord(parsed)) throw new Error(`error loading ${sourceName}: expected a mapping`);
  if (strictYaml) assertKnownFields(parsed, repositoryIndexFields, sourceName);
  assertOptionalStringField(parsed, "apiVersion", sourceName);
  assertOptionalTimeField(parsed, "generated", sourceName);
  assertStringArrayField(parsed, "publicKeys", sourceName);
  assertStringMapField(parsed, "annotations", sourceName);
  if (parsed.serverInfo !== undefined && parsed.serverInfo !== null && !isRecord(parsed.serverInfo)) {
    throw invalidIndexFieldType(sourceName, "serverInfo", "a mapping");
  }
  if (typeof parsed.apiVersion !== "string" || parsed.apiVersion === "") throw new Error(`no API version specified`);
  if (parsed.entries !== undefined && parsed.entries !== null && !isRecord(parsed.entries)) {
    throw new Error(`error loading ${sourceName}: entries must be a mapping`);
  }
  const rawEntries = isRecord(parsed.entries) ? parsed.entries : {};
  let entryCount = 0;
  for (const [name, value] of Object.entries(rawEntries)) {
    if (value !== null && !Array.isArray(value)) {
      throw new Error(`error loading ${sourceName}: chart entries for ${JSON.stringify(name)} must be a list`);
    }
    if (Array.isArray(value)) entryCount += value.length;
  }
  if (entryCount > MAX_REPOSITORY_INDEX_ENTRIES) {
    throw new Error(`repository index from ${sourceName} contains ${entryCount} chart entries, exceeding the maximum of ${MAX_REPOSITORY_INDEX_ENTRIES}`);
  }
  const entries: Record<string, Record<string, unknown>[]> = {};
  for (const [name, value] of Object.entries(rawEntries)) {
    if (value === null) {
      setRepositoryEntries(entries, name, []);
      continue;
    }
    if (!Array.isArray(value)) throw new Error(`error loading ${sourceName}: chart entries for ${JSON.stringify(name)} must be a list`);
    const validEntries: Record<string, unknown>[] = [];
    for (const entry of value) {
      if (!isRecord(entry)) {
        if (entry === null) {
          options.onWarning?.(`skipping loading invalid entry for chart: empty entry for ${JSON.stringify(name)} from ${JSON.stringify(sourceName)}\n`);
          continue;
        }
        throw new Error(`error loading ${sourceName}: chart entry for ${JSON.stringify(name)} must be a mapping`);
      }
      assertChartVersionFields(entry, sourceName, strictYaml);

      const metadata = { ...entry } as ChartMetadata;
      if (metadata.apiVersion === undefined || metadata.apiVersion === null || metadata.apiVersion === "") metadata.apiVersion = "v1";
      try {
        validateChartMetadata(metadata);
      } catch (error) {
        const message = errorMessage(error);
        if (message.startsWith("more than one dependency with name or alias")) {
          validEntries.push({ ...entry, ...metadata });
          continue;
        }
        const version = typeof entry.version === "string" ? ` version ${JSON.stringify(entry.version)}` : "";
        options.onWarning?.(`skipping loading invalid entry for chart ${JSON.stringify(name)}${version} from ${JSON.stringify(sourceName)}: validation: ${message}\n`);
        continue;
      }
      validEntries.push({ ...entry, ...metadata });
    }
    validEntries.sort(compareRepositoryVersionsDescending);
    setRepositoryEntries(entries, name, validEntries);
  }
  return {
    ...parsed,
    apiVersion: parsed.apiVersion,
    entries,
    ...(typeof parsed.generated === "string" ? { generated: parsed.generated } : {}),
  };
}

function setRepositoryEntries(
  entries: Record<string, Record<string, unknown>[]>,
  name: string,
  charts: Record<string, unknown>[],
): void {
  Object.defineProperty(entries, name, { value: charts, writable: true, enumerable: true, configurable: true });
}

function compareRepositoryVersionsDescending(left: Record<string, unknown>, right: Record<string, unknown>): number {
  const leftVersion = typeof left.version === "string" ? parseHelmVersion(left.version) : undefined;
  const rightVersion = typeof right.version === "string" ? parseHelmVersion(right.version) : undefined;
  if (leftVersion === undefined) return rightVersion === undefined ? 0 : 1;
  if (rightVersion === undefined) return -1;
  return semver.rcompare(leftVersion, rightVersion);
}

function assertChartVersionFields(entry: Record<string, unknown>, sourceName: string, strictYaml: boolean): void {
  if (strictYaml) assertKnownFields(entry, chartVersionFields, sourceName);
  for (const field of [
    "name", "home", "version", "description", "icon", "apiVersion", "condition", "tags", "appVersion",
    "kubeVersion", "type", "digest", "checksum", "engine", "tillerVersion", "url",
  ]) {
    assertOptionalStringField(entry, field, sourceName);
  }
  for (const field of ["deprecated", "removed"]) assertOptionalBooleanField(entry, field, sourceName);
  for (const field of ["sources", "keywords", "urls"]) assertStringArrayField(entry, field, sourceName);
  assertStringMapField(entry, "annotations", sourceName);
  assertOptionalTimeField(entry, "created", sourceName);
  if (Array.isArray(entry.maintainers)) {
    for (const maintainer of entry.maintainers) {
      if (maintainer === null) continue;
      if (!isRecord(maintainer)) throw invalidIndexFieldType(sourceName, "maintainers", "a list of mappings");
      if (strictYaml) assertKnownFields(maintainer, new Set(["name", "email", "url"]), sourceName);
      for (const field of ["name", "email", "url"]) assertOptionalStringField(maintainer, field, sourceName);
    }
  } else if (entry.maintainers !== undefined && entry.maintainers !== null) {
    throw invalidIndexFieldType(sourceName, "maintainers", "a list");
  }
  if (Array.isArray(entry.dependencies)) {
    const dependencyFields = new Set(["name", "version", "repository", "condition", "tags", "enabled", "import-values", "alias"]);
    for (const dependency of entry.dependencies) {
      if (dependency === null) continue;
      if (!isRecord(dependency)) throw invalidIndexFieldType(sourceName, "dependencies", "a list of mappings");
      if (strictYaml) assertKnownFields(dependency, dependencyFields, sourceName);
      for (const field of ["name", "version", "repository", "condition", "alias"]) assertOptionalStringField(dependency, field, sourceName);
      assertStringArrayField(dependency, "tags", sourceName);
      assertOptionalBooleanField(dependency, "enabled", sourceName);
      if (dependency["import-values"] !== undefined && dependency["import-values"] !== null && !Array.isArray(dependency["import-values"])) {
        throw invalidIndexFieldType(sourceName, "import-values", "a list");
      }
    }
  } else if (entry.dependencies !== undefined && entry.dependencies !== null) {
    throw invalidIndexFieldType(sourceName, "dependencies", "a list");
  }
}

function assertOptionalStringField(value: Record<string, unknown>, field: string, sourceName: string): void {
  const fieldValue = value[field];
  if (fieldValue !== undefined && fieldValue !== null && typeof fieldValue !== "string") {
    throw invalidIndexFieldType(sourceName, field, "a string");
  }
}

function assertOptionalBooleanField(value: Record<string, unknown>, field: string, sourceName: string): void {
  const fieldValue = value[field];
  if (fieldValue !== undefined && fieldValue !== null && typeof fieldValue !== "boolean") {
    throw invalidIndexFieldType(sourceName, field, "a boolean");
  }
}

function assertStringArrayField(value: Record<string, unknown>, field: string, sourceName: string): void {
  const fieldValue = value[field];
  if (fieldValue === undefined || fieldValue === null) return;
  if (!Array.isArray(fieldValue) || fieldValue.some((item) => typeof item !== "string")) {
    throw invalidIndexFieldType(sourceName, field, "a list of strings");
  }
}

function assertStringMapField(value: Record<string, unknown>, field: string, sourceName: string): void {
  const fieldValue = value[field];
  if (fieldValue === undefined || fieldValue === null) return;
  if (!isRecord(fieldValue) || Object.values(fieldValue).some((item) => item !== null && typeof item !== "string")) {
    throw invalidIndexFieldType(sourceName, field, "a mapping of strings");
  }
}

function assertOptionalTimeField(value: Record<string, unknown>, field: string, sourceName: string): void {
  const fieldValue = value[field];
  if (fieldValue === undefined || fieldValue === null) return;
  if (typeof fieldValue !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(fieldValue) || !Number.isFinite(Date.parse(fieldValue))) {
    throw invalidIndexFieldType(sourceName, field, "an RFC3339 timestamp");
  }
}

function invalidIndexFieldType(sourceName: string, field: string, expected: string): Error {
  return new Error(`error loading ${sourceName}: field ${JSON.stringify(field)} must be ${expected}`);
}

function assertKnownFields(value: Record<string, unknown>, allowedFields: ReadonlySet<string>, sourceName: string): void {
  for (const field of Object.keys(value)) {
    if (!allowedFields.has(field)) {
      throw new Error(`error loading ${sourceName}: error unmarshaling JSON: unknown field ${JSON.stringify(field)}`);
    }
  }
}

async function findChartArchives(directory: string): Promise<string[]> {
  const result: string[] = [];
  let rootEntries: Dirent[];
  try {
    rootEntries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return result;
    throw error;
  }
  for (const entry of rootEntries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.name.endsWith(".tgz")) result.push(absolutePath);
    if (entry.isDirectory() || await isDirectorySymlink(absolutePath, entry.isSymbolicLink())) {
      for (const child of await readdir(absolutePath, { withFileTypes: true })) {
        if (child.name.endsWith(".tgz")) result.push(path.join(absolutePath, child.name));
      }
    }
  }
  return result.sort(compareUtf8);
}

async function isDirectorySymlink(absolutePath: string, isSymbolicLink: boolean): Promise<boolean> {
  if (!isSymbolicLink) return false;
  try {
    return (await stat(absolutePath)).isDirectory();
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function serializeRepositoryIndex(index: unknown, json = false): string {
  if (json) return `${JSON.stringify(index, (_key, value: unknown) => value instanceof Scalar ? value.value : value, 2)}\n`;
  return stringifyYaml(index, { sortMapEntries: true, indentSeq: false });
}

function resolveReferenceUrl(baseUrl: string, reference: string): string {
  try {
    return new URL(reference, `${baseUrl.replace(/\/+$/u, "")}/`).toString();
  } catch {
    throw new Error(`invalid chart URL ${JSON.stringify(reference)} in repository ${baseUrl}`);
  }
}

function resolveRepositoryChartUrl(baseUrl: string, relativePath: string): string {
  try {
    return new URL(relativePath, `${baseUrl.replace(/\/+$/u, "")}/`).toString();
  } catch {
    return path.posix.join(baseUrl, relativePath);
  }
}

function sameRepository(left: HelmRepositoryEntry, right: HelmRepositoryEntry): boolean {
  return left.name === right.name && left.url === right.url && left.username === right.username && left.password === right.password &&
    left.certFile === right.certFile && left.keyFile === right.keyFile && left.caFile === right.caFile &&
    left.insecure_skip_tls_verify === right.insecure_skip_tls_verify && left.pass_credentials_all === right.pass_credentials_all;
}

function quotedTimestamp(date: Date): Scalar {
  const scalar = new Scalar(date.toISOString().replace(/\.000Z$/u, "Z"));
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function quotedLocalTimestamp(date: Date): Scalar {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, "0")}:${String(absoluteOffset % 60).padStart(2, "0")}`;
  const milliseconds = date.getMilliseconds();
  const fraction = milliseconds === 0 ? "" : `.${String(milliseconds).padStart(3, "0").replace(/0+$/u, "")}`;
  const timestamp = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}${fraction}${offsetMinutes === 0 ? "Z" : offset}`;
  const scalar = new Scalar(timestamp);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function metadataForIndex(metadata: Record<string, unknown>): Record<string, unknown> {
  const fields = [
    "name", "home", "sources", "version", "description", "keywords", "maintainers", "icon", "apiVersion", "condition",
    "tags", "appVersion", "deprecated", "annotations", "kubeVersion", "dependencies", "type",
  ];
  return Object.fromEntries(fields.flatMap((field) => {
    const value = metadata[field];
    if (value === undefined || value === null || value === "" || value === false || value === 0 ||
      Array.isArray(value) && value.length === 0 || isRecord(value) && Object.keys(value).length === 0) return [];
    return [[field, value]];
  }));
}


function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
