import path from "node:path";
import { stringify as stringifyYaml } from "yaml";

export const defaultChartHubEndpoint = "https://hub.helm.sh";
const searchPath = "api/chartsvc/v1/charts/search";

export interface ChartHubSearchResult {
  readonly url: string;
  readonly version: string;
  readonly appVersion: string;
  readonly description: string;
  readonly repository: {
    readonly url: string;
    readonly name: string;
  };
}

export interface SearchChartHubOptions {
  readonly endpoint?: string;
}

export interface FormatChartHubSearchOptions {
  readonly output?: "table" | "json" | "yaml";
  readonly maxColumnWidth?: number;
  readonly listRepoUrl?: boolean;
  readonly failOnNoResult?: boolean;
}

export async function searchChartHub(
  terms: readonly string[] = [],
  options: SearchChartHubOptions = {},
): Promise<readonly ChartHubSearchResult[]> {
  const endpoint = options.endpoint ?? defaultChartHubEndpoint;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw new Error(`unable to create connection to ${JSON.stringify(endpoint)}: invalid URL`, { cause: error });
  }
  if (url.hostname === "") throw new Error(`unable to create connection to ${JSON.stringify(endpoint)}: no hostname provided`);

  url.pathname = path.posix.join(url.pathname, searchPath);
  url.search = new URLSearchParams({ q: terms.join(" ") }).toString();

  let response: Response;
  try {
    response = await fetch(url, { headers: { "user-agent": "Helm/4.3" } });
  } catch (error) {
    throw new Error(`unable to perform search against ${JSON.stringify(endpoint)}`, { cause: error });
  }
  if (response.status !== 200) throw new Error(`unable to perform search against ${JSON.stringify(endpoint)}`);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return [];
  }

  const responseData = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  return responseData.map((item) => mapHubSearchResult(item, endpoint));
}

export function formatChartHubSearchResults(
  results: readonly ChartHubSearchResult[],
  options: FormatChartHubSearchOptions = {},
): string {
  const output = options.output ?? "table";
  const rows = results.map(({ url, version, appVersion, description, repository }) => ({
    url,
    version,
    app_version: appVersion,
    description,
    repository: { url: repository.url, name: repository.name },
  }));
  if (results.length === 0 && options.failOnNoResult) throw new Error("no results found");
  if (output === "json") return `${encodeHubJson(rows)}\n`;
  if (output === "yaml") return stringifyYaml(rows, { indentSeq: false });
  if (results.length === 0) return "No results found\n";

  const maximumWidth = options.maxColumnWidth ?? 50;
  if (!Number.isSafeInteger(maximumWidth) || maximumWidth < 0) throw new Error("maximum column width must be a non-negative integer");
  const headers = options.listRepoUrl
    ? ["URL", "CHART VERSION", "APP VERSION", "DESCRIPTION", "REPO URL"]
    : ["URL", "CHART VERSION", "APP VERSION", "DESCRIPTION"];
  const tableRows = results.map(({ url, version, appVersion, description, repository }) => options.listRepoUrl
    ? [url, version, appVersion, description, repository.url]
    : [url, version, appVersion, description]);
  const widths = headers.map((header, index) => Math.min(maximumWidth, Math.max(header.length, ...tableRows.map((row) => (row[index] ?? "").length))));
  const formatRow = (row: readonly string[]): string => row
    .map((value, index) => truncate(value, widths[index] ?? maximumWidth).padEnd(widths[index] ?? maximumWidth))
    .join("\t");
  return `${formatRow(headers)}\n${tableRows.map(formatRow).join("\n")}\n`;
}

function mapHubSearchResult(value: unknown, endpoint: string): ChartHubSearchResult {
  const result = isRecord(value) ? value : {};
  const artifactHub = isRecord(result.artifactHub) ? result.artifactHub : {};
  const attributes = isRecord(result.attributes) ? result.attributes : {};
  const repository = isRecord(attributes.repo) ? attributes.repo : {};
  const relationships = isRecord(result.relationships) ? result.relationships : {};
  const latestChartVersion = isRecord(relationships.latestChartVersion) ? relationships.latestChartVersion : {};
  const chartVersion = isRecord(latestChartVersion.data) ? latestChartVersion.data : {};
  const id = typeof result.id === "string" ? result.id : "";
  const packageUrl = typeof artifactHub.packageUrl === "string" ? artifactHub.packageUrl : "";
  return {
    url: packageUrl || `${endpoint}/charts/${id}`,
    version: typeof chartVersion.version === "string" ? chartVersion.version : "",
    appVersion: typeof chartVersion.app_version === "string" ? chartVersion.app_version : "",
    description: typeof attributes.description === "string" ? attributes.description : "",
    repository: {
      url: typeof repository.url === "string" ? repository.url : "",
      name: typeof repository.name === "string" ? repository.name : "",
    },
  };
}

function truncate(value: string, width: number): string {
  if (value.length <= width) return value;
  if (width < 4) return value.slice(0, width);
  return `${value.slice(0, width - 3)}...`;
}

function encodeHubJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
