import { bytesToGoString } from "../compat/go-string.js";
import { isRecord } from "../record.js";
import { lstat, open, readFile, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readChartArchive, type ArchiveBudget } from "./archive.js";
import { detectContentType } from "../network/content-type.js";
import { decodeHelmYaml, goAnyList, goBool, goString, goStringList, goStringMap, goTime, type GoStructType, type GoType } from "../compat/encoding/go-decode.js";
import { sanitizeGoUnicode17 } from "../compat/go-unicode.js";
import { goBaseName } from "../compat/go-path.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatHelmLog } from "../helm-log.js";
import { tryParseVersion } from "../compat/go-semver.js";
import { isIgnored, parseIgnoreRules } from "./ignore.js";
import { compareUtf8 } from "../string-order.js";
import { parseHelmValues, type Values } from "../yaml.js";

export const MAX_CHART_BYTES = 300 * 1024 * 1024;
export const MAX_CHART_FILES = 50_000;

export interface ChartMaintainer {
  name?: string;
  email?: string;
  url?: string;
}

export interface ChartDependency {
  name: string;
  version: string;
  repository?: string;
  condition?: string;
  tags?: string[];
  enabled?: boolean;
  "import-values"?: unknown[];
  alias?: string;
}

export interface ChartMetadata {
  apiVersion: string;
  name: string;
  version: string;
  home?: string;
  sources?: string[];
  description?: string;
  keywords?: string[];
  maintainers?: ChartMaintainer[];
  icon?: string;
  condition?: string;
  tags?: string;
  appVersion?: string;
  deprecated?: boolean;
  annotations?: Record<string, string>;
  kubeVersion?: string;
  dependencies?: ChartDependency[];
  type?: "application" | "library";
  [key: string]: unknown;
}

export interface ChartFile {
  readonly name: string;
  readonly data: Buffer;
  readonly modTime?: Date;
  readonly modTimeNanoseconds?: bigint;
}

export interface ChartLockDependency {
  readonly name: string;
  readonly version: string;
  readonly repository: string;
  readonly condition: string;
  readonly tags: readonly string[];
  readonly enabled: boolean;
  readonly "import-values": readonly unknown[];
  readonly alias: string;
}

export interface ChartLock {
  readonly generated: string;
  readonly digest: string;
  readonly dependencies: readonly (ChartLockDependency | null)[];
}

export interface HelmChart {
  readonly path: string;
  readonly metadata: ChartMetadata;
  readonly lock?: ChartLock;
  readonly values: Values;
  readonly dependencies: readonly HelmChart[];
  readonly templates: readonly ChartFile[];
  readonly files: readonly ChartFile[];
  readonly raw: ReadonlyMap<string, Buffer>;
  readonly rawModTimes?: ReadonlyMap<string, Date>;
  readonly rawModTimesNanoseconds?: ReadonlyMap<string, bigint>;
}

export interface LoadChartOptions {
  /** The limit for all files together. The default is `MAX_CHART_BYTES`. */
  readonly maxBytes?: number;
  /** The limit for the number of files. The default is `MAX_CHART_FILES`. */
  readonly maxFiles?: number;
  readonly validateMetadata?: boolean;
  /**
   * Also load charts whose apiVersion Helm does not know. Commands that only read a chart, such as
   * `helm show`, accept them; commands that install or package a chart do not.
   */
  readonly anyApiVersion?: boolean;
  readonly onWarning?: (message: string) => void;
}

const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);

interface ChartFiles {
  readonly raw: Map<string, Buffer>;
  readonly modTimes: Map<string, Date>;
  readonly modTimesNanoseconds: Map<string, bigint>;
}

interface LoadContext {
  readonly budget: ArchiveBudget;
  readonly validateMetadata: boolean;
  /** v3 charts have no requirements.yaml: Helm treats it as an ordinary file there. */
  readonly defaultApiVersion: "v1" | "v3";
  readonly onWarning: (message: string) => void;
}

function createLoader(options: LoadChartOptions) {
  const maxBytes = options.maxBytes ?? MAX_CHART_BYTES;
  const maxEntries = options.maxFiles ?? MAX_CHART_FILES;
  const onWarning = options.onWarning ?? ((message: string) => process.stderr.write(message));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be a positive safe integer");
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error("maxFiles must be a positive safe integer");
  const budget: ArchiveBudget = { maxBytes, maxEntries, bytesRead: 0, entriesRead: 0 };
  const context = (apiVersion: string): LoadContext => ({
    budget,
    validateMetadata: options.validateMetadata ?? true,
    defaultApiVersion: apiVersion === "v3" && !options.anyApiVersion ? "v3" : "v1",
    onWarning,
  });
  return { budget, onWarning, context };
}

/** Loads a chart directory or archive the way Helm does, and reports problems with Helm's wording. */
export async function loadChart(chartPath: string, options: LoadChartOptions = {}): Promise<HelmChart> {
  const root = path.resolve(chartPath);
  const rootStats = await stat(chartPath);

  const { budget, onWarning, context } = createLoader(options);
  if (rootStats.isFile()) {
    await checkArchiveType(chartPath, root);
    let files: ChartFiles;
    try {
      files = await readArchiveFiles(root, budget);
    } catch (error) {
      if (errorText(error) === "gzip: invalid header") {
        throw new Error(`file '${chartPath}' does not appear to be a valid chart file (details: ${errorText(error)})`, { cause: error });
      }
      throw options.anyApiVersion ? error : new Error("unable to load chart archive", { cause: error });
    }
    const chartFile = files.raw.get("Chart.yaml");
    if (!chartFile && !options.anyApiVersion) throw new Error("unable to detect chart version, no Chart.yaml found");
    const apiVersion = chartFile && !options.anyApiVersion ? detectApiVersion(chartFile) : "";
    return assembleChart(root, files, context(apiVersion), 0);
  }
  if (!rootStats.isDirectory()) throw new Error(`chart path ${root} must be a directory or chart archive`);

  let apiVersion = "";
  if (!options.anyApiVersion) {
    const metadataPath = path.join(root, "Chart.yaml");
    let source: Buffer;
    try {
      source = await readFile(metadataPath);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      throw new Error(`unable to detect chart at ${metadataPath}: open ${metadataPath}: no such file or directory`, { cause: error });
    }
    apiVersion = detectApiVersion(source);
  }
  return assembleChart(await realpath(root), await readDirectoryFiles(root, budget, onWarning), context(apiVersion), 0);
}

/** Explains a wrong file, such as a values file that was given in place of a chart. */
async function checkArchiveType(name: string, filePath: string): Promise<void> {
  const file = await open(filePath);
  // Go looks at the whole buffer, so a shorter file ends in zero bytes.
  const start = Buffer.alloc(512);
  try {
    await file.read(start, 0, start.length, 0);
  } finally {
    await file.close();
  }
  if (start[0] === 0x1f && start[1] === 0x8b && start[2] === 0x08) return;
  if (/\.ya?ml$/u.test(name)) throw new Error(`file '${name}' seems to be a YAML file, but expected a gzipped archive`);
  throw new Error(`file '${name}' does not appear to be a gzipped archive; got '${detectContentType(start)}'`);
}

function detectApiVersion(source: Buffer): string {
  const metadata = decodeChartYaml(source, { kind: "struct", name: "chartBase", type: "loader.chartBase", fields: { apiVersion: goString } });
  const apiVersion = String(metadata.apiVersion ?? "");
  if (!["", "v1", "v2", "v3"].includes(apiVersion)) throw new Error("unsupported chart version");
  return apiVersion;
}

async function readArchiveFiles(source: string | Buffer, budget: ArchiveBudget): Promise<ChartFiles> {
  const modTimes = new Map<string, Date>();
  const modTimesNanoseconds = new Map<string, bigint>();
  const raw = await readChartArchive(source, { maxBytes: budget.maxBytes, maxEntries: budget.maxEntries, budget, modTimes, modTimesNanoseconds });
  return { raw, modTimes, modTimesNanoseconds };
}

function chargeFile(budget: ArchiveBudget, name: string, size: number): void {
  budget.entriesRead += 1;
  if (budget.entriesRead > budget.maxEntries) throw new Error(`chart contains more than ${budget.maxEntries} files`);
  budget.bytesRead += size;
  if (budget.bytesRead > budget.maxBytes) {
    throw new Error(`error reading ${name}: chart exceeds maximum decompressed size of ${budget.maxBytes} bytes`);
  }
}

function stripBom(data: Buffer): Buffer {
  return data.subarray(0, 3).equals(utf8Bom) ? data.subarray(3) : data;
}

function chartIgnoreRules(source: string) {
  return [...parseIgnoreRules(source), ...parseIgnoreRules("templates/.?*")];
}

/** Loads a snapshot of chart-relative files, using the same rules as a directory. */
export async function loadChartFiles(
  files: ReadonlyMap<string, Uint8Array | string>,
  options: LoadChartOptions = {},
): Promise<HelmChart> {
  const { budget, context } = createLoader(options);
  const entries = [];
  for (const [name, data] of files) {
    if (typeof name !== "string" || /[\\\0]|^[a-zA-Z]:/u.test(name) || name.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error(`expected a chart-relative file path, got ${JSON.stringify(name)}`);
    }
    if (typeof data !== "string" && !(data instanceof Uint8Array)) throw new TypeError(`expected text or bytes for ${name}`);
    // Sort each path component as a directory entry. For example, a/x precedes a.txt.
    entries.push({ name, data, order: name.replaceAll("/", "\0") });
  }
  const metadata = files.get("Chart.yaml");
  if (metadata === undefined) throw new Error("Chart.yaml file is missing");
  const apiVersion = options.anyApiVersion ? "" : detectApiVersion(Buffer.from(metadata));
  const rules = chartIgnoreRules(Buffer.from(files.get(".helmignore") ?? "").toString("utf8"));
  const raw = new Map<string, Buffer>();
  const directories = new Map<string, boolean>();
  for (const { name, data } of entries.sort((a, b) => compareUtf8(a.order, b.order))) {
    let ignored = false;
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      const directory = name.slice(0, i);
      if (files.has(directory)) throw new Error(`chart path is both a file and a directory: ${directory}`);
      if (!directories.has(directory)) directories.set(directory, isIgnored(directory, true, rules));
      if (directories.get(directory)) ignored = true;
    }
    if (ignored || isIgnored(name, false, rules)) continue;
    chargeFile(budget, name, Buffer.byteLength(data));
    raw.set(name, stripBom(Buffer.from(data)));
  }
  return assembleChart("<memory>", { raw, modTimes: new Map(), modTimesNanoseconds: new Map() }, context(apiVersion), 0);
}

async function readDirectoryFiles(root: string, budget: ArchiveBudget, onWarning: (message: string) => void): Promise<ChartFiles> {
  const files: ChartFiles = { raw: new Map(), modTimes: new Map(), modTimesNanoseconds: new Map() };
  let ignore = "";
  try {
    ignore = await readFile(path.join(root, ".helmignore"), "utf8");
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  const rules = chartIgnoreRules(ignore);

  async function visit(directory: string, parentName: string, ancestors: readonly string[]): Promise<void> {
    const resolved = await realpath(directory);
    if (ancestors.includes(resolved)) throw new Error(`chart contains a symbolic link cycle at ${directory}`);
    const names = await readdir(directory);
    names.sort(compareUtf8);

    for (const entry of names) {
      const filePath = path.join(directory, entry);
      const name = `${parentName}${entry}`;
      let stats = await lstat(filePath, { bigint: true });
      if (stats.isSymbolicLink()) {
        let target: string;
        try {
          target = await realpath(filePath);
        } catch (error) {
          if (!isMissingFile(error)) throw error;
          throw new Error(`error evaluating symlink ${filePath}: lstat ${await firstMissingPath(filePath)}: no such file or directory`, { cause: error });
        }
        onWarning(formatHelmLog("INFO", "found symbolic link in path. Contents of linked file included and used", [["path", filePath], ["resolved", target]]));
        stats = await stat(filePath, { bigint: true });
      }
      if (isIgnored(name, stats.isDirectory(), rules)) continue;
      if (stats.isDirectory()) {
        await visit(filePath, `${name}/`, [...ancestors, resolved]);
        continue;
      }
      if (!stats.isFile()) throw new Error(`cannot load irregular file ${filePath} as it has file mode type bits set`);

      chargeFile(budget, name, Number(stats.size));
      const data = await readFile(filePath);
      files.raw.set(name, stripBom(data));
      files.modTimesNanoseconds.set(name, stats.mtimeNs);
      files.modTimes.set(name, new Date(Number(stats.mtimeNs / 1_000_000n)));
    }
  }

  await visit(root, "", []);
  return files;
}

/** Finds the first part of a broken link's target that does not exist, which is what Go reports. */
async function firstMissingPath(linkPath: string): Promise<string> {
  let current = linkPath;
  for (let links = 0; links < 255; links += 1) {
    const parts = current.split(path.sep);
    let followed = false;
    for (let index = 1; index <= parts.length; index += 1) {
      const prefix = parts.slice(0, index).join(path.sep) || path.sep;
      let stats;
      try {
        stats = await lstat(prefix);
      } catch {
        return prefix;
      }
      if (!stats.isSymbolicLink()) continue;
      current = path.join(path.resolve(path.dirname(prefix), await readlink(prefix)), ...parts.slice(index));
      followed = true;
      break;
    }
    if (!followed) break;
  }
  return current;
}

/** Names the dependencies that Chart.yaml asks for but that are not in the charts directory. */
export function findMissingDependencies(chart: HelmChart): string[] {
  const names = new Set(chart.dependencies.map(({ metadata }) => metadata.name));
  return (chart.metadata.dependencies ?? []).map(({ name }) => name).filter((name) => !names.has(name));
}

/** Rejects a chart whose dependencies were not downloaded. */
export function checkDependencies(chart: HelmChart): void {
  const missing = findMissingDependencies(chart);
  if (missing.length > 0) throw new Error(`found in Chart.yaml, but missing in charts/ directory: ${missing.join(", ")}`);
}

/** Helm reads v3 charts, but does not install or package them yet. */
export function checkChartApiVersion(chart: HelmChart): void {
  if (chart.metadata.apiVersion === "v3") throw new Error("invalid chart apiVersion");
}

export function isMissingChartMetadataError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === "Chart.yaml file is missing" ||
    error.message === "unable to detect chart version, no Chart.yaml found" ||
    error.message.startsWith("unable to detect chart at ") && isMissingFile(error.cause);
}

async function assembleChart(chartPath: string, chartFiles: ChartFiles, context: LoadContext, depth: number): Promise<HelmChart> {
  const { raw } = chartFiles;
  if (depth > 30) throw new Error("chart dependency depth exceeds the maximum of 30");

  let metadata: ChartMetadata | undefined;
  const metadataSource = raw.get("Chart.yaml");
  if (metadataSource) {
    metadata = decodeChartYaml(metadataSource, metadataType) as ChartMetadata;
    if (!metadata.apiVersion) metadata.apiVersion = context.defaultApiVersion;
  }

  let lock: ChartLock | undefined;
  let values: Values = {};
  const templates: ChartFile[] = [];
  const files: ChartFile[] = [];
  const children = new Map<string, string[]>();
  for (const [name, data] of raw) {
    const file = (): ChartFile => {
      const modTime = chartFiles.modTimes.get(name);
      const modTimeNanoseconds = chartFiles.modTimesNanoseconds.get(name);
      return {
        name,
        data,
        ...(modTime === undefined ? {} : { modTime }),
        ...(modTimeNanoseconds === undefined ? {} : { modTimeNanoseconds }),
      };
    };
    // Templates cannot read the schema with .Files, so it only counts among the raw files.
    if (name === "Chart.yaml" || name === "values.schema.json") continue;
    if (name === "Chart.lock") {
      lock = decodeChartLock(bytesToGoString(data), name);
    } else if (name === "values.yaml") {
      values = withPrefix("cannot load values.yaml", () => parseHelmValues(bytesToGoString(data)));
    } else if (name === "requirements.yaml" && context.defaultApiVersion === "v1") {
      if (metadata?.apiVersion !== "v1") {
        context.onWarning(formatHelmLog("INFO", 'Warning: Dependencies are handled in Chart.yaml since apiVersion "v2". We recommend migrating dependencies to Chart.yaml.'));
      }
      metadata = withPrefix("cannot load requirements.yaml", () => decodeHelmYaml(bytesToGoString(data), metadataType, { earlier: metadata })) as ChartMetadata;
      if (metadata.apiVersion === "v1") files.push(file());
    } else if (name === "requirements.lock" && context.defaultApiVersion === "v1") {
      lock = decodeChartLock(bytesToGoString(data), name);
      if (metadata?.apiVersion !== "v1") {
        context.onWarning(formatHelmLog("INFO", 'Warning: Dependency locking is handled in Chart.lock since apiVersion "v2". We recommend migrating to Chart.lock.'));
      } else files.push(file());
    } else if (name.startsWith("templates/")) {
      templates.push(file());
    } else if (name.startsWith("charts/") && !name.endsWith(".prov")) {
      const childName = name.slice("charts/".length);
      const directory = childName.split("/", 1)[0] ?? "";
      const childNames = children.get(directory);
      if (childNames) childNames.push(childName);
      else children.set(directory, [childName]);
    } else files.push(file());
  }

  if (!metadata) throw new Error("Chart.yaml file is missing");
  if (context.validateMetadata) validateLoadedMetadata(metadata);
  if (metadata.dependencies) metadata.dependencies = metadata.dependencies.map(withDependencyDefaults);

  const dependencies: HelmChart[] = [];
  for (const [childName, fileNames] of children) {
    if (childName.startsWith("_") || childName.startsWith(".")) continue;
    const childPath = path.join(chartPath, "charts", childName);
    if (path.posix.extname(childName) === ".tgz" && fileNames[0] !== childName) {
      throw new Error(`error unpacking subchart tar in ${metadata.name}: expected ${childName}, got ${fileNames[0]}`);
    }
    try {
      const childFiles = path.posix.extname(childName) === ".tgz"
        ? await readArchiveFiles(raw.get(`charts/${childName}`) ?? Buffer.alloc(0), context.budget)
        : selectChildFiles(chartFiles, childName, fileNames);
      dependencies.push(await assembleChart(childPath, childFiles, context, depth + 1));
    } catch (error) {
      if (!context.validateMetadata && !isMissingChartMetadataError(error)) throw error;
      throw new Error(`error unpacking subchart ${childName} in ${metadata.name}: ${errorText(error)}`, { cause: error });
    }
  }

  return {
    path: chartPath,
    metadata,
    ...(lock === undefined ? {} : { lock }),
    values,
    dependencies,
    templates,
    files,
    raw,
    rawModTimes: chartFiles.modTimes,
    rawModTimesNanoseconds: chartFiles.modTimesNanoseconds,
  };
}

function selectChildFiles(parent: ChartFiles, childName: string, fileNames: readonly string[]): ChartFiles {
  const files: ChartFiles = { raw: new Map(), modTimes: new Map(), modTimesNanoseconds: new Map() };
  for (const fileName of fileNames) {
    // A plain file directly inside charts/ is not part of any chart.
    if (!fileName.includes("/")) continue;
    const name = fileName.slice(childName.length + 1);
    const parentName = `charts/${fileName}`;
    const data = parent.raw.get(parentName);
    const modTime = parent.modTimes.get(parentName);
    const modTimeNanoseconds = parent.modTimesNanoseconds.get(parentName);
    if (data !== undefined) files.raw.set(name, data);
    if (modTime !== undefined) files.modTimes.set(name, modTime);
    if (modTimeNanoseconds !== undefined) files.modTimesNanoseconds.set(name, modTimeNanoseconds);
  }
  return files;
}

export const dependencyType: GoStructType = {
  kind: "struct",
  name: "Dependency",
  type: "v2.Dependency",
  fields: {
    name: goString, version: goString, repository: goString, condition: goString, tags: goStringList,
    enabled: goBool, "import-values": goAnyList, alias: goString,
  },
};

export const metadataType: GoStructType = {
  kind: "struct",
  name: "Metadata",
  type: "v2.Metadata",
  fields: {
    name: goString, home: goString, sources: goStringList, version: goString, description: goString, keywords: goStringList,
    maintainers: {
      kind: "list",
      name: "[]*v2.Maintainer",
      element: { kind: "struct", name: "Maintainer", type: "v2.Maintainer", fields: { name: goString, email: goString, url: goString } },
    },
    icon: goString, apiVersion: goString, condition: goString, tags: goString, appVersion: goString, deprecated: goBool,
    annotations: goStringMap, kubeVersion: goString,
    dependencies: { kind: "list", name: "[]*v2.Dependency", element: dependencyType },
    type: goString,
  },
};

const lockType: GoType = {
  kind: "struct",
  name: "Lock",
  type: "v2.Lock",
  fields: { generated: goTime, digest: goString, dependencies: { kind: "list", name: "[]*v2.Dependency", element: dependencyType } },
};

function decodeChartYaml(source: Buffer, type: GoType): Record<string, unknown> {
  return withPrefix("cannot load Chart.yaml", () => decodeHelmYaml(bytesToGoString(source), type) ?? {}) as Record<string, unknown>;
}

/** Decodes a Chart.lock or requirements.lock file. Missing fields get the empty value Helm uses. */
export function decodeChartLock(source: string, fileName: string): ChartLock {
  const lock = withPrefix(`cannot load ${fileName}`, () => decodeHelmYaml(source, lockType) ?? {}) as Partial<ChartLock>;
  return {
    generated: lock.generated ?? "0001-01-01T00:00:00Z",
    digest: lock.digest ?? "",
    dependencies: (lock.dependencies ?? []).map((dependency) => dependency && {
      ...withDependencyDefaults(dependency as ChartDependency) as ChartLockDependency,
      tags: dependency.tags ?? [],
      "import-values": dependency["import-values"] ?? [],
    }),
  };
}

function withDependencyDefaults(dependency: ChartDependency): ChartDependency {
  if (dependency === null) return dependency;
  return { ...dependency, ...Object.fromEntries(Object.entries(emptyDependency).filter(([field]) => dependency[field as keyof ChartDependency] === undefined)) };
}

const emptyDependency = { name: "", version: "", repository: "", condition: "", enabled: false, alias: "" };

function withPrefix<T>(prefix: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    throw new Error(`${prefix}: ${errorText(error)}`, { cause: error });
  }
}

function validateLoadedMetadata(metadata: ChartMetadata): void {
  try {
    validateChartMetadata(metadata);
  } catch (error) {
    throw new Error(`validation: ${errorText(error)}`, { cause: error });
  }
}

/**
 * Checks chart metadata like Helm and cleans its text fields in place. Metadata that did not come from
 * loadChart may hold any type, so wrongly typed fields are reported too.
 */
export function validateChartMetadata(metadata: ChartMetadata): void {
  if (!isRecord(metadata)) throw new Error("chart.metadata is required");
  validateMetadataTypes(metadata);
  sanitizeChartMetadataStrings(metadata);
  if (!metadata.apiVersion) throw new Error("chart.metadata.apiVersion is required");
  if (!metadata.name) throw new Error("chart.metadata.name is required");
  if (metadata.name === "." || metadata.name === "..") throw new Error(`chart.metadata.name ${quoteGoString(metadata.name)} is not allowed`);
  if (metadata.name !== goBaseName(metadata.name)) throw new Error(`chart.metadata.name ${quoteGoString(metadata.name)} is invalid`);
  if (!metadata.version) throw new Error("chart.metadata.version is required");
  if (tryParseVersion(metadata.version) === undefined) throw new Error(`chart.metadata.version ${quoteGoString(metadata.version)} is invalid`);
  if (metadata.type && metadata.type !== "application" && metadata.type !== "library") {
    throw new Error("chart.metadata.type must be application or library");
  }
  for (const maintainer of metadata.maintainers ?? []) {
    if (!maintainer) throw new Error("maintainers must not contain empty or null nodes");
  }
  const dependencyNames = new Set<string>();
  for (const dependency of metadata.dependencies ?? []) {
    if (!dependency) throw new Error("dependencies must not contain empty or null nodes");
    if (dependency.alias && !/^[a-zA-Z0-9_-]+$/u.test(dependency.alias)) {
      throw new Error(`dependency ${quoteGoString(dependency.name ?? "")} has disallowed characters in the alias`);
    }
    const name = dependency.alias || (dependency.name ?? "");
    if (dependencyNames.has(name)) throw new Error(`more than one dependency with name or alias ${quoteGoString(name)}`);
    dependencyNames.add(name);
  }
}

const metadataTextFields = ["apiVersion", "name", "version", "home", "description", "icon", "condition", "tags", "appVersion", "kubeVersion", "type"];
const dependencyTextFields = ["name", "version", "repository", "condition", "alias"];

function validateMetadataTypes(metadata: ChartMetadata): void {
  const fail = (field: string, expected: string): never => {
    throw new Error(`chart.metadata.${field} must be ${expected}`);
  };
  const isText = (value: unknown): boolean => value === undefined || value === null || typeof value === "string";
  const isFlag = (value: unknown): boolean => value === undefined || value === null || typeof value === "boolean";
  const checkRecords = (field: "maintainers" | "dependencies", textFields: readonly string[]): readonly Record<string, unknown>[] => {
    const records: unknown = metadata[field];
    if (records === undefined || records === null) return [];
    if (!Array.isArray(records)) return fail(field, "a list");
    for (const [index, record] of records.entries()) {
      if (record === null) continue;
      if (!isRecord(record)) return fail(`${field}[${index}]`, "a mapping");
      for (const name of textFields) if (!isText(record[name])) fail(`${field}[${index}].${name}`, "a string");
    }
    return records;
  };
  const isTextList = (value: unknown): boolean => value === undefined || value === null || Array.isArray(value) && value.every(isText);

  for (const field of metadataTextFields) if (!isText(metadata[field])) fail(field, "a string");
  if (!isFlag(metadata.deprecated)) fail("deprecated", "a boolean");
  for (const field of ["sources", "keywords"]) if (!isTextList(metadata[field])) fail(field, "a list of strings");
  const annotations: unknown = metadata.annotations;
  if (annotations !== undefined && annotations !== null && (!isRecord(annotations) || !Object.values(annotations).every(isText))) {
    fail("annotations", "a mapping of strings");
  }
  checkRecords("maintainers", ["name", "email", "url"]);
  for (const [index, dependency] of checkRecords("dependencies", dependencyTextFields).entries()) {
    if (!dependency) continue;
    if (!isFlag(dependency.enabled)) fail(`dependencies[${index}].enabled`, "a boolean");
    if (!isTextList(dependency.tags)) fail(`dependencies[${index}].tags`, "a list of strings");
    const imports = dependency["import-values"];
    if (imports !== undefined && imports !== null && !Array.isArray(imports)) fail(`dependencies[${index}].import-values`, "a list");
  }
}

function sanitizeChartMetadataStrings(metadata: ChartMetadata): void {
  const record = metadata as Record<string, unknown>;
  for (const field of ["name", "home", "description", "icon", "condition", "tags", "appVersion", "kubeVersion"]) {
    if (typeof record[field] === "string") record[field] = sanitizeGoUnicode17(record[field] as string);
  }
  for (const field of ["sources", "keywords"]) {
    const values = record[field];
    if (Array.isArray(values)) record[field] = values.map((value: unknown) => typeof value === "string" ? sanitizeGoUnicode17(value) : value);
  }
  const maintainers = record.maintainers;
  if (Array.isArray(maintainers)) {
    for (const maintainer of maintainers) {
      if (!isRecord(maintainer)) continue;
      for (const field of ["name", "email", "url"]) {
        if (typeof maintainer[field] === "string") maintainer[field] = sanitizeGoUnicode17(maintainer[field] as string);
      }
    }
  }
  const dependencies = record.dependencies;
  if (Array.isArray(dependencies)) {
    for (const dependency of dependencies) {
      if (!isRecord(dependency)) continue;
      for (const field of ["name", "version", "repository", "condition"]) {
        if (typeof dependency[field] === "string") dependency[field] = sanitizeGoUnicode17(dependency[field] as string);
      }
      if (Array.isArray(dependency.tags)) {
        dependency.tags = dependency.tags.map((value: unknown) => typeof value === "string" ? sanitizeGoUnicode17(value) : value);
      }
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}
