import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readlink, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomically } from "../atomic-write.js";
import { downloadChart, downloadChartFromRepository, findChartUrl, getIndexCachePath, type ChartDownloadOptions, type DownloadedChart } from "./chart-downloader.js";
import { goChartDependency } from "./chart-metadata.js";
import { loadChart, type ChartDependency, type ChartLockDependency, type HelmChart } from "./chart.js";
import { errorMessage, isMissingFile, withErrorPrefix } from "../compat/go-errors.js";
import { encodeGoJson } from "../compat/encoding/go-json.js";
import { joinFilePath } from "../compat/go-path.js";
import { compareVersions, parseConstraint, parseVersion, satisfiesConstraint, tryParseVersion, type VersionConstraint } from "../compat/go-semver.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { isSameGoUrl, parseGoUrl, resolveRepositoryUrl } from "../compat/encoding/go-url.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatHelmLog } from "../helm-log.js";
import { createRegistryClient, type RegistryClient } from "../registry/oci-registry.js";
import { createChartArchive, getChartArchiveName, resolveSourceDateEpoch } from "./package.js";
import { formatVerification, verifyChartBytes } from "../verification/provenance.js";
import { refreshRepositories } from "../repositories/repositories.js";
import { createRepository, loadRepositoryFileIfExists, type HelmRepositoryEntry } from "../repositories/repository-file.js";
import { getChartVersions, loadRepositoryIndex, type RepositoryIndex } from "../repositories/repository-index.js";
import { checkTlsFiles } from "../network/tls-options.js";
import { stringifyYaml } from "../yaml.js";

const localPrefix = "file://";
const registryPrefix = "oci://";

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
  /** Credentials for registries. Like Helm, they are only used with passCredentialsAll. */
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
  readonly onWarning?: (message: string) => void;
}

/** What is needed to find a dependency. The repository is its URL, not an alias. */
type Dependency = Pick<ChartLockDependency, "name" | "version" | "repository">;

/** A dependency of Chart.yaml with the URL of its repository in place of an alias. */
type DeclaredDependency = ChartDependency & Dependency;

interface OperationContext {
  readonly options: DependencyOperationOptions;
  readonly sourceDateEpoch: Date | undefined;
  readonly chartPath: string;
  readonly repositories: readonly HelmRepositoryEntry[];
  readonly loadIndex: (repositoryName: string) => Promise<RepositoryIndex>;
  readonly getRegistryClient: () => Promise<RegistryClient>;
}

/** Downloads the newest matching version of each dependency and locks those versions. */
export async function updateChartDependencies(chartPath = ".", options: DependencyOperationOptions = {}): Promise<void> {
  const sourceDateEpoch = await checkOptions(options);
  await updateDependencies(await loadUnpackedChart(chartPath), chartPath, options, sourceDateEpoch);
}

/** Downloads the versions in the lock file, or updates the dependencies when there is none. */
export async function buildChartDependencies(chartPath = ".", options: DependencyOperationOptions = {}): Promise<void> {
  const sourceDateEpoch = await checkOptions(options);
  const chart = await loadUnpackedChart(chartPath);
  const { lock, metadata } = chart;
  if (lock === undefined) return updateDependencies(chart, chartPath, options, sourceDateEpoch);

  const context = await createContext(chartPath, options, sourceDateEpoch);
  const declared = metadata.dependencies ?? [];
  const dependencies = await resolveRepositories(declared, context);
  const locked = lock.dependencies.map((dependency) => {
    if (dependency === null) throw new Error("the lock file contains an empty dependency. Please update the dependencies");
    return dependency;
  });
  if (hashDependencies(dependencies, locked) !== lock.digest) {
    if (metadata.apiVersion !== "v1") {
      throw new Error("the lock file (Chart.lock) is out of sync with the dependencies file (Chart.yaml). Please update the dependencies with 'helm dependency update'");
    }
    options.onWarning?.(formatHelmLog("INFO", "warning: a valid Helm v3 hash was not found. Checking against Helm v2 hash..."));
    if (hashForHelm2(declared) !== lock.digest) {
      throw new Error("the lock file (requirements.lock) is out of sync with the dependencies file (requirements.yaml). Please update the dependencies");
    }
  }

  const missing = locked.map(({ repository }) => repository).filter((repository) =>
    isRemoteRepository(repository) && !context.repositories.some(({ url }) => isSameGoUrl(url, repository.replace(/\/$/u, ""))));
  if (missing.length > 0) throw new Error(`no repository definition for ${missing.join(", ")}. Please add the missing repos via 'helm repo add'`);
  await refreshKnownRepositories(context);
  await saveDependencies(locked, context);
}

async function checkOptions(options: DependencyOperationOptions): Promise<Date | undefined> {
  const sourceDateEpoch = resolveSourceDateEpoch(options.sourceDateEpoch);
  await checkTlsFiles(options);
  return sourceDateEpoch;
}

async function loadUnpackedChart(chartPath: string): Promise<HelmChart> {
  const stats = await withErrorPrefix(`could not find ${chartPath}`, () => stat(chartPath));
  if (!stats.isDirectory()) throw new Error("only unpacked charts can be updated");
  return loadChart(chartPath, { anyApiVersion: true });
}

async function createContext(chartPath: string, options: DependencyOperationOptions, sourceDateEpoch: Date | undefined): Promise<OperationContext> {
  const { repositories } = await loadRepositoryFileIfExists(options.repositoryConfig);
  const indexes = new Map<string, Promise<RepositoryIndex>>();
  const loadIndex = (repositoryName: string): Promise<RepositoryIndex> => {
    const index = indexes.get(repositoryName) ?? loadRepositoryIndex(getIndexCachePath(repositoryName, options.repositoryCache), options.onWarning);
    indexes.set(repositoryName, index);
    return index;
  };
  let registryClient: Promise<RegistryClient> | undefined;
  const getRegistryClient = (): Promise<RegistryClient> => registryClient ??= createRegistryClient(getRegistryOptions(options));
  return { options, sourceDateEpoch, chartPath, repositories, loadIndex, getRegistryClient };
}

async function updateDependencies(
  chart: HelmChart,
  chartPath: string,
  options: DependencyOperationOptions,
  sourceDateEpoch: Date | undefined,
): Promise<void> {
  const declared = chart.metadata.dependencies;
  if (!declared) return;
  const context = await createContext(chartPath, options, sourceDateEpoch);
  const dependencies = await resolveRepositories(declared, context);
  const unmanaged = dependencies.map(({ repository }) => repository)
    .filter((repository) => isRemoteRepository(repository) && !findRepository(repository, context))
    .map((url) => createRepository({ name: getUnmanagedName(url), url }));
  if (!options.skipRefresh && unmanaged.length > 0) {
    options.onMessage?.("Getting updates for unmanaged Helm repositories...\n");
    await refreshRepositories(removeDuplicates(unmanaged), options);
  }
  await refreshKnownRepositories(context);

  const locked = await lockDependencies(dependencies, context);
  await saveDependencies(locked, context);
  const digest = hashDependencies(dependencies, locked);
  if (chart.lock?.digest === digest) return;
  await writeLock(chartPath, chart.metadata.apiVersion === "v1" ? "requirements.lock" : "Chart.lock", stringifyYaml({
    dependencies: locked.map(goChartDependency),
    digest,
    generated: formatGoLocalTime(new Date()),
  }));
}

function isRemoteRepository(repository: string): boolean {
  return repository !== "" && !repository.startsWith(localPrefix) && !repository.startsWith(registryPrefix);
}

function findRepository(url: string, { repositories }: OperationContext): HelmRepositoryEntry | undefined {
  return repositories.find((repository) => isSameGoUrl(repository.url, url));
}

/** The name under which the index of a repository that is not in the repositories file is cached. */
function getUnmanagedName(url: string): string {
  return `helm-manager-${createHash("sha256").update(url).digest("hex")}`;
}

/** Replaces aliases by URLs, and checks that the repositories of all dependencies can be used. */
async function resolveRepositories(dependencies: readonly ChartDependency[], context: OperationContext): Promise<readonly DeclaredDependency[]> {
  const missing: string[] = [];
  const resolved: DeclaredDependency[] = [];
  for (const dependency of dependencies) {
    let { repository = "" } = dependency;
    if (repository.startsWith(localPrefix)) {
      await findLocalPath(repository, context.chartPath);
      if (context.options.debug) context.options.onMessage?.(`Repository from local path: ${repository}\n`);
    } else if (isRemoteRepository(repository)) {
      const alias = /^(?:@|alias:)(.*)$/su.exec(repository)?.[1];
      const known = context.repositories.find(({ name }) => name === alias);
      if (known) repository = known.url;
      else if (!findRepository(repository, context) && !isRequestUrl(repository)) missing.push(repository);
    }
    resolved.push({ ...dependency, repository });
  }
  if (missing.length === 0) return resolved;

  const hasPlainName = missing.some((repository) => !repository.includes("//") && !/^(?:@|alias:)/u.test(repository));
  throw new Error(`no repository definition for ${missing.join(", ")}. Please add them via 'helm repo add'${hasPlainName ? `
Note that repositories must be URLs or aliases. For example, to refer to the "example"
repository, use "https://charts.example.com/" or "@example" instead of
"example". Don't forget to add the repo, too ('helm repo add').` : ""}`);
}

/** Whether Go's url.ParseRequestURI accepts a text. */
function isRequestUrl(text: string): boolean {
  try {
    return parseGoUrl(text).scheme !== "" || text.startsWith("/");
  } catch {
    return false;
  }
}

async function findLocalPath(repository: string, chartPath: string): Promise<string> {
  const target = repository.startsWith(localPrefix) ? repository.slice(localPrefix.length) : repository;
  const localPath = target.startsWith("/") ? joinFilePath(target) : joinFilePath(chartPath, target);
  try {
    await stat(localPath);
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`directory ${localPath} not found`, { cause: error });
    throw error;
  }
  return localPath;
}

async function refreshKnownRepositories({ repositories, options }: OperationContext): Promise<void> {
  if (options.skipRefresh || repositories.length === 0) return;
  options.onMessage?.("Hang tight while we grab the latest from your chart repositories...\n");
  await refreshRepositories(removeDuplicates(repositories), options);
  options.onMessage?.("Update Complete. ⎈Happy Helming!⎈\n");
}

/** Of repositories with the same URL, Helm only updates the last one. */
function removeDuplicates(repositories: readonly HelmRepositoryEntry[]): readonly HelmRepositoryEntry[] {
  return [...new Map(repositories.map((repository) => [repository.url.replace(/\/$/u, ""), repository])).values()];
}

/** Picks the version of each dependency. */
async function lockDependencies(dependencies: readonly Dependency[], context: OperationContext): Promise<readonly Dependency[]> {
  const locked: Dependency[] = [];
  const missing: string[] = [];
  for (const dependency of dependencies) {
    const { name, repository } = dependency;
    const constraint = parseDependencyConstraint(dependency, quoteGoString(name));
    const version = await findVersion(dependency, constraint, context);
    if (version === undefined) missing.push(`${quoteGoString(name)} (repository ${quoteGoString(repository)}, version ${quoteGoString(dependency.version)})`);
    else locked.push({ name, repository, version });
  }
  if (missing.length > 0) {
    throw new Error(`can't get a valid version for ${missing.length} subchart(s): ${missing.join(", ")}. Make sure a matching chart version exists in the repo, or change the version constraint in Chart.yaml`);
  }
  return locked;
}

function parseDependencyConstraint({ version }: Dependency, displayName: string): VersionConstraint {
  try {
    return parseConstraint(version);
  } catch (error) {
    throw new Error(`dependency ${displayName} has an invalid version/constraint format: ${errorMessage(error)}`, { cause: error });
  }
}

async function findVersion(dependency: Dependency, constraint: VersionConstraint, context: OperationContext): Promise<string | undefined> {
  const { name, repository, version: wantedVersion } = dependency;
  const matches = (version: string): boolean => {
    const parsed = tryParseVersion(version);
    return parsed !== undefined && satisfiesConstraint(parsed, constraint);
  };
  if (repository === "") {
    await findLocalPath(path.join("charts", name), context.chartPath);
    return wantedVersion;
  }
  if (repository.startsWith(localPrefix)) {
    const { metadata } = await loadChart(await findLocalPath(repository, context.chartPath), { anyApiVersion: true });
    return matches(metadata.version) ? metadata.version : undefined;
  }
  if (repository.startsWith(registryPrefix)) {
    if (tryParseVersion(wantedVersion)) return wantedVersion;
    const versions = await withErrorPrefix(
      `could not retrieve list of tags for repository ${repository}`,
      async () => (await context.getRegistryClient()).listVersions(`${repository}/${name}`),
    );
    // Without a match the download reports what is wrong.
    return versions.find(matches) ?? wantedVersion;
  }

  const repositoryName = findRepository(repository, context)?.name ?? getUnmanagedName(repository);
  const index = await withErrorPrefix(
    `no cached repository for ${repositoryName} found. (try 'helm repo update')`,
    () => context.loadIndex(repositoryName),
  );
  const versions = getChartVersions(index, name);
  if (versions === undefined) throw new Error(`${name} chart not found in repo ${repository}`);
  return versions.find(({ version, urls }) => urls !== undefined && urls.length > 0 && matches(version))?.version;
}

/** Downloads all dependencies, and only then changes the charts directory. */
async function saveDependencies(dependencies: readonly Dependency[], context: OperationContext): Promise<void> {
  const { options, chartPath } = context;
  const chartsDirectory = joinFilePath(chartPath, "charts");
  await createChartsDirectory(chartsDirectory);
  options.onMessage?.(`Saving ${dependencies.length} charts\n`);
  const archives = new Map<string, Buffer>();
  const downloadedUrls = new Set<string>();
  for (const dependency of dependencies) {
    if (dependency.repository === "") {
      options.onMessage?.(`Dependency ${dependency.name} did not declare a repository. Assuming it exists in the charts directory\n`);
    }
    try {
      if (dependency.repository === "") await checkInstalledDependency(chartsDirectory, dependency);
      else if (dependency.repository.startsWith(localPrefix)) {
        if (options.debug) options.onMessage?.(`Archiving ${dependency.name} from repo ${dependency.repository}\n`);
        const [name, archive] = await archiveLocalChart(dependency, context);
        archives.set(name, archive);
      } else {
        const chart = await downloadDependency(dependency, downloadedUrls, context);
        if (chart) archives.set(chart.fileName, chart.archive);
      }
    } catch (error) {
      if (!(error instanceof UnreadableDependencyError)) options.onMessage?.(`Save error occurred:  ${errorMessage(error)}\n`);
      throw error;
    }
  }
  await replaceArchives(chartsDirectory, archives, dependencies, options);
}

/** A dependency in the charts directory that cannot be read. Helm does not call this a save error. */
class UnreadableDependencyError extends Error {}

async function createChartsDirectory(chartsDirectory: string): Promise<void> {
  try {
    if (!(await stat(chartsDirectory)).isDirectory()) throw new Error(`${quoteGoString(chartsDirectory)} is not a directory`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    await mkdir(chartsDirectory, { recursive: true, mode: 0o755 });
  }
}

async function checkInstalledDependency(chartsDirectory: string, dependency: Dependency): Promise<void> {
  const { name, version } = dependency;
  const dependencyPath = joinFilePath(chartsDirectory, name);
  let installedVersion: string;
  let constraint: VersionConstraint;
  try {
    const chart = await withErrorPrefix(`unable to load chart '${dependencyPath}'`, () => loadChart(dependencyPath, { anyApiVersion: true }));
    installedVersion = chart.metadata.version;
    constraint = parseDependencyConstraint(dependency, name);
  } catch (error) {
    throw new UnreadableDependencyError(errorMessage(error), { cause: error });
  }
  if (!satisfiesConstraint(parseVersion(installedVersion), constraint)) {
    throw new Error(`dependency ${name} at version ${installedVersion} does not satisfy the constraint ${version}`);
  }
}

async function archiveLocalChart(dependency: Dependency, { chartPath, sourceDateEpoch }: OperationContext): Promise<readonly [name: string, archive: Buffer]> {
  const chart = await loadChart(await findLocalPath(dependency.repository, chartPath), { anyApiVersion: true });
  const constraint = parseDependencyConstraint(dependency, dependency.name);
  if (!satisfiesConstraint(parseVersion(chart.metadata.version), constraint)) throw new Error(`can't get a valid version for dependency ${dependency.name}`);
  return [getChartArchiveName(chart), createChartArchive(chart, sourceDateEpoch)];
}

/** Returns undefined for a chart that was already downloaded for another dependency. */
async function downloadDependency(dependency: Dependency, downloadedUrls: Set<string>, context: OperationContext): Promise<DownloadedChart | undefined> {
  const { options } = context;
  const { name, repository, version } = dependency;
  const downloading = (): void => options.onMessage?.(`Downloading ${name} from repo ${repository}\n`);
  let chart: DownloadedChart;
  if (repository.startsWith(registryPrefix)) {
    downloading();
    const reference = `${repository}/${name}`;
    chart = await withErrorPrefix(
      `could not download ${reference}`,
      async () => downloadChart(reference, version, { ...options, registryClient: await context.getRegistryClient() }),
    );
  } else {
    const source = await withErrorPrefix("could not find ", () => findDownload(dependency, context));
    if (downloadedUrls.has(source.url)) {
      options.onMessage?.(`Already downloaded ${name} from repo ${repository}\n`);
      return undefined;
    }
    downloading();
    chart = await withErrorPrefix(
      `could not download ${source.url}`,
      () => downloadChartFromRepository(source.url, source.digest, source.repository, getDownloadOptions(options)),
    );
    downloadedUrls.add(source.url);
  }
  if (options.verify) {
    const url = repository.startsWith(registryPrefix) ? `${repository}/${name}` : chart.url;
    await withErrorPrefix(`could not download ${url}`, async () => {
      const provenance = await chart.fetchProvenance(true);
      const result = await verifyChartBytes(chart.archive, provenance ?? Buffer.alloc(0), chart.fileName, options.keyringPath);
      options.onMessage?.(formatVerification(result));
    });
  }
  return chart;
}

async function findDownload(
  { name, repository: repositoryUrl, version }: Dependency,
  context: OperationContext,
): Promise<{ readonly url: string; readonly digest: string; readonly repository: HelmRepositoryEntry }> {
  const repository = findRepository(repositoryUrl, context);
  if (!repository) {
    const unmanaged = createRepository({ url: repositoryUrl });
    const url = await withErrorPrefix(
      `chart ${name} not found in ${repositoryUrl}`,
      () => findChartUrl(unmanaged, name, version, getDownloadOptions(context.options)),
    );
    return { url, digest: "", repository: unmanaged };
  }
  const versions = getChartVersions(await context.loadIndex(repository.name), name);
  if (versions === undefined) throw new Error("entry not found");
  const found = versions.find((candidate) => candidate.urls?.[0] !== undefined && (version === "" || isSameVersion(version, candidate.version)));
  const url = found?.urls?.[0];
  if (found === undefined || url === undefined) throw new Error("no matching version");
  return { url: resolveRepositoryUrl(repositoryUrl, url), digest: found.digest ?? "", repository };
}

function isSameVersion(left: string, right: string): boolean {
  const leftVersion = tryParseVersion(left);
  if (!leftVersion) return left === right;
  const rightVersion = tryParseVersion(right);
  return rightVersion !== undefined && compareVersions(leftVersion, rightVersion) === 0;
}

function getDownloadOptions(options: DependencyOperationOptions): ChartDownloadOptions {
  const { username: _username, password: _password, certFile: _certFile, keyFile: _keyFile, caFile: _caFile, insecureSkipTlsVerify: _insecure, ...others } = options;
  return others;
}

function getRegistryOptions(options: DependencyOperationOptions): ChartDownloadOptions {
  const { username: _username, password: _password, ...others } = options;
  return options.passCredentialsAll ? options : others;
}

/** Moves the new archives into the charts directory, and deletes the archives of other versions. */
async function replaceArchives(
  chartsDirectory: string,
  archives: ReadonlyMap<string, Buffer>,
  dependencies: readonly Dependency[],
  options: DependencyOperationOptions,
): Promise<void> {
  const existingFiles = await readdir(chartsDirectory, { withFileTypes: true });
  for (const [name, archive] of archives) await writeFileAtomically(path.join(chartsDirectory, name), archive);

  options.onMessage?.("Deleting outdated charts\n");
  const installedNames = new Set(dependencies.filter(({ repository }) => repository === "").map(({ name }) => name));
  for (const file of existingFiles.sort((left, right) => left.name < right.name ? -1 : 1)) {
    if (file.isDirectory() || archives.has(file.name)) continue;
    const filePath = joinFilePath(chartsDirectory, file.name);
    let chartName: string;
    try {
      if ((await stat(filePath)).isDirectory()) throw new Error("cannot load a directory");
      chartName = (await loadChart(filePath, { anyApiVersion: true })).metadata.name;
    } catch (error) {
      options.onMessage?.(`Could not verify ${filePath} for deletion: ${errorMessage(error)} (Skipping)\n`);
      continue;
    }
    if (installedNames.has(chartName)) continue;
    try {
      await rm(filePath);
    } catch (error) {
      options.onMessage?.(`Could not delete ${filePath}: ${errorMessage(error)} (Skipping)`);
    }
  }
}

function hashDependencies(declared: readonly ChartDependency[], locked: readonly (Dependency | ChartLockDependency)[]): string {
  return hashJson([declared.map(goChartDependency), locked.map(goChartDependency)]);
}

function hashForHelm2(declared: readonly ChartDependency[]): string {
  return hashJson({ dependencies: declared.map(goChartDependency) });
}

function hashJson(value: unknown): string {
  return `sha256:${createHash("sha256").update(encodeGoJson(value)).digest("hex")}`;
}

async function writeLock(chartPath: string, fileName: string, content: string): Promise<void> {
  const lockPath = joinFilePath(chartPath, fileName);
  try {
    if ((await lstat(lockPath)).isSymbolicLink()) throw new Error(`the ${fileName} file is a symlink to ${quoteGoString(await readlink(lockPath))}`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  await writeFile(lockPath, content, { mode: 0o644 });
}
