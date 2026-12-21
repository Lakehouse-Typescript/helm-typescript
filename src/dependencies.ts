import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { isMissingChartMetadataError, loadChart, type ChartDependency, type HelmChart } from "./chart.js";
import { isStrictSemVerV2, parseHelmVersion } from "./helm-version.js";
import { compareUtf8 } from "./string-order.js";

export type ChartDependencyStatus = "ok" | "unpacked" | "missing" | "wrong version" | "invalid version" | "corrupt" | "misnamed" | "too many matches";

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
  readonly maxColumnWidth?: number;
}

export async function listChartDependencies(chartPath = "."): Promise<ChartDependencyList> {
  const cleanedPath = path.normalize(chartPath);
  try {
    await stat(cleanedPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`stat ${cleanedPath}: no such file or directory`, { cause: error });
    }
    throw error;
  }
  let chart: HelmChart;
  try {
    chart = await loadChart(cleanedPath);
  } catch (error) {
    if (isMissingChartMetadataError(error)) throw new Error("Chart.yaml file is missing", { cause: error });
    throw error;
  }
  const declarations = chart.metadata.dependencies;
  if (declarations === undefined || declarations === null) {
    return { rows: [], warnings: [], hasDependencies: false };
  }

  const rows = declarations.map((dependency) => ({
    name: dependency.name,
    version: dependency.version,
    repository: dependency.repository ?? "",
    status: dependencyStatus(cleanedPath, chart, dependency),
  }));
  const warnings = await findUndeclaredChartWarnings(cleanedPath, chart, declarations);
  return { rows, warnings, hasDependencies: true };
}

export function formatChartDependencyList(
  chartPath: string,
  result: ChartDependencyList,
  options: FormatDependencyListOptions = {},
): string {
  const maxColumnWidth = options.maxColumnWidth ?? 80;
  if (!Number.isSafeInteger(maxColumnWidth) || maxColumnWidth < 0) throw new Error("maxColumnWidth must be a non-negative safe integer");
  if (!result.hasDependencies) return `WARNING: no dependencies at ${path.join(path.normalize(chartPath), "charts")}\n`;
  const header = ["NAME", "VERSION", "REPOSITORY", "STATUS"];
  const rows = [header, ...result.rows.map((row) => [row.name, row.version, row.repository, row.status])];
  const widths = header.map((_value, column) => Math.max(...rows.map((row) => displayWidth(row[column] ?? ""))));
  const cappedWidths = widths.map((width) => maxColumnWidth === 0 ? width : Math.min(width, maxColumnWidth));
  const output = rows.map((row) => row.map((value, column) => {
    const width = cappedWidths[column] ?? 0;
    const display = resizeCell(value, width);
    return display + " ".repeat(Math.max(0, width - displayWidth(display)));
  }).join("\t"));
  return `${output.join("\n")}\n\n${result.warnings.join("")}`;
}

function dependencyStatus(chartPath: string, chart: HelmChart, dependency: ChartDependency): ChartDependencyStatus {
  const archiveNames = chartArchiveNames(chart, dependency.name);
  let archiveName: string | undefined;
  if (archiveNames.length > 1) {
    const strictMatches = archiveNames.filter((name) => isStrictSemVerV2(archiveVersion(name, dependency.name)));
    if (strictMatches.length > 1) return "too many matches";
    if (strictMatches.length === 1) archiveName = strictMatches[0];
  } else if (archiveNames.length === 1) {
    archiveName = archiveNames[0];
  }

  if (archiveName !== undefined) {
    const archiveSuffix = path.join("charts", archiveName);
    const archiveChart = chart.dependencies.find((child) => child.path.split(path.sep).slice(-2).join(path.sep) === archiveSuffix);
    if (!archiveChart) {
      const archivePath = path.join(chartPath, "charts", archiveName);
      return archivePath.endsWith(".tgz") ? "corrupt" : "missing";
    }
    return dependencyChartStatus(archiveChart, dependency, "ok");
  }

  const unpackedChart = chart.dependencies.find((child) =>
    !isArchiveDependency(chart, child) && child.metadata.name === dependency.name,
  );
  if (!unpackedChart) return "missing";
  return dependencyChartStatus(unpackedChart, dependency, "unpacked");
}

function isArchiveDependency(chart: HelmChart, dependency: HelmChart): boolean {
  const name = path.basename(dependency.path);
  return name.endsWith(".tgz") && chart.raw.has(`charts/${name}`);
}

function dependencyChartStatus(
  actual: HelmChart,
  declaration: ChartDependency,
  success: "ok" | "unpacked",
): ChartDependencyStatus {
  if (actual.metadata.name !== declaration.name) return "misnamed";
  if (actual.metadata.version === declaration.version) return success;
  if (semver.validRange(declaration.version) === null || parseHelmVersion(actual.metadata.version) === undefined) {
    return "invalid version";
  }
  const actualVersion = parseHelmVersion(actual.metadata.version);
  if (actualVersion === undefined) return "invalid version";
  return semver.satisfies(actualVersion, declaration.version) ? success : "wrong version";
}

function chartArchiveNames(chart: HelmChart, dependencyName: string): string[] {
  const prefix = `charts/${dependencyName}-`;
  return [...chart.raw.keys()]
    .filter((name) => name.startsWith(prefix) && !name.slice("charts/".length).includes("/") && name.endsWith(".tgz"))
    .map((name) => name.slice("charts/".length))
    .sort(compareUtf8);
}

function archiveVersion(archiveName: string, dependencyName: string): string {
  return archiveName.slice(dependencyName.length + 1, -".tgz".length);
}

async function findUndeclaredChartWarnings(
  chartPath: string,
  chart: HelmChart,
  declarations: readonly ChartDependency[],
): Promise<string[]> {
  const rootStats = await stat(chartPath);
  if (!rootStats.isDirectory()) return [];

  const candidates = new Map<string, "directory" | "archive">();
  for (const name of chart.raw.keys()) {
    if (!name.startsWith("charts/")) continue;
    const childPath = name.slice("charts/".length);
    const slash = childPath.indexOf("/");
    if (slash >= 0) candidates.set(childPath.slice(0, slash), "directory");
    else if (childPath.endsWith(".tgz")) candidates.set(childPath, "archive");
  }

  const declaredNames = new Set(declarations.map((dependency) => dependency.name));
  const warnings: string[] = [];
  for (const [name, kind] of [...candidates].sort(([left], [right]) => compareUtf8(left, right))) {
    const childPath = path.join(chart.path, "charts", name);
    const displayPath = path.join(chartPath, "charts", name);
    let childChart: HelmChart | undefined;
    try {
      const entryStats = await lstat(childPath);
      if (kind === "directory" && !entryStats.isDirectory() || kind === "archive" && !entryStats.isFile()) continue;
      childChart = chart.dependencies.find((dependency) => dependency.path === childPath);
      if (!childChart) childChart = await loadChart(childPath);
    } catch {
      warnings.push(`WARNING: ${JSON.stringify(displayPath)} is not a chart.\n`);
      continue;
    }
    if (!declaredNames.has(childChart.metadata.name)) warnings.push(`WARNING: ${JSON.stringify(displayPath)} is not in Chart.yaml.\n`);
  }
  return warnings;
}

function displayWidth(value: string): number {
  return Array.from(value).length;
}

function resizeCell(value: string, width: number): string {
  if (displayWidth(value) <= width) return value;
  const characters = Array.from(value);
  const prefixWidth = Math.max(0, width - 3);
  return `${characters.slice(0, prefixWidth).join("")}...`;
}
