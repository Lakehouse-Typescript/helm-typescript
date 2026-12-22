import { isRecord } from "./record.js";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readChartArchive, type ArchiveBudget } from "./archive.js";
import { parseHelmVersion } from "./helm-version.js";
import { isIgnored, parseIgnoreRules } from "./ignore.js";
import { parseYamlDocument, parseYamlMap, type Values } from "./yaml.js";
import { compareUtf8 } from "./string-order.js";
import { sanitizeGoUnicode17 } from "./go-unicode.js";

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
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly validateMetadata?: boolean;
  readonly onWarning?: (message: string) => void;
}

export async function loadChart(directory: string, options: LoadChartOptions = {}): Promise<HelmChart> {
  const root = path.resolve(directory);
  const rootStats = await stat(root);

  const maxBytes = options.maxBytes ?? MAX_CHART_BYTES;
  const maxFiles = options.maxFiles ?? MAX_CHART_FILES;
  const validateMetadata = options.validateMetadata ?? true;
  const onWarning = options.onWarning ?? ((message: string) => process.stderr.write(message));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be a positive safe integer");
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new Error("maxFiles must be a positive safe integer");
  const budget: ArchiveBudget = { maxBytes, maxEntries: maxFiles, bytesRead: 0, entriesRead: 0 };
  if (rootStats.isFile()) {
    const rawModTimes = new Map<string, Date>();
    const rawModTimesNanoseconds = new Map<string, bigint>();
    const raw = await readChartArchive(root, { maxBytes, maxEntries: maxFiles, budget, modTimes: rawModTimes, modTimesNanoseconds: rawModTimesNanoseconds });
    return assembleChart(root, raw, rawModTimes, rawModTimesNanoseconds, budget, 0, validateMetadata, onWarning);
  }
  if (!rootStats.isDirectory()) throw new Error(`chart path ${root} must be a directory or chart archive`);

  const chartMetadataPath = path.join(root, "Chart.yaml");
  try {
    await lstat(chartMetadataPath);
  } catch (error) {
    if (isMissingFile(error)) {
      throw new Error(`unable to detect chart at ${chartMetadataPath}: open ${chartMetadataPath}: no such file or directory`, { cause: error });
    }
    throw error;
  }

  const rootRealPath = await realpath(root);
  const raw = new Map<string, Buffer>();
  const rawModTimes = new Map<string, Date>();
  const rawModTimesNanoseconds = new Map<string, bigint>();

  const ignoreFile = path.join(rootRealPath, ".helmignore");
  let rules: ReturnType<typeof parseIgnoreRules> = [];
  try {
    rules = parseIgnoreRules(await readFile(ignoreFile, "utf8"));
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  rules.push(...parseIgnoreRules("templates/.?*"));

  async function visit(directoryPath: string, ancestors: ReadonlySet<string>): Promise<void> {
    const resolved = await realpath(directoryPath);
    if (ancestors.has(resolved)) throw new Error(`chart contains a symbolic link cycle at ${directoryPath}`);
    const nextAncestors = new Set([...ancestors, resolved]);
    const entries = await readdir(directoryPath, { withFileTypes: true });
    entries.sort((left, right) => compareUtf8(left.name, right.name));

    for (const entry of entries) {
      const absolutePath = path.join(directoryPath, entry.name);
      const name = path.relative(rootRealPath, absolutePath).split(path.sep).join("/");
      let fileStats = await lstat(absolutePath, { bigint: true });
      if (fileStats.isSymbolicLink()) {
        onWarning(`found symbolic link in chart: ${name}\n`);
        fileStats = await stat(absolutePath, { bigint: true });
      }

      if (isIgnored(name, fileStats.isDirectory(), rules)) {
        if (fileStats.isDirectory()) continue;
        continue;
      }

      if (fileStats.isDirectory()) {
        await visit(absolutePath, nextAncestors);
        continue;
      }
      if (!fileStats.isFile()) {
        throw new Error(`chart contains unsupported file type ${name}`);
      }

      budget.entriesRead += 1;
      if (budget.entriesRead > maxFiles) throw new Error(`chart contains more than ${maxFiles} files`);
      budget.bytesRead += Number(fileStats.size);
      if (budget.bytesRead > maxBytes) throw new Error(`chart exceeds the ${maxBytes}-byte size limit`);

      const data = await readFile(absolutePath);
      raw.set(name, data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? data.subarray(3) : data);
      rawModTimesNanoseconds.set(name, fileStats.mtimeNs);
      rawModTimes.set(name, new Date(Number(fileStats.mtimeNs / 1_000_000n)));
    }
  }

  await visit(rootRealPath, new Set());
  return assembleChart(rootRealPath, raw, rawModTimes, rawModTimesNanoseconds, budget, 0, validateMetadata, onWarning);
}

export function isMissingChartMetadataError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.endsWith(": Chart.yaml is missing") ||
    error.message.startsWith("unable to detect chart at ") && isMissingFile(error.cause);
}

async function assembleChart(
  chartPath: string,
  raw: Map<string, Buffer>,
  rawModTimes: ReadonlyMap<string, Date>,
  rawModTimesNanoseconds: ReadonlyMap<string, bigint>,
  budget: ArchiveBudget,
  depth: number,
  shouldValidateMetadata: boolean,
  onWarning: (message: string) => void,
): Promise<HelmChart> {
  if (depth > 30) throw new Error("chart dependency depth exceeds the maximum of 30");
  const chartFile = raw.get("Chart.yaml");
  if (!chartFile) throw new Error(`unable to detect chart at ${chartPath}: Chart.yaml is missing`);

  const parsedMetadata = parseYamlDocument(chartFile.toString("utf8"), "Chart.yaml");
  if (!isRecord(parsedMetadata)) throw new Error("cannot load Chart.yaml: expected a mapping");
  const metadata = { ...parsedMetadata } as ChartMetadata;
  if (!metadata.apiVersion) metadata.apiVersion = "v1";
  if (typeof metadata.version === "number" || typeof metadata.version === "boolean") metadata.version = String(metadata.version);
  else if (metadata.version === null) metadata.version = "";
  if (typeof metadata.appVersion === "number" || typeof metadata.appVersion === "boolean") metadata.appVersion = String(metadata.appVersion);

  let lock: ChartLock | undefined;
  const legacyDependencyFiles = new Set<string>();
  const metadataFields = new Set([
    "name", "home", "sources", "version", "description", "keywords", "maintainers", "apiVersion", "condition",
    "tags", "appVersion", "deprecated", "annotations", "kubeVersion", "dependencies", "type", "icon",
  ]);
  for (const [name, data] of raw) {
    if (name === "Chart.lock") {
      lock = parseChartLock(data, name);
    } else if (name === "requirements.lock") {
      if (metadata.apiVersion !== "v1") {
        onWarning('Warning: Dependency locking is handled in Chart.lock since apiVersion "v2". We recommend migrating dependencies to Chart.lock.\n');
      } else legacyDependencyFiles.add(name);
      lock = parseChartLock(data, name);
    } else if (name === "requirements.yaml") {
      if (metadata.apiVersion !== "v1") {
        onWarning('Warning: Dependencies are handled in Chart.yaml since apiVersion "v2". We recommend migrating dependencies to Chart.yaml.\n');
      }
      const requirements = parseYamlDocument(data.toString("utf8"), name);
      if (!isRecord(requirements)) throw new Error(`cannot load ${name}: expected a mapping`);
      for (const [field, value] of Object.entries(requirements)) {
        if (metadataFields.has(field) && value !== null) (metadata as Record<string, unknown>)[field] = value;
      }
      if (metadata.apiVersion === "v1") legacyDependencyFiles.add(name);
    }
  }

  if (shouldValidateMetadata) validateChartMetadata(metadata);
  normalizeChartDependencies(metadata);

  const valuesFile = raw.get("values.yaml");
  let values: Values = {};
  if (valuesFile) {
    try {
      values = parseYamlMap(valuesFile.toString("utf8"), "values.yaml");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const prefix = "cannot load values.yaml: ";
      if (message === "values.yaml must contain a mapping") {
        const parsed = parseYamlDocument(valuesFile.toString("utf8"), "values.yaml");
        const valueType = Array.isArray(parsed) ? "array" : typeof parsed === "boolean" ? "bool" : typeof parsed;
        throw new Error(`${prefix}cannot unmarshal yaml document: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal ${valueType} into Go value of type map[string]interface {}`, { cause: error });
      }
      if (!message.startsWith(prefix) || message.startsWith(`${prefix}cannot unmarshal yaml document: `)) throw error;
      throw new Error(`${prefix}cannot unmarshal yaml document: ${message.slice(prefix.length)}`, { cause: error });
    }
  }
  const templates: ChartFile[] = [];
  const files: ChartFile[] = [];
  const childFiles = new Map<string, Map<string, Buffer>>();
  const childArchives = new Map<string, Buffer>();

  for (const [name, data] of raw) {
    if (name === "Chart.yaml" || name === "values.yaml" || name === "Chart.lock") continue;
    const modTime = rawModTimes.get(name);
    const modTimeNanoseconds = rawModTimesNanoseconds.get(name);
    const file = {
      name,
      data,
      ...(modTime === undefined ? {} : { modTime }),
      ...(modTimeNanoseconds === undefined ? {} : { modTimeNanoseconds }),
    };
    if (name === "requirements.yaml" || name === "requirements.lock") {
      if (legacyDependencyFiles.has(name)) files.push(file);
    } else if (name.startsWith("templates/")) templates.push(file);
    else if (name.startsWith("charts/")) {
      const childPath = name.slice("charts/".length);
      const slash = childPath.indexOf("/");
      const childName = slash < 0 ? childPath : childPath.slice(0, slash);
      const childFileName = slash < 0 ? "" : childPath.slice(slash + 1);
      if (childName.startsWith(".") || childName.startsWith("_")) continue;
      if (childName.endsWith(".prov")) {
        files.push(file);
      } else if (childName.endsWith(".tgz")) {
        if (childFileName === "") childArchives.set(childName, data);
      } else if (childFileName !== "") {
        const child = childFiles.get(childName) ?? new Map<string, Buffer>();
        child.set(childFileName, data);
        childFiles.set(childName, child);
      }
    } else files.push(file);
  }

  const dependencies: HelmChart[] = [];
  for (const [name, childRaw] of childFiles) {
    if (!childRaw.has("Chart.yaml")) continue;
    try {
      const childModTimes = new Map<string, Date>();
      const childModTimesNanoseconds = new Map<string, bigint>();
      for (const [childName, modTime] of rawModTimes) {
        const prefix = `charts/${name}/`;
        if (childName.startsWith(prefix)) childModTimes.set(childName.slice(prefix.length), modTime);
      }
      for (const [childName, modTime] of rawModTimesNanoseconds) {
        const prefix = `charts/${name}/`;
        if (childName.startsWith(prefix)) childModTimesNanoseconds.set(childName.slice(prefix.length), modTime);
      }
      dependencies.push(await assembleChart(path.join(chartPath, "charts", name), childRaw, childModTimes, childModTimesNanoseconds, budget, depth + 1, shouldValidateMetadata, onWarning));
    } catch (error) {
      if (!shouldValidateMetadata) throw error;
      throw new Error(`error unpacking subchart ${name} in ${metadata.name}: ${chartLoadError(error)}`, { cause: error });
    }
  }
  for (const [name, archive] of childArchives) {
    const childModTimes = new Map<string, Date>();
    const childModTimesNanoseconds = new Map<string, bigint>();
    const childRaw = await readChartArchive(archive, {
      maxBytes: budget.maxBytes,
      maxEntries: budget.maxEntries,
      budget,
      modTimes: childModTimes,
      modTimesNanoseconds: childModTimesNanoseconds,
    });
    try {
      dependencies.push(await assembleChart(path.join(chartPath, "charts", name), childRaw, childModTimes, childModTimesNanoseconds, budget, depth + 1, shouldValidateMetadata, onWarning));
    } catch (error) {
      if (!shouldValidateMetadata) throw error;
      throw new Error(`error unpacking subchart ${name} in ${metadata.name}: ${chartLoadError(error)}`, { cause: error });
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
    rawModTimes,
    rawModTimesNanoseconds,
  };
}

function parseChartLock(source: Buffer, fileName: string): ChartLock {
  const parsed = parseYamlDocument(source.toString("utf8"), fileName);
  if (!isRecord(parsed)) throw new Error(`cannot load ${fileName}: expected a mapping`);
  const digest = parsed.digest;
  if (digest !== undefined && digest !== null && typeof digest !== "string") {
    throw new Error(`cannot load ${fileName}: digest must be a string`);
  }
  const generated = parsed.generated;
  if (generated !== undefined && generated !== null &&
    (typeof generated !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(generated) || !Number.isFinite(Date.parse(generated)))) {
    throw new Error(`cannot load ${fileName}: generated must be an RFC3339 timestamp`);
  }
  const dependencies = parsed.dependencies;
  if (dependencies !== undefined && dependencies !== null && !Array.isArray(dependencies)) {
    throw new Error(`cannot load ${fileName}: dependencies must be a list`);
  }
  return {
    generated: typeof generated === "string" ? generated : "0001-01-01T00:00:00Z",
    digest: typeof digest === "string" ? digest : "",
    dependencies: Array.isArray(dependencies) ? dependencies.map((dependency, index) => parseChartLockDependency(dependency, fileName, index)) : [],
  };
}

function normalizeChartDependencies(metadata: ChartMetadata): void {
  if (!Array.isArray(metadata.dependencies)) return;
  metadata.dependencies = metadata.dependencies.map((dependency) => {
    if (!isRecord(dependency)) return dependency as unknown as ChartDependency;
    const normalized: Record<string, unknown> = {
      ...dependency,
      name: typeof dependency.name === "string" ? dependency.name : "",
      version: typeof dependency.version === "string" ? dependency.version : "",
      repository: typeof dependency.repository === "string" ? dependency.repository : "",
      condition: typeof dependency.condition === "string" ? dependency.condition : "",
      enabled: dependency.enabled === true,
      alias: typeof dependency.alias === "string" ? dependency.alias : "",
    };
    if (Array.isArray(dependency.tags)) normalized.tags = dependency.tags;
    else delete normalized.tags;
    if (Array.isArray(dependency["import-values"])) normalized["import-values"] = dependency["import-values"];
    else delete normalized["import-values"];
    return normalized as unknown as ChartDependency;
  });
}

function parseChartLockDependency(value: unknown, fileName: string, index: number): ChartLockDependency | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new Error(`cannot load ${fileName}: dependencies[${index}] must be a mapping`);
  const stringField = (field: string): string => {
    const fieldValue = value[field];
    if (fieldValue === undefined || fieldValue === null) return "";
    if (typeof fieldValue !== "string") throw new Error(`cannot load ${fileName}: dependencies[${index}].${field} must be a string`);
    return fieldValue;
  };
  const tagsValue = value.tags;
  if (tagsValue !== undefined && tagsValue !== null && (!Array.isArray(tagsValue) || tagsValue.some((tag) => tag !== null && typeof tag !== "string"))) {
    throw new Error(`cannot load ${fileName}: dependencies[${index}].tags must be a list of strings`);
  }
  const enabledValue = value.enabled;
  if (enabledValue !== undefined && enabledValue !== null && typeof enabledValue !== "boolean") {
    throw new Error(`cannot load ${fileName}: dependencies[${index}].enabled must be a boolean`);
  }
  const importValues = value["import-values"];
  if (importValues !== undefined && importValues !== null && !Array.isArray(importValues)) {
    throw new Error(`cannot load ${fileName}: dependencies[${index}].import-values must be a list`);
  }
  return {
    name: stringField("name"),
    version: stringField("version"),
    repository: stringField("repository"),
    condition: stringField("condition"),
    tags: Array.isArray(tagsValue) ? tagsValue.map((tag) => typeof tag === "string" ? tag : "") : [],
    enabled: enabledValue === true,
    "import-values": Array.isArray(importValues) ? importValues : [],
    alias: stringField("alias"),
  };
}

export function validateChartMetadata(metadata: ChartMetadata): void {
  if (!isRecord(metadata)) throw new Error("chart.metadata is required");
  sanitizeChartMetadataStrings(metadata);
  if (typeof metadata.apiVersion !== "string" || metadata.apiVersion === "") throw new Error("chart.metadata.apiVersion is required");
  for (const field of ["home", "description", "icon", "condition", "tags", "appVersion", "kubeVersion"] as const) {
    if (metadata[field] !== undefined && metadata[field] !== null && typeof metadata[field] !== "string") {
      throw new Error(`chart.metadata.${field} must be a string`);
    }
  }
  if (typeof metadata.name !== "string" || metadata.name === "") {
    throw new Error("chart.metadata.name is required");
  }
  if (metadata.name === "." || metadata.name === ".." || path.posix.basename(metadata.name) !== metadata.name) {
    const issue = metadata.name === "." || metadata.name === ".." ? "is not allowed" : "is invalid";
    throw new Error(`chart.metadata.name ${JSON.stringify(metadata.name)} ${issue}`);
  }
  if (typeof metadata.version !== "string" || parseHelmVersion(metadata.version) === undefined) {
    throw new Error(`chart.metadata.version ${JSON.stringify(metadata.version)} is invalid`);
  }
  if (metadata.type !== undefined && metadata.type !== null && metadata.type !== "application" && metadata.type !== "library") {
    throw new Error("chart.metadata.type must be application or library");
  }
  if (metadata.deprecated !== undefined && metadata.deprecated !== null && typeof metadata.deprecated !== "boolean") {
    throw new Error("chart.metadata.deprecated must be a boolean");
  }

  for (const field of ["sources", "keywords"] as const) {
    const values = metadata[field];
    if (values !== undefined && values !== null && (!Array.isArray(values) || values.some((value) => typeof value !== "string"))) {
      throw new Error(`chart.metadata.${field} must be a list of strings`);
    }
  }
  if (metadata.annotations !== undefined && metadata.annotations !== null &&
    (!isRecord(metadata.annotations) || Object.values(metadata.annotations).some((value) => value !== null && typeof value !== "string"))) {
    throw new Error("chart.metadata.annotations must be a mapping of strings");
  }

  const dependencies = metadata.dependencies ?? [];
  if (!Array.isArray(dependencies)) throw new Error("chart.metadata.dependencies must be a list");
  const dependencyNames = new Set<string>();
  for (const [index, dependency] of dependencies.entries()) {
    if (!isRecord(dependency)) throw new Error(`chart.metadata.dependencies[${index}] must be a mapping`);
    const name = dependency.name;
    const alias = dependency.alias;
    for (const field of ["name", "version", "repository", "condition", "alias"] as const) {
      if (dependency[field] !== undefined && dependency[field] !== null && typeof dependency[field] !== "string") {
        throw new Error(`chart.metadata.dependencies[${index}].${field} must be a string`);
      }
    }
    if (dependency.enabled !== undefined && dependency.enabled !== null && typeof dependency.enabled !== "boolean") {
      throw new Error(`chart.metadata.dependencies[${index}].enabled must be a boolean`);
    }
    if (dependency.tags !== undefined && dependency.tags !== null &&
      (!Array.isArray(dependency.tags) || dependency.tags.some((tag) => typeof tag !== "string"))) {
      throw new Error(`chart.metadata.dependencies[${index}].tags must be a list of strings`);
    }
    if (dependency["import-values"] !== undefined && dependency["import-values"] !== null && !Array.isArray(dependency["import-values"])) {
      throw new Error(`chart.metadata.dependencies[${index}].import-values must be a list`);
    }
    if (typeof alias === "string" && alias !== "" && !/^[a-zA-Z0-9_-]+$/u.test(alias)) {
      throw new Error(`chart.metadata.dependencies[${index}].alias ${JSON.stringify(alias)} is invalid`);
    }
    const key = typeof alias === "string" && alias.length > 0 ? alias : typeof name === "string" ? name : "";
    if (dependencyNames.has(key)) throw new Error(`more than one dependency with name or alias ${JSON.stringify(key)}`);
    dependencyNames.add(key);
  }

  if (metadata.maintainers !== undefined && metadata.maintainers !== null) {
    if (!Array.isArray(metadata.maintainers)) throw new Error("chart.metadata.maintainers must be a list");
    for (const [index, maintainer] of metadata.maintainers.entries()) {
      if (!isRecord(maintainer)) throw new Error(`chart.metadata.maintainers[${index}] must be a mapping`);
      for (const field of ["name", "email", "url"] as const) {
        if (maintainer[field] !== undefined && maintainer[field] !== null && typeof maintainer[field] !== "string") {
          throw new Error(`chart.metadata.maintainers[${index}].${field} must be a string`);
        }
      }
    }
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


function chartLoadError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("chart.metadata.") ? `validation: ${message}` : message;
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}
