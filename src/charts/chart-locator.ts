import { stat } from "node:fs/promises";
import path from "node:path";
import type { DownloadedChart } from "./chart-downloader.js";
import { findMissingDependencies, loadChart, type HelmChart } from "./chart.js";
import { updateChartDependencies } from "./dependency-management.js";
import { withErrorPrefix } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { verifyChart, verifyChartBytes } from "../verification/provenance.js";
import { findAndDownloadChart, type PullChartOptions } from "../repositories/pull.js";
import { assertInstallableType } from "./chart-checks.js";
import { checkTlsFiles } from "../network/tls-options.js";

export interface ChartLocationOptions extends Omit<
  PullChartOptions,
  "destination" | "untar" | "untarDirectory" | "provenance" | "contentCacheMode" | "savesToCache" | "timeoutMs"
> {
  readonly chartPath: string;
  readonly dependencyUpdate?: boolean;
}

/** Finds a chart on disk, or downloads it to the content cache, and returns its path. */
export async function locateChart({ chartPath, ...options }: ChartLocationOptions): Promise<string> {
  await checkTlsFiles(options);
  const reference = chartPath.trim();
  if (!options.repositoryUrl) {
    if (await exists(reference)) {
      const localPath = path.resolve(reference);
      if (options.verify) await verifyChart(localPath, options);
      return localPath;
    }
    if (path.isAbsolute(reference) || reference.startsWith(".")) throw new Error(`path ${quoteGoString(reference)} not found`);
  }
  const chart = await findAndDownloadChart(reference, { ...options, version: options.version?.trim() ?? "", savesToCache: true });
  if (options.verify) await verifyDownload(chart, options.keyringPath);
  return chart.cachePath;
}

/** Loads a chart to install or render, and first downloads its missing dependencies when the options ask for that. */
export async function loadLocatedChart(chartPath: string, options: ChartLocationOptions, isUpgrade = false): Promise<HelmChart> {
  const chart = await loadChart(chartPath);
  if (!options.dependencyUpdate || findMissingDependencies(chart).length === 0) return chart;
  if (!isUpgrade) assertInstallableType(chart);
  await updateChartDependencies(chartPath, options);
  return withErrorPrefix("failed reloading chart after repo update", () => loadChart(chartPath));
}

async function verifyDownload(chart: DownloadedChart, keyringPath: string | undefined): Promise<void> {
  const provenance = await chart.fetchProvenance(true);
  if (provenance) await verifyChartBytes(chart.archive, provenance, chart.fileName, keyringPath);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}
