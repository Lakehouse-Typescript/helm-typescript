import { satisfiesHelmVersion, validHelmConstraint } from "./helm-constraints.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { parseYamlMap } from "./yaml.js";
import { parseHelmVersion } from "./helm-version.js";
import { readChartArchive } from "./archive.js";
import { MAX_CHART_BYTES, MAX_CHART_FILES } from "./chart.js";
import {
  defaultRepositoryCachePath,
  downloadRepositoryContent,
  loadRepositoryIndexFile,
  readChartRepositories,
  type HelmRepositoryEntry,
} from "./repositories.js";
import { verifyChartBytes, type ChartVerificationResult } from "./provenance.js";
import { downloadOciChart, downloadOciProvenance } from "./oci-registry.js";
import { getHelmEnvironment } from "./environment.js";
import { readCachedContent, sha256ContentDigest, writeCachedContent } from "./content-cache.js";

export type HelmContentCacheMode = "read" | "read-write";

export interface PullChartOptions {
  readonly destination?: string;
  readonly untar?: boolean;
  readonly untarDirectory?: string;
  readonly version?: string;
  readonly devel?: boolean;
  readonly repositoryUrl?: string;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly pluginsDirectory?: string;
  readonly timeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
  readonly provenance?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
  readonly contentCache?: string;
  readonly contentCacheMode?: HelmContentCacheMode;
  readonly onMessage?: (message: string) => void;
  readonly onWarning?: (message: string) => void;
}

interface SelectedChart {
  readonly url: string;
  readonly digest?: string;
  readonly repository?: HelmRepositoryEntry;
}

export async function pullChart(chartReference: string, options: PullChartOptions = {}): Promise<string> {
  const destination = path.resolve(options.destination ?? ".");
  const contentCacheMode = options.contentCacheMode ?? "read";
  const repository = makeRequestRepository(options.repositoryUrl ?? "", options);
  let selected: SelectedChart;
  let ociArtifact = chartReference.startsWith("oci://")
    ? await downloadOciChart(chartReference, ociRegistryOptions(options))
    : undefined;
  if (ociArtifact) {
    selected = { url: ociArtifact.url };
  } else if (options.repositoryUrl !== undefined && !isChartUrl(chartReference)) {
    selected = await resolveFromRepository(chartReference, repository.url, repository, options);
  } else {
    selected = await resolveChartReference(chartReference, options);
  }
  if (!ociArtifact && selected.url.startsWith("oci://")) {
    ociArtifact = await downloadOciChart(selected.url, ociRegistryOptions(options));
  }

  const contentCacheRoot = options.contentCache ?? getHelmEnvironment().HELM_CONTENT_CACHE ?? path.join(os.homedir(), ".cache", "helm", "content");
  let archive: Buffer | undefined = ociArtifact?.archive;
  let cacheHit = false;
  if (archive === undefined && selected.digest !== undefined) {
    try {
      archive = await readCachedContent(contentCacheRoot, selected.digest, "chart");
    } catch (error) {
      if (contentCacheMode !== "read") throw error;
    }
    cacheHit = archive !== undefined;
  }
  if (archive === undefined) {
    archive = await downloadRepositoryContent(
      selected.url,
      selected.repository ?? repository,
      options.timeoutMs,
      undefined,
      options,
    );
  }
  if (!ociArtifact) verifyDigest(archive, selected.digest);
  const chartContentDigest = sha256ContentDigest(archive);
  if (contentCacheMode === "read-write" && !cacheHit) {
    await writeCachedContent(contentCacheRoot, chartContentDigest, archive, "chart");
  }

  const archiveName = ociArtifact?.archiveName ?? archiveFilename(selected.url);
  const archivePath = options.untar ? undefined : path.join(destination, archiveName);
  if (archivePath) await writeFileAtomically(archivePath, archive);

  let provenance: Buffer | undefined;
  let verification: ChartVerificationResult | undefined;
  if (options.provenance || options.verify) {
    const provenanceUrl = `${selected.url}.prov`;
    try {
      if (contentCacheMode === "read-write" || selected.digest !== undefined) {
        try {
          provenance = await readCachedContent(contentCacheRoot, chartContentDigest, "provenance");
        } catch (error) {
          if (contentCacheMode !== "read") throw error;
        }
      }
      if (provenance === undefined) {
        provenance = ociArtifact
          ? (await downloadOciProvenance(ociArtifact.url, ociRegistryOptions(options))).provenance
          : await downloadRepositoryContent(provenanceUrl, selected.repository ?? repository, options.timeoutMs, undefined, options);
      }
    } catch (error) {
      if (options.verify) throw new Error(`failed to fetch provenance ${JSON.stringify(provenanceUrl)}`, { cause: error });
      const warningDetail = ociArtifact ? errorMessage(error) : provenanceFetchError(provenanceUrl, error);
      options.onMessage?.(`WARNING: Verification not found for ${chartReference}: ${warningDetail}\n`);
    }
    if (provenance && contentCacheMode === "read-write") {
      await writeCachedContent(contentCacheRoot, chartContentDigest, provenance, "provenance");
    }
    if (provenance && archivePath) await writeFileAtomically(`${archivePath}.prov`, provenance);
    if (provenance && options.verify) {
      verification = await verifyChartBytes(archive, provenance, archiveName, options.keyringPath);
      options.onMessage?.(formatVerificationResult(verification));
    }
  }

  if (options.untar) return await unpackArchive(archive, destination, options.untarDirectory ?? ".");

  if (!archivePath) throw new Error("pull did not produce an archive path");
  return archivePath;
}

function formatVerificationResult(result: ChartVerificationResult): string {
  return `${result.signedBy.map((identity) => `Signed by: ${identity}\n`).join("")}` +
    `Using Key With Fingerprint: ${result.fingerprint}\n` +
    `Chart Hash Verified: ${result.fileHash}\n`;
}

async function resolveChartReference(chartReference: string, options: PullChartOptions): Promise<SelectedChart> {
  if (chartReference.startsWith("oci://")) throw new Error("invalid OCI chart reference");
  if (isChartUrl(chartReference)) {
    const repositories = await readChartRepositories({ ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }) });
    const cacheDirectory = path.resolve(options.repositoryCache ?? defaultRepositoryCachePath());
    for (const repository of repositories) {
      const indexPath = path.join(cacheDirectory, `${repository.name}-index.yaml`);
      let index: Awaited<ReturnType<typeof loadRepositoryIndexFile>>;
      try {
        index = await loadRepositoryIndexFile(await readFile(indexPath, "utf8"), indexPath);
      } catch (error) {
        throw new Error(`no cached repo found. (try 'helm repo update'): ${errorMessage(error)}`, { cause: error });
      }
      for (const versions of Object.values(index.entries)) {
        if (versions.some((entry) => Array.isArray(entry.urls) && entry.urls.some((url) => {
          if (typeof url !== "string") return false;
          try { return resolveChartUrl(repository.url, url) === new URL(chartReference).toString(); }
          catch { return false; }
        }))) return { url: chartReference, repository };
      }
    }
    return { url: chartReference };
  }
  if (path.isAbsolute(chartReference) || chartReference.startsWith(".")) {
    throw new Error(`non-absolute URLs should be in form of repo_name/path_to_chart, got: ${chartReference}`);
  }

  const [repositoryName, chartName, ...remaining] = chartReference.split("/");
  if (repositoryName === undefined || chartName === undefined || remaining.length > 0) {
    throw new Error(`non-absolute URLs should be in form of repo_name/path_to_chart, got: ${chartReference}`);
  }
  const repositories = await readChartRepositories({
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
  });
  const configured = repositories.find((entry) => entry.name === repositoryName);
  if (!configured) throw new Error(`no repo named ${JSON.stringify(repositoryName)} found`);
  const cacheDirectory = path.resolve(options.repositoryCache ?? defaultRepositoryCachePath());
  const indexPath = path.join(cacheDirectory, `${configured.name}-index.yaml`);
  let index;
  try {
    index = await loadRepositoryIndexFile(await readFile(indexPath, "utf8"), indexPath, {
      ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
    });
  } catch (error) {
    throw new Error(`no cached repo found. (try 'helm repo update'): ${errorMessage(error)}`, { cause: error });
  }
  return chooseChartFromIndex(chartName, configured.url, configured, index, options);
}

function ociRegistryOptions(options: PullChartOptions): Parameters<typeof downloadOciChart>[1] {
  return {
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.devel === undefined ? {} : { devel: options.devel }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
    ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
    ...(options.username === undefined ? {} : { username: options.username }),
    ...(options.password === undefined ? {} : { password: options.password }),
    ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
    ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
    ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
    ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
    ...(options.onMessage === undefined ? {} : { onMessage: options.onMessage }),
  };
}

async function resolveFromRepository(
  chartName: string,
  repositoryUrl: string,
  repository: HelmRepositoryEntry,
  options: PullChartOptions,
): Promise<SelectedChart> {
  const indexUrl = new URL("index.yaml", `${repositoryUrl.replace(/\/+$/u, "")}/`).toString();
  const index = await loadRepositoryIndexFile(
    (await downloadRepositoryContent(indexUrl, repository, options.timeoutMs, undefined, options)).toString("utf8"),
    indexUrl,
    { ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }) },
  );
  return chooseChartFromIndex(chartName, repositoryUrl, repository, index, options);
}

function chooseChartFromIndex(
  chartName: string,
  repositoryUrl: string,
  repository: HelmRepositoryEntry,
  index: Awaited<ReturnType<typeof loadRepositoryIndexFile>>,
  options: PullChartOptions,
): SelectedChart {
  const versions = Object.hasOwn(index.entries, chartName) ? index.entries[chartName] : undefined;
  if (!versions || versions.length === 0) throw new Error(`chart ${chartName} not found in repo ${repositoryUrl}`);
  const sorted = versions.filter((entry) => typeof entry.version === "string" && parseHelmVersion(entry.version) !== undefined && Array.isArray(entry.urls))
    .slice()
    .sort((left, right) => semver.rcompare(parseHelmVersion(String(left.version)) ?? "0.0.0", parseHelmVersion(String(right.version)) ?? "0.0.0"));
  const constraint = options.version !== undefined && options.version !== ""
    ? options.version
    : options.devel
      ? ">0.0.0-0"
      : "";
  if (constraint !== "" && !validHelmConstraint(constraint)) throw new Error(`an invalid version/constraint format: ${constraint}`);
  const exact = options.version;
  const match = (exact ? sorted.find((entry) => {
    const entryVersion = parseHelmVersion(String(entry.version));
    return entryVersion !== undefined && String(entry.version) === exact;
  }) : undefined) ??
    sorted.find((entry) => {
      const entryVersion = parseHelmVersion(String(entry.version));
      return entryVersion !== undefined && satisfiesHelmVersion(entryVersion, constraint || "*");
    });
  if (!match) throw new Error(`chart ${JSON.stringify(chartName)} matching ${constraint} not found in ${repository.name || repositoryUrl} index. (try 'helm repo update')`);
  const rawUrls = match.urls;
  const firstUrl = Array.isArray(rawUrls) ? rawUrls.find((value): value is string => typeof value === "string" && value !== "") : undefined;
  if (firstUrl === undefined) throw new Error(`chart ${JSON.stringify(chartName)} has no downloadable URLs`);
  return {
    url: resolveChartUrl(repositoryUrl, firstUrl),
    ...(typeof match.digest === "string" && match.digest !== "" ? { digest: match.digest } : {}),
    repository,
  };
}

async function unpackArchive(archive: Buffer, destination: string, untarDirectory: string): Promise<string> {
  const unpackRoot = path.isAbsolute(untarDirectory)
    ? untarDirectory
    : path.resolve(destination, untarDirectory);
  await mkdir(unpackRoot, { recursive: true, mode: 0o755 });
  const modTimes = new Map<string, Date>();
  const files = await readChartArchive(archive, {
    maxBytes: MAX_CHART_BYTES,
    maxEntries: MAX_CHART_FILES,
    modTimes,
    preserveBom: true,
  });
  const chartYaml = files.get("Chart.yaml");
  const chartMetadata = chartYaml === undefined ? {} : parseYamlMap(chartYaml.toString("utf8"), "Chart.yaml");
  const chartName = typeof chartMetadata.name === "string" ? chartMetadata.name : "";
  if (chartName === "") throw new Error("chart name not specified");
  if (chartName === "." || chartName === "..") throw new Error(`chart name ${JSON.stringify(chartName)} is not allowed`);
  if (path.basename(chartName) !== chartName) throw new Error(`chart name ${JSON.stringify(chartName)} must not contain path separators`);

  const chartPath = path.join(unpackRoot, chartName);
  try {
    await lstat(chartPath);
    throw new Error(`failed to untar: a file or directory with the name ${chartPath} already exists`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const temporaryDirectory = await mkdtemp(path.join(unpackRoot, `.${chartName}-`));
  const stagedChartPath = path.join(temporaryDirectory, chartName);
  try {
    for (const [name, contents] of files) {
      const destinationPath = path.join(stagedChartPath, ...name.split("/"));
      await mkdir(path.dirname(destinationPath), { recursive: true, mode: 0o755 });
      await writeFile(destinationPath, contents, { mode: 0o644 });
      const modTime = modTimes.get(name);
      if (modTime) await utimes(destinationPath, modTime, modTime);
    }
    await rename(stagedChartPath, chartPath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
  return chartPath;
}

function makeRequestRepository(url: string, options: PullChartOptions): HelmRepositoryEntry {
  return {
    name: "",
    url,
    username: options.username ?? "",
    password: options.password ?? "",
    certFile: options.certFile ?? "",
    keyFile: options.keyFile ?? "",
    caFile: options.caFile ?? "",
    insecure_skip_tls_verify: options.insecureSkipTlsVerify ?? false,
    pass_credentials_all: options.passCredentialsAll ?? false,
  };
}

function verifyDigest(archive: Buffer, expected?: string): void {
  if (expected === undefined) return;
  const expectedHex = expected.startsWith("sha256:") ? expected.slice("sha256:".length) : expected;
  if (!/^[\da-f]{64}$/iu.test(expectedHex)) throw new Error(`invalid digest length: ${expectedHex.length / 2}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) throw new Error(`chart digest mismatch: expected ${expectedHex}, got ${actual}`);
}

function archiveFilename(url: string): string {
  try {
    const encodedFilename = path.posix.basename(new URL(url).pathname);
    let filename: string;
    try { filename = decodeURIComponent(encodedFilename); } catch { filename = encodedFilename; }
    return filename === "" || filename === "." || filename === "/" ? "chart.tgz" : filename;
  } catch {
    return path.basename(url) || "chart.tgz";
  }
}

function resolveChartUrl(repositoryUrl: string, chartUrl: string): string {
  try {
    return new URL(chartUrl, `${repositoryUrl.replace(/\/+$/u, "")}/`).toString();
  } catch {
    throw new Error(`invalid chart URL ${JSON.stringify(chartUrl)} in repository ${repositoryUrl}`);
  }
}

function isChartUrl(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(value);
}

async function writeFileAtomically(destination: string, contents: Buffer): Promise<void> {
  const temporaryPath = `${destination}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporaryPath, contents, { mode: 0o644, flag: "wx" });
    await rename(temporaryPath, destination);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function provenanceFetchError(url: string, error: unknown): string {
  const message = errorMessage(error);
  const status = /^failed to download .+: (\d{3} .+)$/u.exec(message)?.[1];
  return `failed to fetch ${url} : ${status ?? message}`;
}
