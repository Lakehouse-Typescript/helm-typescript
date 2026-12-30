import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomically } from "../atomic-write.js";
import { downloadChart, findChartUrl, type ChartDownloadOptions, type DownloadedChart } from "../charts/chart-downloader.js";
import { expandChartArchive } from "../charts/chart-expand.js";
import { errorMessage, isMissingFile } from "../compat/go-errors.js";
import { formatVerification, verifyChartBytes } from "../verification/provenance.js";
import { createRepository } from "./repository-file.js";
import { checkTlsFiles } from "../network/tls-options.js";

export type HelmContentCacheMode = "read" | "read-write";

export interface PullChartOptions extends Omit<ChartDownloadOptions, "url" | "acceptHeader" | "maxBytes" | "savesToCache"> {
  readonly destination?: string;
  readonly untar?: boolean;
  readonly untarDirectory?: string;
  readonly version?: string;
  readonly devel?: boolean;
  readonly repositoryUrl?: string;
  readonly provenance?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
  /** "read-write" also saves what was downloaded in the content cache. */
  readonly contentCacheMode?: HelmContentCacheMode;
}

/** Downloads a chart, and returns the path of its archive or of the directory it was unpacked into. */
export async function pullChart(chartReference: string, options: PullChartOptions = {}): Promise<string> {
  const destination = options.destination || ".";
  const unpackDirectory = path.isAbsolute(options.untarDirectory ?? "") ? options.untarDirectory ?? "" : path.join(destination, options.untarDirectory ?? ".");
  await checkTlsFiles(options);
  const chart = await findAndDownloadChart(chartReference, { ...options, savesToCache: options.contentCacheMode === "read-write" });
  const archivePath = path.join(destination, chart.fileName);
  if (!options.untar) await writeFileAtomically(archivePath, chart.archive);

  if (options.verify || options.provenance) {
    const provenance = await chart.fetchProvenance(options.verify ?? false);
    if (provenance && !options.untar) await writeFileAtomically(`${archivePath}.prov`, provenance);
    if (provenance && options.verify) {
      const verification = await verifyChartBytes(chart.archive, provenance, chart.fileName, options.keyringPath);
      options.onMessage?.(formatVerification(verification));
    }
  }
  return options.untar ? unpackChart(chart.archive, unpackDirectory, path.posix.basename(chartReference)) : path.resolve(archivePath);
}

/** Downloads a chart from a repository that is given by its URL, or from any other place that a reference can name. */
export async function findAndDownloadChart(
  reference: string,
  options: ChartDownloadOptions & Pick<PullChartOptions, "version" | "devel" | "repositoryUrl">,
): Promise<DownloadedChart> {
  const { repositoryUrl = "", devel, ...downloadOptions } = options;
  const version = options.version || (devel ? ">0.0.0-0" : "");
  if (repositoryUrl === "") return downloadChart(reference, version, downloadOptions);

  const repository = createRepository({
    url: repositoryUrl,
    username: options.username ?? "",
    password: options.password ?? "",
    certFile: options.certFile ?? "",
    keyFile: options.keyFile ?? "",
    caFile: options.caFile ?? "",
    insecure_skip_tls_verify: options.insecureSkipTlsVerify ?? false,
    pass_credentials_all: options.passCredentialsAll ?? false,
  });
  const chartUrl = await findChartUrl(repository, reference, version, options);
  return downloadChart(chartUrl, version, { ...downloadOptions, url: repositoryUrl });
}

async function unpackChart(archive: Buffer, directory: string, referenceName: string): Promise<string> {
  await assertNothingAt(path.join(directory, referenceName));
  try {
    await mkdir(directory, { recursive: true });
  } catch (error) {
    throw new Error(`failed to untar (mkdir): ${errorMessage(error)}`, { cause: error });
  }
  const stagingDirectory = await mkdtemp(path.join(directory, ".helm-untar-"));
  try {
    const stagedChart = await expandChartArchive(archive, stagingDirectory);
    const chartDirectory = path.join(directory, path.basename(stagedChart));
    await assertNothingAt(chartDirectory);
    await rename(stagedChart, chartDirectory);
    return path.resolve(chartDirectory);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

async function assertNothingAt(filePath: string): Promise<void> {
  try {
    await stat(filePath);
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  throw new Error(`failed to untar: a file or directory with the name ${filePath} already exists`);
}
