import { satisfiesHelmVersion, validHelmConstraint } from "./helm-constraints.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { RE2JS } from "re2js";
import semver from "semver";
import { parseHelmVersion } from "./helm-version.js";
import { lowerGoUnicode17 } from "./go-unicode.js";
import { stringify as stringifyYaml } from "yaml";
import {
  defaultRepositoryCachePath,
  readChartRepositories,
  loadRepositoryIndexFile,
  type RepositoryOperationOptions,
} from "./repositories.js";

export interface ChartRepositorySearchResult {
  readonly name: string;
  readonly score: number;
  readonly chart: {
    readonly version: string;
    readonly appVersion: string;
    readonly description: string;
  };
}

export interface SearchChartRepositoriesOptions extends RepositoryOperationOptions {
  readonly regexp?: boolean;
  readonly versions?: boolean;
  readonly devel?: boolean;
  readonly version?: string;
  readonly maxColumnWidth?: number;
  readonly failOnNoResult?: boolean;
}

export interface FormatChartRepositorySearchOptions {
  readonly output?: "table" | "json" | "yaml";
  readonly maxColumnWidth?: number;
  readonly failOnNoResult?: boolean;
}

export async function searchChartRepositories(
  terms: readonly string[] = [],
  options: SearchChartRepositoriesOptions = {},
): Promise<readonly ChartRepositorySearchResult[]> {
  const repositories = await readChartRepositories({
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
  });
  if (repositories.length === 0) throw new Error("no repositories configured");

  const cacheDirectory = path.resolve(options.repositoryCache ?? defaultRepositoryCachePath());
  const loadedIndexes: Array<{
    readonly repositoryName: string;
    readonly entries: Awaited<ReturnType<typeof loadRepositoryIndexFile>>["entries"];
  }> = [];
  for (const repository of repositories) {
    const indexPath = path.join(cacheDirectory, `${repository.name}-index.yaml`);
    let index;
    try {
      index = await loadRepositoryIndexFile(await readFile(indexPath, "utf8"), indexPath, {
        ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.onWarning?.(`repo is corrupt or missing ${JSON.stringify(repository.name)}: ${message}\n`);
      continue;
    }
    loadedIndexes.push({ repositoryName: repository.name, entries: index.entries });
  }

  const term = terms.join(" ");
  const matcher = options.regexp && terms.length > 0 ? RE2JS.compile(term) : undefined;
  const literalTerm = options.regexp ? undefined : lowerGoUnicode17(term);
  const candidates: ChartRepositorySearchResult[] = [];
  for (const { repositoryName, entries } of loadedIndexes) {
    for (const [chartName, rawEntries] of Object.entries(entries)) {
      const versions = rawEntries.filter((entry) => typeof entry.name === "string" && typeof entry.version === "string" && parseHelmVersion(entry.version) !== undefined)
        .slice()
        .sort((left, right) => semver.rcompare(parseHelmVersion(String(left.version)) ?? "0.0.0", parseHelmVersion(String(right.version)) ?? "0.0.0"));
      for (const entry of versions) {
        const fullName = `${repositoryName}/${chartName}`;
        const description = typeof entry.description === "string" ? entry.description : "";
        const keywords = Array.isArray(entry.keywords) ? entry.keywords.filter((keyword): keyword is string => typeof keyword === "string") : [];
        const searchable = `${chartName}\v${fullName}\v${description}\v${keywords.join(" ")}`;
        const score = searchScore(searchable, terms, matcher, literalTerm);
        if (score === undefined || score >= 25) continue;
        candidates.push({
          name: fullName,
          score,
          chart: {
            version: String(entry.version),
            appVersion: typeof entry.appVersion === "string" ? entry.appVersion : "",
            description,
          },
        });
      }
    }
  }

  candidates.sort(compareSearchResults);
  const versionConstraint = options.version !== undefined && options.version !== ""
    ? options.version
    : options.devel
      ? ">0.0.0-0"
      : ">0.0.0";
  const validConstraint = versionConstraint;
  if (!validHelmConstraint(validConstraint)) throw new Error(`an invalid version/constraint format: ${versionConstraint}`);
  const foundNames = new Set<string>();
  const results = candidates.filter((result) => {
    if (!matchesHelmConstraint(result.chart.version, validConstraint)) return false;
    if (options.versions) return true;
    if (foundNames.has(result.name)) return false;
    foundNames.add(result.name);
    return true;
  });
  return results;
}

export function formatChartRepositorySearchResults(
  results: readonly ChartRepositorySearchResult[],
  options: FormatChartRepositorySearchOptions = {},
): string {
  const output = options.output ?? "table";
  if (results.length === 0 && options.failOnNoResult) throw new Error("no results found");
  if (output === "json") {
    const encoded = JSON.stringify(results.map(({ name, chart }) => ({
      name,
      version: chart.version,
      app_version: chart.appVersion,
      description: chart.description,
    })));
    return `${encoded}\n`;
  }
  if (output === "yaml") {
    return `${stringifyYaml(results.map(({ name, chart }) => ({
      name,
      version: chart.version,
      app_version: chart.appVersion,
      description: chart.description,
    })), { indentSeq: false, sortMapEntries: true })}`;
  }
  if (results.length === 0) return "No results found\n";

  const maximumWidth = options.maxColumnWidth ?? 50;
  const headers = ["NAME", "CHART VERSION", "APP VERSION", "DESCRIPTION"];
  const rows = results.map(({ name, chart }) => [name, chart.version, chart.appVersion, chart.description]);
  const widths = headers.map((header, index) => Math.min(maximumWidth, Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length))));
  const formatRow = (row: readonly string[]): string => row.map((value, index) => truncate(value, widths[index] ?? maximumWidth).padEnd(widths[index] ?? maximumWidth)).join("\t");
  return `${formatRow(headers)}\n${rows.map(formatRow).join("\n")}\n`;
}

function searchScore(
  source: string,
  terms: readonly string[],
  matcher: RE2JS | undefined,
  literalTerm: string | undefined,
): number | undefined {
  if (terms.length === 0) return 0;
  let matchIndex: number;
  if (matcher !== undefined) {
    const match = matcher.matcher(source);
    matchIndex = match.find() ? match.start() : -1;
  } else {
    matchIndex = lowerGoUnicode17(source).indexOf(literalTerm ?? "");
  }
  if (matchIndex < 0) return undefined;
  let score = 0;
  for (let index = 0; index < matchIndex; index += 1) if (source[index] === "\v") score += 1;
  return score;
}

function compareSearchResults(left: ChartRepositorySearchResult, right: ChartRepositorySearchResult): number {
  if (left.score !== right.score) return left.score - right.score;
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  const leftVersion = parseHelmVersion(left.chart.version);
  const rightVersion = parseHelmVersion(right.chart.version);
  if (leftVersion === undefined) return rightVersion === undefined ? 0 : 1;
  if (rightVersion === undefined) return -1;
  return semver.rcompare(leftVersion, rightVersion);
}

function matchesHelmConstraint(version: string, constraint: string): boolean {
  const normalizedVersion = parseHelmVersion(version);
  return normalizedVersion !== undefined && satisfiesHelmVersion(normalizedVersion, constraint);
}

function truncate(value: string, width: number): string {
  if (value.length <= width) return value;
  if (width < 4) return value.slice(0, width);
  return `${value.slice(0, width - 3)}...`;
}
