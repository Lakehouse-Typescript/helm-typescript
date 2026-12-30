import { RE2JS } from "re2js";
import { getIndexCachePath } from "../charts/chart-downloader.js";
import { errorMessage } from "../compat/go-errors.js";
import { encodeGoJson } from "../compat/encoding/go-json.js";
import { joinGoPath } from "../compat/go-path.js";
import { compareVersions, parseConstraint, satisfiesConstraint, tryParseVersion, type VersionConstraint } from "../compat/go-semver.js";
import { lowerGoUnicode17 } from "../compat/go-unicode.js";
import { formatHelmLog } from "../helm-log.js";
import { listChartRepositories, type RepositoryOperationOptions } from "./repositories.js";
import { loadRepositoryIndex, type ChartVersion, type RepositoryIndex } from "./repository-index.js";
import { compareUtf8 } from "../string-order.js";
import { formatTable } from "../cli/table.js";
import { stringifyYaml } from "../yaml.js";

/** A match with this many separators before it, or more, does not count. */
const scoreLimit = 25;

export interface ChartRepositorySearchResult {
  readonly name: string;
  /** Lower is better: 0 is a match in the chart name. */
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

interface SearchableChart {
  readonly name: string;
  readonly chart: ChartVersion;
  readonly text: string;
}

export async function searchChartRepositories(
  terms: readonly string[] = [],
  options: SearchChartRepositoriesOptions = {},
): Promise<readonly ChartRepositorySearchResult[]> {
  const charts = await loadSearchableCharts(options);
  const findScore = terms.length === 0 ? () => 0 : createMatcher(terms.join(" "), options.regexp ?? false);
  const matches = charts.flatMap(({ name, chart, text }) => {
    const score = findScore(text);
    const version = tryParseVersion(chart.version);
    return score === undefined || score >= scoreLimit || version === undefined ? [] : [{ name, score, chart, version }];
  });
  matches.sort((left, right) =>
    left.score - right.score || compareUtf8(left.name, right.name) || compareVersions(right.version, left.version));

  const constraint = parseSearchConstraint(options.version || (options.devel ? ">0.0.0-0" : ">0.0.0"));
  const foundNames = new Set<string>();
  const results: ChartRepositorySearchResult[] = [];
  for (const { name, score, chart, version } of matches) {
    if (!options.versions && foundNames.has(name) || !satisfiesConstraint(version, constraint)) continue;
    foundNames.add(name);
    results.push({ name, score, chart: { version: chart.version, appVersion: chart.appVersion ?? "", description: chart.description ?? "" } });
  }
  return results;
}

async function loadSearchableCharts(options: SearchChartRepositoriesOptions): Promise<readonly SearchableChart[]> {
  const repositories = await listChartRepositories(options);
  if (repositories.length === 0) throw new Error("no repositories configured");
  const charts = new Map<string, SearchableChart>();
  for (const { name: repositoryName } of repositories) {
    let index: RepositoryIndex;
    try {
      index = await loadRepositoryIndex(getIndexCachePath(repositoryName, options.repositoryCache), options.onWarning);
    } catch (error) {
      options.onWarning?.(formatHelmLog("WARN", "repo is corrupt or missing", [["repo", repositoryName], ["error", errorMessage(error)]]));
      continue;
    }
    for (const [indexName, versions] of Object.entries(index.entries)) {
      const name = joinGoPath(repositoryName, indexName);
      // Of entries with the same version, Helm only keeps the last one.
      for (const chart of versions) charts.set(`${name}$$${chart.version}`, { name, chart, text: getSearchText(repositoryName, chart) });
    }
  }
  return [...charts.values()];
}

function parseSearchConstraint(text: string): VersionConstraint {
  try {
    return parseConstraint(text);
  } catch (error) {
    throw new Error(`an invalid version/constraint format: ${errorMessage(error)}`, { cause: error });
  }
}

function getSearchText(repositoryName: string, { name, description = "", keywords }: ChartVersion): string {
  return [name, `${repositoryName}/${name}`, description, (keywords ?? []).join(" ")].join("\v");
}

/** Returns a function that gives the number of the first field that matches, or undefined without a match. */
function createMatcher(term: string, isRegexp: boolean): (text: string) => number | undefined {
  const getScore = (text: string, position: number): number => text.slice(0, position).split("\v").length - 1;
  if (isRegexp) {
    const pattern = RE2JS.compile(term);
    return (text) => {
      const matcher = pattern.matcher(text);
      return matcher.find() ? getScore(text, matcher.start()) : undefined;
    };
  }
  const lowerTerm = lowerGoUnicode17(term);
  return (text) => {
    const lowerText = lowerGoUnicode17(text);
    const position = lowerText.indexOf(lowerTerm);
    return position < 0 ? undefined : getScore(lowerText, position);
  };
}

export function formatChartRepositorySearchResults(
  results: readonly ChartRepositorySearchResult[],
  options: FormatChartRepositorySearchOptions = {},
): string {
  if (results.length === 0 && options.failOnNoResult) throw new Error("no results found");
  const rows = results.map(({ name, chart }) => ({ name, version: chart.version, app_version: chart.appVersion, description: chart.description }));
  if (options.output === "json") return `${encodeGoJson(rows)}\n`;
  if (options.output === "yaml") return stringifyYaml(rows);
  if (rows.length === 0) return "No results found\n";
  return formatTable(
    [["NAME", "CHART VERSION", "APP VERSION", "DESCRIPTION"], ...rows.map((row) => Object.values(row))],
    { maxColumnWidth: options.maxColumnWidth ?? 50 },
  );
}
