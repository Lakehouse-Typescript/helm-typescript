import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { loadChart, type ChartDependency, type HelmChart } from "./chart.js";
import { errorMessage } from "../compat/go-errors.js";
import { matchesGoPattern } from "../compat/go-match.js";
import { joinFilePath } from "../compat/go-path.js";
import { isStrictVersion, isValidConstraint, parseConstraint, satisfiesConstraint, tryParseVersion } from "../compat/go-semver.js";
import { quoteGoString } from "../compat/go-quote.js";
import { compareUtf8 } from "../string-order.js";
import { formatTable } from "../cli/table.js";

export type ChartDependencyStatus =
  | "ok" | "unpacked" | "missing" | "wrong version" | "invalid version" | "corrupt" | "misnamed" | "too many matches" | "bad pattern";

export interface ChartDependencyRow {
  readonly name: string;
  readonly version: string;
  readonly repository: string;
  readonly status: ChartDependencyStatus;
}

export interface ChartDependencyList {
  readonly rows: readonly ChartDependencyRow[];
  readonly warnings: readonly string[];
  readonly hasDependencies: boolean;
}

export interface FormatDependencyListOptions {
  /** Longer texts are cut off. The default is 80, and 0 means no limit. */
  readonly maxColumnWidth?: number;
}

/** Compares the dependencies in Chart.yaml with the content of the charts directory. */
export async function listChartDependencies(chartPath = "."): Promise<ChartDependencyList> {
  const cleanedPath = path.normalize(chartPath);
  const chart = await loadChart(cleanedPath, { anyApiVersion: true });
  const { dependencies } = chart.metadata;
  if (!dependencies) return { rows: [], warnings: [], hasDependencies: false };

  const chartsDirectory = joinFilePath(cleanedPath, "charts");
  const fileNames = await listFiles(chartsDirectory);
  const rows = await Promise.all(dependencies.map(async (dependency) => ({
    name: dependency.name,
    version: dependency.version,
    repository: dependency.repository ?? "",
    status: await getStatus(dependency, chart, chartsDirectory, fileNames),
  })));
  const names = new Set(dependencies.map(({ name }) => name));
  const warnings = await Promise.all(fileNames.map((fileName) => checkFile(joinFilePath(chartsDirectory, fileName), names)));
  return { rows, warnings: warnings.filter((warning) => warning !== ""), hasDependencies: true };
}

export function formatChartDependencyList(
  chartPath: string,
  result: ChartDependencyList,
  options: FormatDependencyListOptions = {},
): string {
  if (!result.hasDependencies) return `WARNING: no dependencies at ${joinFilePath(chartPath, "charts")}\n`;
  const maxColumnWidth = options.maxColumnWidth ?? 80;
  if (!Number.isSafeInteger(maxColumnWidth) || maxColumnWidth < 0) throw new Error("maxColumnWidth must be a non-negative safe integer");
  const table = formatTable(
    [["NAME", "VERSION", "REPOSITORY", "STATUS"], ...result.rows.map(({ name, version, repository, status }) => [name, version, repository, status])],
    { maxColumnWidth },
  );
  return `${table}\n${result.warnings.join("")}`;
}

async function listFiles(directory: string): Promise<readonly string[]> {
  try {
    return (await readdir(directory)).sort(compareUtf8);
  } catch {
    // Go's filepath.Glob finds nothing in a directory that it cannot read.
    return [];
  }
}

async function getStatus(
  dependency: ChartDependency,
  chart: HelmChart,
  chartsDirectory: string,
  fileNames: readonly string[],
): Promise<ChartDependencyStatus> {
  let archives: readonly string[];
  try {
    const pattern = `${dependency.name}-*.tgz`;
    matchesGoPattern(pattern, "");
    archives = fileNames.filter((fileName) => matchesGoPattern(pattern, fileName));
  } catch {
    return "bad pattern";
  }
  if (archives.length > 1) {
    archives = archives.filter((fileName) => isStrictVersion(fileName.slice(0, -".tgz".length).replace(`${dependency.name}-`, "")));
    if (archives.length > 1) return "too many matches";
  }
  if (archives[0] !== undefined) {
    const status = await getArchiveStatus(joinFilePath(chartsDirectory, archives[0]), dependency);
    if (status !== undefined) return status;
  }

  const child = [...chart.dependencies].reverse().find(({ metadata }) => metadata.name === dependency.name);
  return child ? compareVersion(child, dependency) ?? "unpacked" : "missing";
}

/** Returns undefined for a broken link, which Helm ignores. */
async function getArchiveStatus(filePath: string, dependency: ChartDependency): Promise<ChartDependencyStatus | undefined> {
  try {
    await stat(filePath);
  } catch {
    return undefined;
  }
  let chart: HelmChart;
  try {
    chart = await loadChart(filePath, { anyApiVersion: true });
  } catch {
    return "corrupt";
  }
  return chart.metadata.name === dependency.name ? compareVersion(chart, dependency) ?? "ok" : "misnamed";
}

function compareVersion({ metadata }: HelmChart, dependency: ChartDependency): ChartDependencyStatus | undefined {
  const wantedVersion = dependency.version;
  if (metadata.version === wantedVersion) return undefined;
  const version = tryParseVersion(metadata.version);
  if (!version || !isValidConstraint(wantedVersion)) return "invalid version";
  return satisfiesConstraint(version, parseConstraint(wantedVersion)) ? undefined : "wrong version";
}

/** Returns a warning about a file in the charts directory that Chart.yaml does not ask for. */
async function checkFile(filePath: string, names: ReadonlySet<string>): Promise<string> {
  try {
    if (!(await stat(filePath)).isDirectory() && !filePath.endsWith(".tgz")) return "";
  } catch (error) {
    return `Warning: ${errorMessage(error)}\n`;
  }
  try {
    const { metadata } = await loadChart(filePath, { anyApiVersion: true });
    return names.has(metadata.name) ? "" : `WARNING: ${quoteGoString(filePath)} is not in Chart.yaml.\n`;
  } catch {
    return `WARNING: ${quoteGoString(filePath)} is not a chart.\n`;
  }
}
