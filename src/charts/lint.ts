import { lstat, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadChart, metadataType, type ChartMetadata, type HelmChart, type ChartMaintainer } from "./chart.js";
import { expandChartArchive } from "./chart-expand.js";
import { coalesceValues, prepareChart, type PreparedChart } from "./chart-values.js";
import { decodeHelmYaml, goAny, goString, goStringMap, type GoType } from "../compat/encoding/go-decode.js";
import { isEmail, isRequestUrl, isUrl } from "../compat/govalidator.js";
import { goBaseName } from "../compat/go-path.js";
import { typeName } from "../compat/go-format.js";
import { quoteGoString } from "../compat/go-quote.js";
import { compareVersions, formatVersion, isStrictVersion, parseVersion, tryParseVersion } from "../compat/go-semver.js";
import { KUBERNETES_API_DEPRECATIONS } from "../kubernetes/kubernetes-deprecations.js";
import { kubernetesNameErrors } from "../kubernetes/kubernetes-names.js";
import { decodeKubernetesDocuments } from "../kubernetes/kubernetes-yaml.js";
import { trimGoSpace } from "../compat/go-string.js";
import { renderPreparedChart } from "../templates/render.js";
import { validateChartSchemas, validateSingleSchema } from "../schema/schema.js";
import { compareUtf8 } from "../string-order.js";
import { mergeChartValues } from "./values.js";
import type { Values } from "../yaml.js";

export type LintSeverity = "INFO" | "WARNING" | "ERROR";

export interface LintMessage {
  readonly severity: LintSeverity;
  readonly path: string;
  readonly message: string;
}

export interface LintOptions {
  readonly strict?: boolean;
  readonly namespace?: string;
  readonly kubeVersion?: string;
  readonly values?: Values;
  readonly skipSchemaValidation?: boolean;
  readonly withSubcharts?: boolean;
  /** Receives the log lines that Helm prints while it loads and renders the chart. */
  readonly onWarning?: (message: string) => void;
}

export interface LintChartReport {
  readonly chartPath: string;
  readonly messages: readonly LintMessage[];
  /** Why the chart could not be linted at all. */
  readonly errors?: readonly string[];
  readonly totalChartsLinted: number;
  readonly totalChartsFailed: number;
}

export interface LintResult {
  readonly chartPath: string;
  readonly messages: readonly LintMessage[];
  readonly totalChartsLinted: number;
  readonly totalChartsFailed: number;
  readonly chartReports?: readonly LintChartReport[];
}

export interface LintFormatOptions {
  readonly quiet?: boolean;
}

/** Checks a chart directory or archive with the rules of `helm lint`. */
export function lintChart(chartPath: string, options: LintOptions = {}): Promise<LintResult> {
  return lintCharts([chartPath], options);
}

/** Checks several charts. The charts inside their `charts/` directories come last, as in Helm. */
export async function lintCharts(chartPaths: readonly string[], options: LintOptions = {}): Promise<LintResult> {
  const paths = [...chartPaths];
  if (options.withSubcharts) for (const chartPath of chartPaths) paths.push(...await findSubcharts(path.join(chartPath, "charts")));

  const reports: LintChartReport[] = [];
  for (const chartPath of paths) reports.push(await lintChartPath(chartPath, options));
  return {
    chartPath: chartPaths[0] ?? "",
    messages: reports.flatMap((report) => report.messages),
    totalChartsLinted: reports.reduce((total, report) => total + report.totalChartsLinted, 0),
    totalChartsFailed: reports.reduce((total, report) => total + report.totalChartsFailed, 0),
    chartReports: reports,
  };
}

export function formatLintResult(result: LintResult, options: LintFormatOptions = {}): string {
  const reports = result.chartReports ?? [result];
  let output = "";
  let chartsWithFindings = 0;
  for (const report of reports) {
    const errors = "errors" in report && report.errors ? report.errors : [];
    const hasFindings = errors.length > 0 || report.messages.some((message) => message.severity !== "INFO");
    if (hasFindings) chartsWithFindings += 1;
    if (options.quiet && !hasFindings) continue;

    output += `==> Linting ${report.chartPath}\n`;
    if (report.messages.length === 0) for (const error of errors) output += `Error ${error}\n`;
    for (const message of report.messages) {
      if (options.quiet && message.severity === "INFO") continue;
      output += `[${message.severity}] ${message.path}: ${message.message}\n`;
    }
    output += "\n";
  }
  if (result.totalChartsFailed === 0 && (!options.quiet || chartsWithFindings > 0)) output += `${formatLintSummary(result)}\n`;
  return output;
}

export function formatLintSummary(result: LintResult): string {
  return `${result.chartReports?.length ?? result.totalChartsLinted} chart(s) linted, ${result.totalChartsFailed} chart(s) failed`;
}

async function findSubcharts(directory: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (filePath: string): Promise<void> => {
    let isDirectory: boolean;
    try {
      isDirectory = (await lstat(filePath)).isDirectory();
    } catch {
      return;
    }
    if (path.basename(filePath) === "Chart.yaml") found.push(path.dirname(filePath));
    else if (isArchivePath(filePath)) found.push(filePath);
    if (!isDirectory) return;
    let names: string[];
    try {
      names = await readdir(filePath);
    } catch {
      return;
    }
    for (const name of names.sort(compareUtf8)) await visit(path.join(filePath, name));
  };
  await visit(directory);
  return found;
}

function isArchivePath(filePath: string): boolean {
  return filePath.endsWith(".tgz") || filePath.endsWith(".tar.gz");
}

async function lintChartPath(chartPath: string, options: LintOptions): Promise<LintChartReport> {
  let temporaryDirectory: string | undefined;
  try {
    let directory = chartPath;
    if (isArchivePath(chartPath)) {
      temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-lint"));
      directory = await expandChart(chartPath, temporaryDirectory);
    }
    const metadataPath = path.join(directory, "Chart.yaml");
    await stat(metadataPath).catch((error: unknown) => {
      throw new Error(`unable to check Chart.yaml file in chart: ${describeFileError("stat", metadataPath, error)}`, { cause: error });
    });

    const messages = await new ChartLinter(path.resolve(directory), options).run();
    const failed = messages.some((message) => message.severity === "ERROR" || options.strict && message.severity === "WARNING");
    return { chartPath, messages, totalChartsLinted: 1, totalChartsFailed: failed ? 1 : 0 };
  } catch (error) {
    return { chartPath, messages: [], errors: [errorText(error)], totalChartsLinted: 0, totalChartsFailed: 1 };
  } finally {
    if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function expandChart(archivePath: string, destination: string): Promise<string> {
  await stat(archivePath).catch((error: unknown) => {
    throw new Error(`unable to open tarball: ${describeFileError("open", archivePath, error)}`, { cause: error });
  });
  try {
    return await expandChartArchive(archivePath, destination);
  } catch (error) {
    throw new Error(`unable to extract tarball: ${errorText(error)}`, { cause: error });
  }
}

const manifestType: GoType = {
  kind: "struct",
  name: "k8sYamlStruct",
  type: "rules.k8sYamlStruct",
  fields: {
    apiVersion: goString,
    Kind: goString,
    Metadata: { kind: "struct", name: "k8sYamlMetadata", type: "rules.k8sYamlMetadata", fields: { Namespace: goString, Name: goString } },
  },
};

interface Manifest {
  readonly apiVersion?: string;
  readonly Kind?: string;
  readonly Metadata?: { readonly Namespace?: string; readonly Name?: string };
}

const annotatedItemType = "struct { Metadata struct { Annotations map[string]string } }";
const listType: GoType = {
  kind: "struct",
  name: "",
  type: `struct { Items []${annotatedItemType} }`,
  fields: {
    Items: {
      kind: "list",
      name: `[]${annotatedItemType}`,
      element: {
        kind: "struct",
        name: "",
        type: annotatedItemType,
        fields: { Metadata: { kind: "struct", name: "", type: "struct { Annotations map[string]string }", fields: { Annotations: goStringMap } } },
      },
    },
  },
};

/** The rules of pkg/chart/v2/lint/rules in Helm, in the same order. */
class ChartLinter {
  private readonly messages: LintMessage[] = [];
  private loaded: { readonly chart?: HelmChart; readonly error?: string; readonly warnings: readonly string[] } | undefined;

  constructor(private readonly directory: string, private readonly options: LintOptions) {}

  async run(): Promise<LintMessage[]> {
    await this.checkMetadata();
    await this.checkValues();
    await this.checkTemplates();
    await this.checkDependencies();
    await this.checkCrds();
    return this.messages;
  }

  /** Adds a finding unless the message is undefined, and tells whether the rule passed. */
  private check(severity: LintSeverity, filePath: string, message: string | undefined): boolean {
    if (message !== undefined) this.messages.push({ severity, path: filePath, message });
    return message === undefined;
  }

  /** Loads the chart once. Helm loads it again for each group of rules, so its log lines repeat. */
  private async load(): Promise<{ readonly chart?: HelmChart; readonly error?: string }> {
    if (this.loaded === undefined) {
      const warnings: string[] = [];
      const onWarning = (message: string): void => { warnings.push(message); };
      try {
        this.loaded = { chart: await loadChart(this.directory, { anyApiVersion: true, onWarning }), warnings };
      } catch (error) {
        this.loaded = { error: errorText(error), warnings };
      }
    }
    for (const warning of this.loaded.warnings) this.warn(warning);
    return this.loaded;
  }

  private warn(message: string): void {
    (this.options.onWarning ?? ((text) => process.stderr.write(text)))(message);
  }

  private async checkMetadata(): Promise<void> {
    const file = "Chart.yaml";
    const filePath = path.join(this.directory, file);
    this.check("ERROR", file, await isDirectory(filePath) ? "should be a file, not a directory" : undefined);

    let source: string;
    let metadata: ChartMetadata;
    try {
      source = await readTextFile(filePath);
      metadata = (decodeHelmYaml(source, metadataType) ?? {}) as ChartMetadata;
    } catch (error) {
      this.check("ERROR", file, `unable to parse YAML\n\t${errorText(error)}`);
      return;
    }

    let strictError: string | undefined;
    try {
      decodeHelmYaml(source, metadataType, { strict: true });
    } catch (error) {
      strictError = `failed to strictly parse chart metadata file\n\t${errorText(error)}`;
    }
    this.check("WARNING", file, strictError);

    const rawMetadata = (decodeHelmYaml(source, { kind: "map", element: goAny, name: "map[string]interface {}" }) ?? {}) as Values;
    this.check("ERROR", file, describeInvalidName(metadata.name));
    this.check("ERROR", file, describeInvalidApiVersion(metadata.apiVersion));
    this.check("ERROR", file, describeWrongFieldType(rawMetadata, "version"));
    this.check("ERROR", file, describeInvalidVersion(metadata.version));
    this.check("ERROR", file, describeWrongFieldType(rawMetadata, "appVersion"));
    this.check("ERROR", file, describeInvalidMaintainer(metadata.maintainers ?? []));
    const invalidSource = metadata.sources?.find((url) => !isRequestUrl(url));
    this.check("ERROR", file, invalidSource === undefined ? undefined : `invalid source URL '${invalidSource}'`);
    this.check("INFO", file, metadata.icon ? undefined : "icon is recommended");
    this.check("ERROR", file, metadata.icon && !isRequestUrl(metadata.icon) ? `invalid icon URL '${metadata.icon}'` : undefined);
    const isV2 = metadata.apiVersion === "v2";
    const apiVersion = metadata.apiVersion ?? "";
    this.check("ERROR", file, metadata.type && !isV2
      ? `chart type is not valid in apiVersion '${apiVersion}'. It is valid in apiVersion 'v2'` : undefined);
    this.check("ERROR", file, metadata.dependencies?.length && !isV2
      ? `dependencies are not valid in the Chart file with apiVersion '${apiVersion}'. They are valid in apiVersion 'v2'` : undefined);
    const version = metadata.version ?? "";
    this.check("WARNING", file, isStrictVersion(version) ? undefined : `version '${version}' is not a valid SemVerV2`);
  }

  private async checkValues(): Promise<void> {
    const file = "values.yaml";
    const filePath = path.join(this.directory, file);
    if (!this.check("INFO", file, await exists(filePath) ? undefined : "file does not exist")) return;

    let values: Values;
    try {
      values = (decodeHelmYaml(await readTextFile(filePath), { kind: "map", element: goAny, name: "common.Values" }) ?? {}) as Values;
    } catch (error) {
      this.check("ERROR", file, `unable to parse YAML: ${errorText(error)}`);
      return;
    }
    if (this.options.skipSchemaValidation) return;
    let schema: Buffer;
    try {
      schema = await readFile(path.join(this.directory, "values.schema.json"));
    } catch {
      return;
    }
    if (schema.length === 0) return;
    const validation = validateSingleSchema(schema, mergeChartValues(values, this.options.values ?? {}), { onWarning: (message) => this.warn(message) });
    if ("error" in validation) this.check("ERROR", file, validation.error);
    else if (validation.errors.length > 0) this.check("ERROR", file, `${validation.errors.join("\n")}\n`);
  }

  private async checkTemplates(): Promise<void> {
    const file = "templates/";
    const directory = path.join(this.directory, "templates");
    if (!this.check("WARNING", file, await exists(directory) ? undefined : "directory does not exist")) return;
    if (!this.check("ERROR", file, await isDirectory(directory) ? undefined : "not a directory")) return;

    const { chart, error } = await this.load();
    if (!this.check("ERROR", file, error) || chart === undefined) return;

    const onWarning = (message: string): void => this.warn(message);
    let prepared: PreparedChart;
    try {
      prepared = prepareChart(chart, this.options.values ?? {}, { onWarning });
      // Helm combines the values a second time here, which drops the nulls that the first pass kept.
      prepared = { chart: prepared.chart, values: coalesceValues(prepared.chart, prepared.values, { onWarning }) };
    } catch {
      return;
    }
    if (!this.options.skipSchemaValidation && !this.check("ERROR", file, validateChartSchemas(prepared.chart, prepared.values, { onWarning }))) return;

    let rendered: Map<string, string>;
    try {
      rendered = await renderPreparedChart(prepared, {
        name: "test-release",
        namespace: this.options.namespace ?? "default",
        revision: 0,
        isInstall: false,
        ...(this.options.kubeVersion === undefined ? {} : { kubeVersion: this.options.kubeVersion }),
        lintMode: true,
        onWarning,
      });
    } catch (renderError) {
      this.check("ERROR", file, errorText(renderError));
      return;
    }

    for (const { name } of prepared.chart.templates) {
      const extension = goExtension(name);
      this.check("ERROR", name, [".yaml", ".yml", ".tpl", ".txt"].includes(extension)
        ? undefined : `file extension '${extension}' not valid. Valid extensions are .yaml, .yml, .tpl, or .txt`);
      if (![".yaml", ".yml"].includes(extension.toLowerCase())) continue;
      const content = rendered.get(path.posix.join(prepared.chart.metadata.name, name)) ?? "";
      if (trimGoSpace(content) === "") continue;
      this.check("WARNING", name, describeIllegalIndent(content));
      // Helm stops checking every template at the first one that is not YAML.
      if (!this.checkManifests(name, content)) return;
    }
  }

  private checkManifests(file: string, content: string): boolean {
    try {
      for (const document of decodeKubernetesDocuments(content, manifestType)) {
        if (document === undefined) continue;
        const manifest = document as Manifest;
        const kind = manifest.Kind ?? "";
        const name = manifest.Metadata?.Name ?? "";
        this.check("WARNING", file, describeInvalidObjectName(kind, name));
        this.check("WARNING", file, describeDeprecation(manifest.apiVersion ?? "", kind, this.options.kubeVersion));
        const needsSelector = ["Deployment", "ReplicaSet", "DaemonSet", "StatefulSet"].includes(kind) &&
          !content.includes("matchLabels") && !content.includes("matchExpressions");
        this.check("ERROR", file, needsSelector ? `a ${kind} must contain matchLabels or matchExpressions, and ${quoteGoString(name)} does not` : undefined);
        if (kind === "List") this.check("ERROR", file, describeIgnoredListAnnotation(content));
      }
      return true;
    } catch (error) {
      return this.check("ERROR", file, `unable to parse YAML: ${errorText(error)}`);
    }
  }

  private async checkDependencies(): Promise<void> {
    const { chart, error } = await this.load();
    if (!this.check("ERROR", "", error === undefined ? undefined : `unable to load chart\n\t${error}`) || chart === undefined) return;

    const declared = chart.metadata.dependencies ?? [];
    const declaredNames = new Set(declared.map((dependency) => dependency.name));
    const undeclared = chart.dependencies.map((dependency) => dependency.metadata.name).filter((name) => !declaredNames.has(name));
    this.check("ERROR", this.directory, undeclared.length === 0 ? undefined : `chart metadata is missing these dependencies: ${undeclared.join(",")}`);

    const keys = new Set<string>();
    const repeated: string[] = [];
    for (const dependency of declared) {
      const key = dependency.alias || dependency.name;
      if (keys.has(key)) repeated.push(key);
      keys.add(key);
    }
    this.check("ERROR", this.directory, repeated.length === 0 ? undefined : `multiple dependencies with name or alias: ${repeated.join(",")}`);

    const presentNames = new Set(chart.dependencies.map((dependency) => dependency.metadata.name));
    const missing = declared.map((dependency) => dependency.name).filter((name) => !presentNames.has(name));
    this.check("WARNING", this.directory, missing.length === 0 ? undefined : `chart directory is missing these dependencies: ${missing.join(",")}`);
  }

  private async checkCrds(): Promise<void> {
    const file = "crds/";
    const directory = path.join(this.directory, "crds");
    if (!await exists(directory)) return;
    if (!this.check("ERROR", file, await isDirectory(directory) ? undefined : "not a directory")) return;
    const { chart, error } = await this.load();
    if (!this.check("ERROR", file, error) || chart === undefined) return;

    for (const { name, data } of listCrds(chart)) {
      try {
        for (const document of decodeKubernetesDocuments(data.toString("utf8"), manifestType)) {
          if (document === undefined) continue;
          const manifest = document as Manifest;
          this.check("ERROR", name, manifest.apiVersion?.startsWith("apiextensions.k8s.io") ? undefined : "apiVersion is not in 'apiextensions.k8s.io'");
          this.check("ERROR", name, manifest.Kind === "CustomResourceDefinition" ? undefined : "object kind is not 'CustomResourceDefinition'");
        }
      } catch (decodeError) {
        this.check("ERROR", name, `unable to parse YAML: ${errorText(decodeError)}`);
        return;
      }
    }
  }
}

/** The files of a chart and its dependencies that Helm treats as custom resource definitions. */
function listCrds(chart: HelmChart): { readonly name: string; readonly data: Buffer }[] {
  return [
    ...chart.files.filter(({ name }) => name.startsWith("crds/") && /\.(?:yaml|yml|json)$/iu.test(name)),
    ...chart.dependencies.flatMap(listCrds),
  ];
}

function describeInvalidName(name: string | undefined): string | undefined {
  if (!name) return "name is required";
  return goBaseName(name) === name ? undefined : `chart name ${quoteGoString(name)} is invalid`;
}

function describeInvalidApiVersion(apiVersion: string | undefined): string | undefined {
  if (!apiVersion) return 'apiVersion is required. The value must be either "v1" or "v2"';
  return apiVersion === "v1" || apiVersion === "v2" ? undefined : `apiVersion '${apiVersion}' is not valid. The value must be either "v1" or "v2"`;
}

const lowestVersion = parseVersion("0.0.0-0");

function describeInvalidVersion(version: string | undefined): string | undefined {
  if (!version) return "version is required";
  const parsed = tryParseVersion(version);
  if (parsed === undefined) return `version '${version}' is not a valid SemVer`;
  return compareVersions(parsed, lowestVersion) > 0 ? undefined : `version ${formatVersion(parsed)} is less than or equal to 0.0.0-0`;
}

function describeWrongFieldType(metadata: Values, field: string): string | undefined {
  if (!Object.hasOwn(metadata, field) || typeof metadata[field] === "string") return undefined;
  return `${field} should be of type string but it's of type ${typeName(metadata[field])}`;
}

function describeInvalidMaintainer(maintainers: readonly (ChartMaintainer | null)[]): string | undefined {
  for (const maintainer of maintainers) {
    if (maintainer === null) return "a maintainer entry is empty";
    const { name, email, url } = maintainer;
    if (!name) return "each maintainer requires a name";
    if (email && !isEmail(email)) return `invalid email '${email}' for maintainer '${name}'`;
    if (url && !isUrl(url)) return `invalid url '${url}' for maintainer '${name}'`;
  }
  return undefined;
}

function describeIllegalIndent(content: string): string | undefined {
  for (const line of content.split("\n")) {
    if (Buffer.byteLength(line) >= 64 * 1024) return "bufio.Scanner: token too long";
    const text = line.replace(/\r$/u, "");
    if (trimGoSpace(text) === "") continue;
    return /^[ \t]/u.test(text) ? `document starts with an illegal indent: ${quoteGoString(text)}, which may cause parsing problems` : undefined;
  }
  return undefined;
}

function describeInvalidObjectName(kind: string, name: string): string | undefined {
  const errors = [...new Set(kubernetesNameErrors(kind, name))].map((error) => `metadata.name: Invalid value: ${quoteGoString(name)}: ${error}`);
  if (errors.length === 0) return undefined;
  const details = errors.length === 1 ? errors.join("") : `[${errors.join(", ")}]`;
  return `object name does not conform to Kubernetes naming requirements: ${quoteGoString(name)}: ${details}`;
}

function describeIgnoredListAnnotation(content: string): string | undefined {
  try {
    const list = decodeHelmYaml(content, listType) as { readonly Items?: readonly ({ readonly Metadata?: { readonly Annotations?: object } } | null)[] } | undefined;
    const isIgnored = list?.Items?.some((item) => Object.hasOwn(item?.Metadata?.Annotations ?? {}, "helm.sh/resource-policy"));
    return isIgnored ? "annotation 'helm.sh/resource-policy' within List objects are ignored" : undefined;
  } catch (error) {
    return `unable to parse YAML: ${errorText(error)}`;
  }
}

function describeDeprecation(apiVersion: string, kind: string, kubeVersion = "v1.37.0"): string | undefined {
  const deprecation = Object.hasOwn(KUBERNETES_API_DEPRECATIONS, `${apiVersion}/${kind}`) ? KUBERNETES_API_DEPRECATIONS[`${apiVersion}/${kind}`] : undefined;
  if (!deprecation) return undefined;
  const [, major, minor] = /^v?(\d+)(?:\.(\d+))?/u.exec(kubeVersion) ?? [];
  const [deprecatedMajor, deprecatedMinor] = deprecation.deprecated;
  if (Number(major) < deprecatedMajor || Number(major) === deprecatedMajor && Number(minor ?? 0) < deprecatedMinor) return undefined;

  let message = `${apiVersion} ${kind} is deprecated in v${deprecatedMajor}.${deprecatedMinor}+`;
  if (deprecation.removed) message += `, unavailable in v${deprecation.removed[0]}.${deprecation.removed[1]}+`;
  if (deprecation.replacement) message += `; use ${deprecation.replacement}`;
  return message;
}

function goExtension(name: string): string {
  return /\.[^./]*$/u.exec(name)?.[0] ?? "";
}

async function readTextFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(describeFileError(isErrorCode(error, "EISDIR") ? "read" : "open", filePath, error), { cause: error });
  }
}

async function exists(filePath: string): Promise<boolean> {
  return stat(filePath).then(() => true, () => false);
}

async function isDirectory(filePath: string): Promise<boolean> {
  return stat(filePath).then((stats) => stats.isDirectory(), () => false);
}

function describeFileError(operation: string, filePath: string, error: unknown): string {
  const reasons: Readonly<Record<string, string>> = {
    ENOENT: "no such file or directory", ENOTDIR: "not a directory", EISDIR: "is a directory", EACCES: "permission denied",
  };
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  return reasons[code] === undefined ? errorText(error) : `${operation} ${filePath}: ${reasons[code]}`;
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
