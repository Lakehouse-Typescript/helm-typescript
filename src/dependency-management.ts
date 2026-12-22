import { isRecord } from "./record.js";
import { satisfiesHelmVersion, validHelmConstraint } from "./helm-constraints.js";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSecureContext } from "node:tls";
import semver from "semver";
import { Scalar, stringify as stringifyYaml } from "yaml";
import { isMissingChartMetadataError, loadChart, type ChartDependency, type HelmChart } from "./chart.js";
import { parseHelmVersion } from "./helm-version.js";
import { downloadOciChart, downloadOciProvenance, resolveOciChartVersion } from "./oci-registry.js";
import { packageChart } from "./package.js";
import { parseYamlDocument } from "./yaml.js";
import { verifyChartBytes } from "./provenance.js";
import { getHelmEnvironment } from "./environment.js";
import { readCachedContent } from "./content-cache.js";
import {
  defaultRepositoryCachePath,
  downloadRepositoryContent,
  readChartRepositories,
  type HelmRepositoryEntry,
} from "./repositories.js";

export interface DependencyOperationOptions {
  readonly debug?: boolean;
  readonly skipRefresh?: boolean;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly contentCache?: string;
  readonly pluginsDirectory?: string;
  readonly registryConfig?: string;
  readonly plainHttp?: boolean;
  readonly timeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
  readonly sourceDateEpoch?: Date;
  readonly onMessage?: (message: string) => void;
}

interface LockedDependency {
  readonly name: string;
  readonly repository: string;
  readonly version: string;
  readonly condition?: string;
  readonly tags?: readonly string[];
  readonly enabled?: boolean;
  readonly "import-values"?: readonly unknown[];
  readonly alias?: string;
}

interface ChartLock {
  readonly dependencies: readonly LockedDependency[];
  readonly digest: string;
  readonly generated?: string;
}

type ConfiguredRepository = HelmRepositoryEntry;

interface RepositoryIndexEntry {
  readonly version?: string;
  readonly urls?: readonly string[];
  readonly digest?: string;
}

interface ResolvedRepository extends ConfiguredRepository {}

interface SelectedRepositoryChart {
  readonly version: string;
  readonly url: string;
  readonly digest?: string;
}

export async function updateChartDependencies(
  chartPath = ".",
  options: DependencyOperationOptions = {},
): Promise<void> {
  await validateDependencyRegistryTlsOptions(options);
  const chart = await loadUnpackedChart(chartPath);
  const declaredDependencies = chart.metadata.dependencies;
  if (declaredDependencies === undefined || declaredDependencies === null) return;

  const lockedDependencies: LockedDependency[] = [];
  const resolvedUrls = new Map<string, string>();
  const resolvedDigests = new Map<string, string>();
  for (const dependency of declaredDependencies) {
    const repository = dependency.repository ?? "";
    if (repository === "") {
      lockedDependencies.push({ name: dependency.name, repository, version: dependency.version });
      continue;
    }
    if (repository.startsWith("file://")) {
      const dependencyPath = resolveLocalDependencyPath(chart.path, repository);
      const dependencyChart = await loadChart(dependencyPath);
      const normalizedVersion = parseHelmVersion(dependencyChart.metadata.version);
      const constraint = validConstraint(dependency);
      if (normalizedVersion === undefined || !satisfiesHelmVersion(normalizedVersion, constraint)) {
        throw new Error(`can't get a valid version for dependency ${dependency.name}`);
      }
      lockedDependencies.push({ name: dependency.name, repository, version: dependencyChart.metadata.version });
      continue;
    }

    const constraint = validConstraint(dependency);
    if (repository.startsWith("oci://")) {
      const version = await resolveOciChartVersion(
        ociDependencyReference(repository, dependency.name),
        dependency.version,
        ociDependencyOptions(options),
      );
      lockedDependencies.push({ name: dependency.name, repository, version });
      continue;
    }

    const resolvedRepository = await resolveRepository(repository, options);
    const match = await selectRepositoryVersion(dependency.name, resolvedRepository.url, constraint, resolvedRepository, options);
    lockedDependencies.push({ name: dependency.name, repository: resolvedRepository.url, version: match.version });
    const key = dependencyKey(dependency.name, resolvedRepository.url, match.version);
    resolvedUrls.set(key, match.url);
    if (match.digest !== undefined) resolvedDigests.set(key, match.digest);
  }

  const resolvedRequests = await resolveHashRepositories(declaredDependencies, options);
  const digest = hashDependencies(resolvedRequests, lockedDependencies);
  await materializeDependencies(chart.path, lockedDependencies, options, resolvedUrls, resolvedDigests);
  const lockName = chart.metadata.apiVersion === "v1" ? "requirements.lock" : "Chart.lock";
  const previousLock = chart.raw.get(lockName);
  if (previousLock) {
    const parsed = parseChartLock(previousLock.toString("utf8"), lockName);
    if (parsed.digest === digest) return;
  }

  await writeChartLock(chart.path, lockName, { dependencies: lockedDependencies, digest, generated: formatLocalTimestamp(new Date()) });
}

export async function buildChartDependencies(
  chartPath = ".",
  options: DependencyOperationOptions = {},
): Promise<void> {
  await validateDependencyRegistryTlsOptions(options);
  const chart = await loadUnpackedChart(chartPath);
  const lockName = chart.metadata.apiVersion === "v1" ? "requirements.lock" : "Chart.lock";
  const lockSource = chart.raw.get(lockName);
  if (!lockSource) {
    await updateChartDependencies(chart.path, options);
    return;
  }

  const lock = parseChartLock(lockSource.toString("utf8"), lockName);
  const declaredDependencies = await resolveHashRepositories(chart.metadata.dependencies ?? [], options);
  const hash = hashDependencies(declaredDependencies, lock.dependencies);
  const legacyHashMatches = chart.metadata.apiVersion === "v1" && hashLegacyRequirements(declaredDependencies) === lock.digest;
  if (hash !== lock.digest && !legacyHashMatches) {
    const fileName = chart.metadata.apiVersion === "v1" ? "requirements.lock" : "Chart.lock";
    const metadataFile = chart.metadata.apiVersion === "v1" ? "requirements.yaml" : "Chart.yaml";
    const guidance = chart.metadata.apiVersion === "v1"
      ? `the lock file (${fileName}) is out of sync with the dependencies file (${metadataFile}). Please update the dependencies`
      : `the lock file (${fileName}) is out of sync with the dependencies file (${metadataFile}). Please update the dependencies with 'helm dependency update'`;
    throw new Error(guidance);
  }

  const resolvedUrls = new Map<string, string>();
  const resolvedDigests = new Map<string, string>();
  for (const dependency of lock.dependencies) {
    if (dependency.repository === "" || dependency.repository.startsWith("file://") || dependency.repository.startsWith("oci://")) continue;
    const resolvedRepository = await resolveRepository(dependency.repository, options);
    const match = await selectRepositoryVersion(dependency.name, resolvedRepository.url, dependency.version, resolvedRepository, options, dependency.version);
    const key = dependencyKey(dependency.name, resolvedRepository.url, dependency.version);
    resolvedUrls.set(key, match.url);
    if (match.digest !== undefined) resolvedDigests.set(key, match.digest);
  }
  await materializeDependencies(chart.path, lock.dependencies, options, resolvedUrls, resolvedDigests);
}

async function resolveHashRepositories(dependencies: readonly ChartDependency[], options: DependencyOperationOptions): Promise<ChartDependency[]> {
  return Promise.all(dependencies.map(async (dependency) => {
    const repository = dependency.repository ?? "";
    if (!repository.startsWith("@") && !repository.startsWith("alias:")) return dependency;
    const resolved = await resolveRepository(repository, options);
    return { ...dependency, repository: resolved.url };
  }));
}

async function validateDependencyRegistryTlsOptions(
  options: Pick<DependencyOperationOptions, "certFile" | "keyFile" | "caFile" | "insecureSkipTlsVerify">,
): Promise<void> {
  const certFile = options.certFile ?? "";
  const keyFile = options.keyFile ?? "";
  const caFile = options.caFile ?? "";
  if (certFile === "" && keyFile === "" && caFile === "") return;

  const failures: string[] = [];
  let certificate: Buffer | undefined;
  let privateKey: Buffer | undefined;
  let ca: Buffer | undefined;
  if (certFile !== "" || keyFile !== "") {
    try {
      certificate = await readFile(certFile);
    } catch (error) {
      failures.push(`unable to read cert file: ${JSON.stringify(certFile)}: ${dependencyFileOpenError(certFile, error)}`);
    }
    if (certificate !== undefined) {
      try {
        privateKey = await readFile(keyFile);
      } catch (error) {
        failures.push(`unable to read key file: ${JSON.stringify(keyFile)}: ${dependencyFileOpenError(keyFile, error)}`);
      }
    }
  }
  if (caFile !== "") {
    try {
      ca = await readFile(caFile);
    } catch (error) {
      failures.push(`can't read CA file: ${JSON.stringify(caFile)}: ${dependencyFileOpenError(caFile, error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`missing registry client: can't create TLS config for client: ${failures.join("\n")}`);
  }

  if (certificate && certificate.length > 0 && privateKey && privateKey.length > 0) {
    try {
      createSecureContext({ cert: certificate, key: privateKey });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`missing registry client: can't create TLS config for client: unable to load cert from key pair: ${detail}`, { cause: error });
    }
  }
  if (ca && ca.length > 0) {
    try {
      createSecureContext({ ca });
    } catch (error) {
      throw new Error("missing registry client: can't create TLS config for client: failed to append certificates from pem block", { cause: error });
    }
  }
}

function dependencyFileOpenError(filePath: string, error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "ENOENT") return `open ${filePath}: no such file or directory`;
    if (error.code === "ENOTDIR") return `open ${filePath}: not a directory`;
    if (error.code === "EACCES") return `open ${filePath}: permission denied`;
  }
  return error instanceof Error ? error.message : String(error);
}

async function loadUnpackedChart(chartPath: string): Promise<HelmChart> {
  const absolutePath = path.resolve(chartPath);
  const stats = await stat(absolutePath).catch((error: unknown) => {
    if (isMissingFile(error)) {
      throw new Error(`could not find ${chartPath}: stat ${chartPath}: no such file or directory`, { cause: error });
    }
    throw error;
  });
  if (!stats.isDirectory()) throw new Error("only unpacked charts can be updated");
  try {
    return await loadChart(absolutePath);
  } catch (error) {
    if (isMissingChartMetadataError(error)) throw new Error("Chart.yaml file is missing", { cause: error });
    throw error;
  }
}

async function materializeDependencies(
  chartPath: string,
  dependencies: readonly LockedDependency[],
  options: DependencyOperationOptions,
  resolvedUrls: ReadonlyMap<string, string>,
  resolvedDigests: ReadonlyMap<string, string>,
): Promise<void> {
  const chartsDirectory = path.join(chartPath, "charts");
  try {
    const chartsStats = await stat(chartsDirectory);
    if (!chartsStats.isDirectory()) throw new Error(`${JSON.stringify(chartsDirectory)} is not a directory`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    await mkdir(chartsDirectory, { recursive: true, mode: 0o755 });
  }

  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-dependencies-"));
  try {
    options.onMessage?.(`Saving ${dependencies.length} charts\n`);
    for (const dependency of dependencies) {
      if (dependency.repository === "") {
        options.onMessage?.(`Dependency ${dependency.name} did not declare a repository. Assuming it exists in the charts directory\n`);
        await validateInstalledDependency(chartPath, dependency);
        continue;
      }
      if (dependency.repository.startsWith("file://")) {
        if (options.debug) options.onMessage?.(`Archiving ${dependency.name} from repo ${dependency.repository}\n`);
        const dependencyPath = resolveLocalDependencyPath(chartPath, dependency.repository);
        const sourceChart = await loadChart(dependencyPath);
        const normalizedVersion = parseHelmVersion(sourceChart.metadata.version);
        const constraint = validConstraint(dependency);
        if (normalizedVersion === undefined || !satisfiesHelmVersion(normalizedVersion, constraint)) {
          throw new Error(`dependency ${dependency.name} at version ${sourceChart.metadata.version} does not satisfy the constraint ${dependency.version}`);
        }
        await packageChart(dependencyPath, {
          destination: temporaryDirectory,
          ...(options.sourceDateEpoch === undefined ? {} : { sourceDateEpoch: options.sourceDateEpoch }),
        });
        continue;
      }

      options.onMessage?.(`Downloading ${dependency.name} from repo ${dependency.repository}\n`);
      let downloadedArchive: Buffer;
      let archiveName: string;
      let chartUrl: string;
      let chartRepository: ResolvedRepository | undefined;
      if (dependency.repository.startsWith("oci://")) {
        const artifact = await downloadOciChart(ociDependencyReference(dependency.repository, dependency.name), {
          ...ociDependencyOptions(options),
          version: dependency.version,
        });
        downloadedArchive = artifact.archive;
        archiveName = artifact.archiveName;
        chartUrl = artifact.url;
      } else {
        chartRepository = await resolveRepository(dependency.repository, options);
        const key = dependencyKey(dependency.name, dependency.repository, dependency.version);
        const selected = resolvedUrls.has(key) ? undefined : await selectRepositoryVersion(
          dependency.name,
          dependency.repository,
          validConstraint(dependency),
          chartRepository,
          options,
          dependency.version,
        );
        chartUrl = resolvedUrls.get(key) ?? selected?.url ?? "";
        if (chartUrl === "") throw new Error(`could not resolve chart URL for dependency ${dependency.name}`);
        const chartDigest = resolvedDigests.get(key) ?? selected?.digest;
        if (chartUrl.startsWith("oci://")) {
          const artifact = await downloadOciChart(chartUrl, { ...ociDependencyOptions(options), version: dependency.version });
          downloadedArchive = artifact.archive;
          archiveName = artifact.archiveName;
        } else {
          downloadedArchive = await downloadChartArchive(chartUrl, chartRepository, options, chartDigest);
          archiveName = archiveFilename(chartUrl);
        }
      }
      if (path.basename(archiveName) !== archiveName || archiveName === "." || archiveName === "..") {
        throw new Error(`invalid chart archive name ${JSON.stringify(archiveName)}`);
      }
      const temporaryArchivePath = path.join(temporaryDirectory, archiveName);
      await writeFile(temporaryArchivePath, downloadedArchive);
      const downloadedChart = await loadChart(temporaryArchivePath);
      if (downloadedChart.metadata.name !== dependency.name) {
        throw new Error(`chart ${chartUrl} has name ${downloadedChart.metadata.name}, expected ${dependency.name}`);
      }
      const downloadedVersion = parseHelmVersion(downloadedChart.metadata.version);
      const lockedVersion = parseHelmVersion(dependency.version);
      if (downloadedVersion === undefined || lockedVersion === undefined || !semver.eq(downloadedVersion, lockedVersion)) {
        throw new Error(`chart ${chartUrl} has version ${downloadedChart.metadata.version}, expected ${dependency.version}`);
      }
      if (options.verify) {
        const provenanceUrl = `${chartUrl}.prov`;
        let provenance: Buffer;
        try {
          provenance = dependency.repository.startsWith("oci://")
            ? (await downloadOciProvenance(chartUrl, ociDependencyOptions(options))).provenance
            : await downloadRepositoryContent(provenanceUrl, chartRepository as ResolvedRepository, options.timeoutMs, undefined, options);
        } catch (error) {
          throw new Error(`failed to fetch provenance ${JSON.stringify(provenanceUrl)}`, { cause: error });
        }
        await verifyChartBytes(downloadedArchive, provenance, archiveName, options.keyringPath);
      }
    }

    const stagedEntries = await readdir(temporaryDirectory, { withFileTypes: true });
    const stagedNames = new Set(stagedEntries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    for (const name of stagedNames) await copyFile(path.join(temporaryDirectory, name), path.join(chartsDirectory, name));

    options.onMessage?.("Deleting outdated charts\n");
    const localDependencyNames = new Set(dependencies.filter((dependency) => dependency.repository === "").map((dependency) => dependency.name));
    for (const entry of await readdir(chartsDirectory, { withFileTypes: true })) {
      if (entry.isDirectory() || stagedNames.has(entry.name) || !entry.name.endsWith(".tgz")) continue;
      const archivePath = path.join(chartsDirectory, entry.name);
      let existingChart: HelmChart;
      try {
        existingChart = await loadChart(archivePath);
      } catch (error) {
        options.onMessage?.(`Could not verify ${archivePath} for deletion: ${errorMessage(error)} (Skipping)\n`);
        continue;
      }
      if (localDependencyNames.has(existingChart.metadata.name)) continue;
      await rm(archivePath);
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function validateInstalledDependency(chartPath: string, dependency: LockedDependency): Promise<void> {
  const dependencyPath = path.join(chartPath, "charts", dependency.name);
  let installed: HelmChart;
  try {
    installed = await loadChart(dependencyPath);
  } catch (error) {
    throw new Error(`unable to load chart '${dependencyPath}': ${errorMessage(error)}`, { cause: error });
  }
  const normalizedVersion = parseHelmVersion(installed.metadata.version);
  const constraint = validConstraint(dependency);
  if (normalizedVersion === undefined) throw new Error(`invalid version ${dependency.version} for dependency ${dependency.name}`);
  if (!satisfiesHelmVersion(normalizedVersion, constraint)) {
    throw new Error(`dependency ${dependency.name} at version ${installed.metadata.version} does not satisfy the constraint ${dependency.version}`);
  }
}

function resolveLocalDependencyPath(chartPath: string, repository: string): string {
  const localPath = repository.slice("file://".length);
  return path.isAbsolute(localPath) ? path.resolve(localPath) : path.resolve(chartPath, localPath);
}

async function resolveRepository(repository: string, options: DependencyOperationOptions): Promise<ResolvedRepository> {
  const configured = await readChartRepositories({
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
  });
  const alias = repository.startsWith("alias:")
    ? repository.slice("alias:".length)
    : repository.startsWith("@")
      ? repository.slice(1)
      : undefined;
  if (alias !== undefined) {
    const match = configured.find((item) => item.name === alias);
    if (!match) throw new Error(`no repository definition for ${repository}. Please add them via 'helm repo add'`);
    return match;
  }

  let parsed: URL;
  try {
    parsed = new URL(repository);
  } catch {
    throw new Error(`no repository definition for ${repository}. Please add them via 'helm repo add'`);
  }
  const normalizedUrl = removeTrailingSlashes(parsed.toString());
  const match = configured.find((item) => removeTrailingSlashes(item.url) === normalizedUrl);
  if (match) return match;
  const cacheName = `helm-manager-${createHash("sha256").update(normalizedUrl).digest("hex")}`;
  return {
    name: cacheName,
    url: normalizedUrl,
    username: "",
    password: "",
    certFile: "",
    keyFile: "",
    caFile: "",
    insecure_skip_tls_verify: false,
    pass_credentials_all: false,
  };
}

function ociDependencyReference(repository: string, chartName: string): string {
  return `${repository.replace(/\/+$/u, "")}/${chartName}`;
}

function ociDependencyOptions(options: DependencyOperationOptions): Parameters<typeof downloadOciChart>[1] {
  return {
    ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
    ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(!options.passCredentialsAll || options.username === undefined ? {} : { username: options.username }),
    ...(!options.passCredentialsAll || options.password === undefined ? {} : { password: options.password }),
    ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
    ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
    ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
    ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
  };
}

async function selectRepositoryVersion(
  chartName: string,
  repositoryUrl: string,
  versionConstraint: string,
  repository: ResolvedRepository,
  options: DependencyOperationOptions,
  exactVersion?: string,
): Promise<SelectedRepositoryChart> {
  const index = await loadRepositoryIndex(repository, options);
  const entries = isRecord(index) && isRecord(index.entries) && Object.hasOwn(index.entries, chartName) ? index.entries[chartName] : undefined;
  if (!Array.isArray(entries)) throw new Error(`${chartName} chart not found in repo ${repositoryUrl}`);

  const candidates = entries.flatMap((entry): Array<{ readonly version: string; readonly normalizedVersion: string; readonly url: string; readonly digest?: string }> => {
    if (!isRecord(entry) || typeof entry.version !== "string" || !Array.isArray(entry.urls)) return [];
    const normalizedVersion = parseHelmVersion(entry.version);
    const firstUrl = entry.urls.find((url): url is string => typeof url === "string" && url !== "");
    if (normalizedVersion === undefined || firstUrl === undefined) return [];
    return [{
      version: entry.version,
      normalizedVersion,
      url: resolveChartUrl(repository.url, firstUrl),
      ...(typeof entry.digest === "string" && entry.digest !== "" ? { digest: entry.digest } : {}),
    }];
  });
  candidates.sort((left, right) => semver.rcompare(left.normalizedVersion, right.normalizedVersion));
  const match = (exactVersion === undefined ? undefined : candidates.find((candidate) => candidate.version === exactVersion)) ??
    candidates.find((candidate) => satisfiesHelmVersion(candidate.normalizedVersion, versionConstraint));
  if (!match) {
    throw new Error(exactVersion === undefined
      ? `can't get a valid version for dependency ${chartName}`
      : `no matching version for dependency ${chartName} at ${exactVersion}`);
  }
  return { version: match.version, url: match.url, ...(match.digest === undefined ? {} : { digest: match.digest }) };
}

async function loadRepositoryIndex(repository: ResolvedRepository, options: DependencyOperationOptions): Promise<unknown> {
  const cacheDirectory = path.resolve(options.repositoryCache ?? defaultRepositoryCachePath());
  const cachePath = path.join(cacheDirectory, `${repository.name}-index.yaml`);
  if (options.skipRefresh) {
    try {
      return parseYamlDocument(await readFile(cachePath, "utf8"), cachePath);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      throw new Error(`no cached repository for ${repository.name} found. (try 'helm repo update')`, { cause: error });
    }
  }

  const indexUrl = new URL("index.yaml", `${removeTrailingSlashes(repository.url)}/`).toString();
  const source = (await downloadRepositoryContent(
    indexUrl,
    repository,
    options.timeoutMs,
    undefined,
    options,
  )).toString("utf8");
  const index = parseYamlDocument(source, indexUrl);
  await mkdir(cacheDirectory, { recursive: true });
  await writeFile(cachePath, source, { mode: 0o644 });
  return index;
}

async function downloadChartArchive(
  url: string,
  repository: ResolvedRepository,
  options: DependencyOperationOptions,
  digest?: string,
): Promise<Buffer> {
  if (digest !== undefined) {
    const cacheRoot = options.contentCache ?? getHelmEnvironment().HELM_CONTENT_CACHE ?? path.join(os.homedir(), ".cache", "helm", "content");
    try {
      const cached = await readCachedContent(cacheRoot, digest, "chart");
      if (cached !== undefined) return cached;
    } catch {
      // Helm continues with the repository request when a cached file cannot be read.
    }
  }
  return downloadRepositoryContent(url, repository, options.timeoutMs, undefined, options);
}

function resolveChartUrl(repositoryUrl: string, chartUrl: string): string {
  try {
    return new URL(chartUrl, `${removeTrailingSlashes(repositoryUrl)}/`).toString();
  } catch {
    throw new Error(`invalid chart URL ${JSON.stringify(chartUrl)} in repository ${repositoryUrl}`);
  }
}

function archiveFilename(url: string): string {
  try {
    const encodedFilename = path.posix.basename(new URL(url).pathname);
    let filename: string;
    try { filename = decodeURIComponent(encodedFilename); } catch { filename = encodedFilename; }
    return filename === "" || filename === "." || filename === "/" ? "chart.tgz" : filename;
  } catch {
    return "chart.tgz";
  }
}

function dependencyKey(name: string, repository: string, version: string): string {
  return JSON.stringify([name, repository, version]);
}

function removeTrailingSlashes(value: string): string {
  return value.replace(/\/+$/u, "");
}

function validConstraint(dependency: Pick<ChartDependency, "name" | "version"> | LockedDependency): string {
  const constraint = dependency.version;
  if (!validHelmConstraint(constraint)) throw new Error(`dependency ${dependency.name} has an invalid version/constraint format`);
  return constraint;
}

function parseChartLock(source: string, fileName: string): ChartLock {
  const parsed = parseYamlDocument(source, fileName);
  if (!isRecord(parsed)) throw new Error(`cannot load ${fileName}: expected a mapping`);
  if (!Array.isArray(parsed.dependencies)) throw new Error(`cannot load ${fileName}: dependencies must be a list`);
  if (typeof parsed.digest !== "string") throw new Error(`cannot load ${fileName}: digest must be a string`);
  const dependencies = parsed.dependencies.map((dependency, index): LockedDependency => {
    if (!isRecord(dependency) || typeof dependency.name !== "string" || typeof dependency.repository !== "string" || typeof dependency.version !== "string") {
      throw new Error(`cannot load ${fileName}: dependencies[${index}] is invalid`);
    }
    return {
      name: dependency.name,
      repository: dependency.repository,
      version: dependency.version,
      ...(typeof dependency.condition === "string" ? { condition: dependency.condition } : {}),
      ...(Array.isArray(dependency.tags) ? { tags: dependency.tags as string[] } : {}),
      ...(typeof dependency.enabled === "boolean" ? { enabled: dependency.enabled } : {}),
      ...(Array.isArray(dependency["import-values"]) ? { "import-values": dependency["import-values"] } : {}),
      ...(typeof dependency.alias === "string" ? { alias: dependency.alias } : {}),
    };
  });
  return {
    dependencies,
    digest: parsed.digest,
    ...(typeof parsed.generated === "string" ? { generated: parsed.generated } : {}),
  };
}

function hashDependencies(requests: readonly ChartDependency[], locked: readonly LockedDependency[]): string {
  const data = goJsonStringify([requests.map(dependencyForHash), locked.map(dependencyForHash)]);
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function hashLegacyRequirements(requests: readonly ChartDependency[]): string {
  const data = goJsonStringify({ dependencies: requests.map(dependencyForHash) });
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function dependencyForHash(dependency: ChartDependency | LockedDependency): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    name: dependency.name,
    ...(dependency.version === "" ? {} : { version: dependency.version }),
    repository: dependency.repository ?? "",
  };
  if (dependency.condition) normalized.condition = dependency.condition;
  if (dependency.tags && dependency.tags.length > 0) normalized.tags = dependency.tags;
  if (dependency.enabled) normalized.enabled = dependency.enabled;
  if (dependency["import-values"] && dependency["import-values"].length > 0) normalized["import-values"] = dependency["import-values"];
  if (dependency.alias) normalized.alias = dependency.alias;
  return normalized;
}

function goJsonStringify(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

async function writeChartLock(chartPath: string, fileName: string, lock: ChartLock): Promise<void> {
  const destination = path.join(chartPath, fileName);
  try {
    const stats = await lstat(destination);
    if (stats.isSymbolicLink()) throw new Error(`the ${fileName} file is a symlink to ${JSON.stringify(await readlink(destination))}`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const generated = new Scalar(lock.generated ?? formatLocalTimestamp(new Date()));
  generated.type = Scalar.QUOTE_DOUBLE;
  const yamlLock = {
    dependencies: lock.dependencies.map(dependencyForYaml),
    digest: lock.digest,
    generated,
  };
  await writeFile(destination, stringifyYaml(yamlLock, { indentSeq: false }), { mode: 0o644 });
}

function dependencyForYaml(dependency: LockedDependency): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    name: dependency.name,
    repository: dependency.repository,
    version: dependency.version,
  };
  if (dependency.condition) normalized.condition = dependency.condition;
  if (dependency.tags && dependency.tags.length > 0) normalized.tags = dependency.tags;
  if (dependency.enabled) normalized.enabled = dependency.enabled;
  if (dependency["import-values"] && dependency["import-values"].length > 0) normalized["import-values"] = dependency["import-values"];
  if (dependency.alias) normalized.alias = dependency.alias;
  return normalized;
}

function formatLocalTimestamp(value: Date): string {
  const offsetMinutes = -value.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, "0")}:${String(absoluteOffset % 60).padStart(2, "0")}`;
  const milliseconds = String(value.getMilliseconds()).padStart(3, "0");
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}T${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}:${String(value.getSeconds()).padStart(2, "0")}.${milliseconds}000000${offset}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
