import { bytesToGoString } from "../compat/go-string.js";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { goChartMetadata } from "../charts/chart-metadata.js";
import { loadChart, metadataType, validateChartMetadata, type ChartMetadata } from "../charts/chart.js";
import { decodeHelmYaml, decodeJsonValue, goAny, goBool, goString, goStringList, goStringMap, goTime, type GoStructType } from "../compat/encoding/go-decode.js";
import { errorMessage, readFile } from "../compat/go-errors.js";
import { encodeGoJson } from "../compat/encoding/go-json.js";
import { compareVersions, parseConstraint, satisfiesConstraint, tryParseVersion, type Version, type VersionConstraint } from "../compat/go-semver.js";
import { sortLikeGo } from "../compat/go-sort.js";
import { formatGoLocalTime, formatGoTime } from "../compat/time/go-timestamp.js";
import { joinGoUrl } from "../compat/encoding/go-url.js";
import { formatHelmLog } from "../helm-log.js";
import { compareUtf8 } from "../string-order.js";
import { stringifyYaml } from "../yaml.js";

const maxIndexEntries = 100_000;
const zeroTime = "0001-01-01T00:00:00Z";

/** One version of a chart in a repository index. */
export interface ChartVersion extends ChartMetadata {
  urls?: readonly string[];
  created?: string;
  removed?: boolean;
  digest?: string;
  checksum?: string;
  engine?: string;
  tillerVersion?: string;
  url?: string;
}

export interface RepositoryIndex {
  apiVersion: string;
  generated: string;
  /** All versions of each chart, the newest first. */
  entries: Record<string, ChartVersion[]>;
}

type WarningHandler = ((message: string) => void) | undefined;

const chartVersionType: GoStructType = {
  kind: "struct",
  name: "ChartVersion",
  type: "repo.ChartVersion",
  embedded: metadataType,
  fields: {
    urls: goStringList, created: goTime, removed: goBool, digest: goString,
    checksum: goString, engine: goString, tillerVersion: goString, url: goString,
  },
};

const indexType: GoStructType = {
  kind: "struct",
  name: "IndexFile",
  type: "repo.IndexFile",
  fields: {
    serverInfo: { kind: "map", element: goAny, name: "map[string]interface {}" },
    apiVersion: goString,
    generated: goTime,
    entries: {
      kind: "map",
      name: "map[string]repo.ChartVersions",
      element: { kind: "list", name: "repo.ChartVersions", element: chartVersionType },
    },
    publicKeys: goStringList,
    annotations: goStringMap,
  },
};

export async function loadRepositoryIndex(filePath: string, onWarning?: WarningHandler): Promise<RepositoryIndex> {
  const source = await readFile(filePath);
  try {
    return parseRepositoryIndex(source, filePath, onWarning);
  } catch (error) {
    throw new Error(`error loading ${filePath}: ${errorMessage(error)}`, { cause: error });
  }
}

/** Reads an index and leaves out invalid charts with a warning. The name is only for those warnings. */
export function parseRepositoryIndex(source: Buffer, sourceName: string, onWarning?: WarningHandler): RepositoryIndex {
  if (source.length === 0) throw new Error("empty index.yaml file");
  const decoded = decodeIndex(bytesToGoString(source)) as Partial<RepositoryIndex>;
  const entries = decoded.entries ?? {};

  const count = Object.values(entries).reduce((total, versions) => total + (versions?.length ?? 0), 0);
  if (count > maxIndexEntries) {
    throw new Error(`repository index from ${sourceName} contains ${count} chart entries, exceeding the maximum of ${maxIndexEntries}`);
  }
  const index: RepositoryIndex = { apiVersion: decoded.apiVersion ?? "", generated: decoded.generated ?? zeroTime, entries: {} };
  for (const [name, versions] of Object.entries(entries)) {
    setVersions(index, name, selectValidVersions(name, versions ?? [], sourceName, onWarning));
  }
  sortRepositoryIndex(index);
  if (index.apiVersion === "") throw new Error("no API version specified");
  return index;
}

function decodeIndex(source: string): unknown {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    return decodeHelmYaml(source, indexType, { strict: true }) ?? {};
  }
  return decodeJsonValue(json, indexType) ?? {};
}

function selectValidVersions(name: string, versions: readonly (ChartVersion | null)[], source: string, onWarning: WarningHandler): ChartVersion[] {
  const valid: ChartVersion[] = [];
  // Helm goes backwards, which shows in the order of the warnings.
  for (const version of [...versions].reverse()) {
    if (version === null) {
      onWarning?.(formatHelmLog("WARN", "skipping loading invalid entry for chart: empty entry", [["name", name], ["source", source]]));
      continue;
    }
    version.apiVersion ||= "v1";
    const problem = findProblem(version);
    if (problem === undefined) valid.push(version);
    else {
      onWarning?.(formatHelmLog("WARN", "skipping loading invalid entry for chart", [
        ["name", name], ["version", version.version ?? ""], ["source", source], ["error", `validation: ${problem}`],
      ]));
    }
  }
  return valid.reverse();
}

function findProblem(version: ChartVersion): string | undefined {
  try {
    validateChartMetadata(version);
    return undefined;
  } catch (error) {
    const message = errorMessage(error);
    // Some repositories remove the alias, which leaves dependencies with the same name.
    return message.startsWith("more than one dependency with name or alias") ? undefined : message;
  }
}

export function createRepositoryIndex(): RepositoryIndex {
  return { apiVersion: "v1", generated: formatGoLocalTime(new Date()), entries: {} };
}

export function getChartVersions(index: RepositoryIndex, name: string): readonly ChartVersion[] | undefined {
  return Object.hasOwn(index.entries, name) ? index.entries[name] : undefined;
}

function setVersions(index: RepositoryIndex, name: string, versions: ChartVersion[]): void {
  Object.defineProperty(index.entries, name, { value: versions, writable: true, enumerable: true, configurable: true });
}

function addVersion(index: RepositoryIndex, version: ChartVersion): void {
  setVersions(index, version.name, [...getChartVersions(index, version.name) ?? [], version]);
}

/** Finds a version of a chart. Without a constraint that is the newest one that is not a prerelease. */
export function findChartVersion(index: RepositoryIndex, name: string, constraintText: string, onWarning?: WarningHandler): ChartVersion {
  const versions = getChartVersions(index, name);
  if (!versions) throw new Error("no chart name found");
  if (versions.length === 0) throw new Error("no chart version found");
  const constraint = parseConstraint(constraintText === "" ? "*" : constraintText);
  const found = constraintText === "" ? undefined : versions.find(({ version }) => version === constraintText);
  if (found) return found;

  const match = versions.find((version) => satisfies(version, constraint));
  if (!match) throw new Error(`no chart version found for ${name}-${constraintText}`);
  if (constraintText !== "" && !isVersionRange(constraintText)) {
    onWarning?.(formatHelmLog("WARN", "unable to find exact version requested; falling back to closest available version", [
      ["chart", name], ["requested", constraintText], ["selected", match.version],
    ]));
  }
  return match;
}

function satisfies(chart: ChartVersion, constraint: VersionConstraint): boolean {
  const version = readVersion(chart);
  return version !== undefined && satisfiesConstraint(version, constraint);
}

/** Whether a text is a constraint such as "^1" or "1.x", and not the version "1.10.0". */
function isVersionRange(text: string): boolean {
  return /[\^~<>=!*]|\|\|| - /u.test(text) || /^[^-+]*[xX]/u.test(text);
}

const parsedVersions = new WeakMap<ChartVersion, Version | undefined>();

function readVersion(chart: ChartVersion): Version | undefined {
  if (!parsedVersions.has(chart)) parsedVersions.set(chart, tryParseVersion(chart.version));
  return parsedVersions.get(chart);
}

export function sortRepositoryIndex(index: RepositoryIndex): void {
  for (const versions of Object.values(index.entries)) {
    sortLikeGo(versions, (left, right) => {
      const leftVersion = readVersion(left);
      const rightVersion = readVersion(right);
      return !rightVersion || leftVersion !== undefined && compareVersions(leftVersion, rightVersion) > 0;
    });
  }
}

/** Adds the charts of another index, except for versions that are there already. */
export function mergeRepositoryIndex(index: RepositoryIndex, other: RepositoryIndex, onWarning?: WarningHandler): void {
  for (const versions of Object.values(other.entries)) {
    for (const version of versions) if (!hasVersion(index, version, onWarning)) addVersion(index, version);
  }
}

function hasVersion(index: RepositoryIndex, { name, version }: ChartVersion, onWarning: WarningHandler): boolean {
  try {
    findChartVersion(index, name, version, onWarning);
    return true;
  } catch {
    return false;
  }
}

/** Builds an index of the chart archives in a directory and in the directories right below it. */
export async function indexDirectory(directory: string, url: string): Promise<RepositoryIndex> {
  const index = createRepositoryIndex();
  for (const relativePath of await findChartArchives(directory)) {
    const archivePath = path.join(directory, relativePath);
    let metadata: ChartMetadata;
    try {
      ({ metadata } = await loadChart(archivePath, { anyApiVersion: true, onWarning: () => undefined }));
    } catch {
      continue;
    }
    const parentUrl = joinGoUrl(url, path.posix.dirname(relativePath).replace(/^\.$/u, ""));
    const fileName = path.basename(relativePath);
    addVersion(index, {
      ...metadata,
      urls: [parentUrl === "" ? fileName : joinGoUrl(parentUrl, fileName)],
      created: formatGoLocalTime(new Date()),
      digest: createHash("sha256").update(await readFile(archivePath)).digest("hex"),
    });
  }
  return index;
}

async function findChartArchives(directory: string): Promise<string[]> {
  const list = async (name: string): Promise<string[]> => {
    try {
      return (await readdir(path.join(directory, name))).sort(compareUtf8).map((entry) => path.join(name, entry));
    } catch {
      return [];
    }
  };
  const names = await list("");
  const nested: string[] = [];
  for (const name of names) nested.push(...await list(name));
  return [...names, ...nested].filter((name) => name.endsWith(".tgz"));
}

export function formatRepositoryIndex(index: RepositoryIndex, format: "json" | "yaml"): string {
  const entries = Object.entries(index.entries).sort(([left], [right]) => compareUtf8(left, right));
  const document = {
    apiVersion: index.apiVersion,
    generated: formatGoTime(index.generated),
    entries: Object.fromEntries(entries.map(([name, versions]) => [name, versions.map(goChartVersion)])),
  };
  return format === "json" ? encodeGoJson(document, 2) : stringifyYaml(document);
}

/** A chart version as Helm writes it, with the fields in Helm's order. */
function goChartVersion(version: ChartVersion): Record<string, unknown> {
  const { urls, created, removed, digest, checksum, engine, tillerVersion, url } = version;
  const optional = { removed, digest, checksum, engine, tillerVersion, url };
  return {
    ...goChartMetadata(version),
    urls: urls ?? null,
    created: formatGoTime(created ?? zeroTime),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value)),
  };
}
