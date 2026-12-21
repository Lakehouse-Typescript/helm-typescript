import { lstat, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { URL } from "node:url";
import { parseAllDocuments } from "yaml";
import { loadChart, validateChartMetadata, type HelmChart } from "./chart.js";
import { KUBERNETES_API_DEPRECATIONS } from "./kubernetes-deprecations.js";
import { coalesceChartValues, renderChart } from "./render.js";
import { validateChartSchemas, validateSingleSchema } from "./schema.js";
import { compareUtf8 } from "./string-order.js";
import { formatTemplateExecutionError, TemplateExecutionError } from "./template-engine.js";
import { mergeChartValues } from "./values.js";
import { formatHelmYamlParserError, parseYamlMap, type Values } from "./yaml.js";
import { isHelmVersionAboveMinimum, isStrictSemVerV2, parseHelmVersion } from "./helm-version.js";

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
}

export interface LintChartReport {
  readonly chartPath: string;
  readonly messages: readonly LintMessage[];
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

export async function lintChart(chartPath: string, options: LintOptions = {}): Promise<LintResult> {
  const reports: LintChartReport[] = [];
  await collectChartReports(chartPath, chartPath, options, reports);
  return {
    chartPath,
    messages: reports.flatMap((report) => report.messages),
    totalChartsLinted: reports.reduce((total, report) => total + report.totalChartsLinted, 0),
    totalChartsFailed: reports.reduce((total, report) => total + report.totalChartsFailed, 0),
    chartReports: reports,
  };
}

async function collectChartReports(
  requestedPath: string,
  displayPath: string,
  options: LintOptions,
  reports: LintChartReport[],
): Promise<void> {
  const messages: LintMessage[] = [];
  const add = (severity: LintSeverity, filePath: string, message: string): void => {
    messages.push({ severity, path: filePath, message });
  };

  let chart: HelmChart;
  try {
    chart = await loadChart(requestedPath, { validateMetadata: false });
  } catch (error) {
    const missingChartError = await missingChartLoadError(requestedPath);
    if (missingChartError) {
      reports.push({
        chartPath: displayPath,
        messages: [],
        errors: [missingChartError],
        totalChartsLinted: 0,
        totalChartsFailed: 1,
      });
      if (options.withSubcharts && !isChartArchivePath(requestedPath)) {
        const subchartPaths = await findSubchartPaths(requestedPath);
        for (const subchartPath of subchartPaths) {
          const relativePath = path.relative(path.resolve(requestedPath), subchartPath);
          await collectChartReports(subchartPath, path.join(displayPath, relativePath), { ...options, withSubcharts: false }, reports);
        }
      }
      return;
    }
    await addLoadFailureMessages(requestedPath, error, add);
    reports.push(finish(displayPath, messages, options.strict ?? false, 0));
    if (options.withSubcharts && !isChartArchivePath(requestedPath)) {
      const subchartPaths = await findSubchartPaths(requestedPath);
      for (const subchartPath of subchartPaths) {
        const relativePath = path.relative(path.resolve(requestedPath), subchartPath);
        await collectChartReports(subchartPath, path.join(displayPath, relativePath), { ...options, withSubcharts: false }, reports);
      }
    }
    return;
  }

  reports.push(await lintLoadedChart(chart, displayPath, options));
  if (!options.withSubcharts || isChartArchivePath(requestedPath)) return;

  const rootPath = path.resolve(requestedPath);
  const dependencies = [...chart.dependencies].sort((left, right) => compareUtf8(
    path.relative(rootPath, left.path),
    path.relative(rootPath, right.path),
  ));
  for (const dependency of dependencies) {
    const dependencyPath = path.relative(rootPath, dependency.path);
    const childDisplayPath = path.join(displayPath, dependencyPath);
    await collectLoadedChartReports(dependency, childDisplayPath, options, reports);
  }
}

async function collectLoadedChartReports(
  chart: HelmChart,
  displayPath: string,
  options: LintOptions,
  reports: LintChartReport[],
): Promise<void> {
  reports.push(await lintLoadedChart(chart, displayPath, options));
  if (!options.withSubcharts || isChartArchivePath(chart.path)) return;

  const rootPath = path.resolve(chart.path);
  const dependencies = [...chart.dependencies].sort((left, right) => compareUtf8(
    path.relative(rootPath, left.path),
    path.relative(rootPath, right.path),
  ));
  for (const dependency of dependencies) {
    const dependencyPath = path.relative(rootPath, dependency.path);
    await collectLoadedChartReports(dependency, path.join(displayPath, dependencyPath), options, reports);
  }
}

async function lintLoadedChart(chart: HelmChart, chartPath: string, options: LintOptions): Promise<LintChartReport> {
  const messages: LintMessage[] = [];
  const add = (severity: LintSeverity, filePath: string, message: string): void => {
    messages.push({ severity, path: filePath, message });
  };

  lintMetadata(chart, add);
  if (!chart.raw.has("values.yaml")) add("INFO", "values.yaml", "file does not exist");
  await lintValuesSchema(chart, options, add);
  await lintTemplates(chart, options, add);
  lintDependencies(chart, add);
  lintCrds(chart, add);

  return finish(chartPath, messages, options.strict ?? false, 1);
}

function isChartArchivePath(chartPath: string): boolean {
  return chartPath.endsWith(".tgz") || chartPath.endsWith(".tar.gz");
}

async function missingChartLoadError(chartPath: string): Promise<string | undefined> {
  if (isChartArchivePath(chartPath)) return undefined;
  const chartFilePath = path.join(chartPath, "Chart.yaml");
  try {
    await stat(chartFilePath);
    return undefined;
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT" && error.code !== "ENOTDIR") return undefined;
    return `unable to check Chart.yaml file in chart: stat ${chartFilePath}: no such file or directory`;
  }
}

async function addLoadFailureMessages(
  chartPath: string,
  error: unknown,
  add: (severity: LintSeverity, path: string, message: string) => void,
): Promise<void> {
  const message = errorMessage(error);
  const chartParsePrefix = "cannot load Chart.yaml: ";
  if (!message.startsWith(chartParsePrefix)) {
    add("ERROR", "Chart.yaml", message);
    return;
  }

  const detail = message.slice(chartParsePrefix.length);
  add("ERROR", "Chart.yaml", `unable to parse YAML\n\t${detail}`);
  let hasTemplates = false;
  try {
    hasTemplates = (await stat(path.join(chartPath, "templates"))).isDirectory();
  } catch {
    hasTemplates = false;
  }
  if (!hasTemplates) add("WARNING", "templates/", "directory does not exist");
  add("ERROR", "", `unable to load chart\n\tcannot load Chart.yaml: ${detail}`);
}

async function findSubchartPaths(chartPath: string): Promise<string[]> {
  const chartsDirectory = path.join(chartPath, "charts");
  const found: string[] = [];

  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => compareUtf8(left.name, right.name));
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      let entryStats;
      try {
        entryStats = await lstat(entryPath);
      } catch {
        continue;
      }
      if (entryStats.isSymbolicLink()) continue;
      if (entryStats.isDirectory()) {
        await walk(entryPath);
      } else if (entry.name === "Chart.yaml") {
        found.push(directory);
      } else if (entry.name.endsWith(".tgz") || entry.name.endsWith(".tar.gz")) {
        found.push(entryPath);
      }
    }
  };

  await walk(chartsDirectory);
  return found;
}

function lintMetadata(chart: HelmChart, add: (severity: LintSeverity, path: string, message: string) => void): void {
  const chartFileMetadata = parseYamlMap(chart.raw.get("Chart.yaml")?.toString("utf8") ?? "", "Chart.yaml");
  const metadata = {
    ...chart.metadata,
    apiVersion: chartFileMetadata.apiVersion ?? "",
    dependencies: chartFileMetadata.dependencies,
  } as Record<string, unknown>;
  const rawVersion = chartFileMetadata.version;
  if (typeof metadata.name !== "string" || metadata.name === "") {
    add("ERROR", "Chart.yaml", "name is required");
  } else if (path.posix.basename(metadata.name) !== metadata.name) {
    add("ERROR", "Chart.yaml", `chart name ${JSON.stringify(metadata.name)} is invalid`);
  }
  if (typeof metadata.apiVersion !== "string" || metadata.apiVersion === "") {
    add("ERROR", "Chart.yaml", "apiVersion is required. The value must be either \"v1\" or \"v2\"");
  } else if (!["v1", "v2"].includes(metadata.apiVersion)) {
    add("ERROR", "Chart.yaml", `apiVersion '${String(metadata.apiVersion ?? "")}' is not valid. The value must be either "v1" or "v2"`);
  }
  if (rawVersion !== undefined && typeof rawVersion !== "string") {
    add("ERROR", "Chart.yaml", `version should be of type string but it's of type ${helmValueType(rawVersion)}`);
  }
  if (typeof metadata.version !== "string" || metadata.version === "") {
    add("ERROR", "Chart.yaml", "version is required");
  } else if (parseHelmVersion(metadata.version) === undefined) {
    add("ERROR", "Chart.yaml", `version '${metadata.version}' is not a valid SemVer`);
  } else if (!isHelmVersionAboveMinimum(metadata.version)) {
    add("ERROR", "Chart.yaml", `version ${JSON.stringify(metadata.version)} is less than or equal to "0.0.0-0"`);
  }
  if (typeof metadata.appVersion !== "undefined" && typeof metadata.appVersion !== "string") {
    add("ERROR", "Chart.yaml", `appVersion should be of type string but it's of type ${typeof metadata.appVersion}`);
  }
  if (metadata.sources !== undefined && !Array.isArray(metadata.sources)) {
    add("ERROR", "Chart.yaml", "sources should be a list");
  }
  if (Array.isArray(metadata.sources)) {
    for (const source of metadata.sources) {
      if (typeof source !== "string" || !isRequestUrl(source)) {
        add("ERROR", "Chart.yaml", `invalid source URL '${String(source)}'`);
      }
    }
  }
  if (typeof metadata.icon === "string" && metadata.icon !== "" && !isRequestUrl(metadata.icon)) {
    add("ERROR", "Chart.yaml", `invalid icon URL '${metadata.icon}'`);
  }
  if (!metadata.icon) add("INFO", "Chart.yaml", "icon is recommended");
  if (metadata.icon !== undefined && metadata.icon !== null && typeof metadata.icon !== "string") {
    add("ERROR", "Chart.yaml", `icon should be of type string but it's of type ${typeof metadata.icon}`);
  }
  if (metadata.maintainers !== undefined && !Array.isArray(metadata.maintainers)) {
    add("ERROR", "Chart.yaml", "maintainers should be a list");
  }
  if (Array.isArray(metadata.maintainers)) {
    for (const maintainer of metadata.maintainers) {
      if (!isRecord(maintainer)) {
        add("ERROR", "Chart.yaml", "a maintainer entry is empty");
      } else if (typeof maintainer.name !== "string" || maintainer.name === "") {
        add("ERROR", "Chart.yaml", "each maintainer requires a name");
      } else if (typeof maintainer.email === "string" && maintainer.email !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(maintainer.email)) {
        add("ERROR", "Chart.yaml", `invalid email '${maintainer.email}' for maintainer '${maintainer.name}'`);
      } else if (typeof maintainer.url === "string" && maintainer.url !== "" && !isRequestUrl(maintainer.url)) {
        add("ERROR", "Chart.yaml", `invalid url '${maintainer.url}' for maintainer '${maintainer.name}'`);
      }
    }
  }
  if (metadata.type && metadata.apiVersion !== "v2") {
    add("ERROR", "Chart.yaml", `chart type is not valid in apiVersion '${String(metadata.apiVersion)}'. It is valid in apiVersion 'v2'`);
  }
  if (metadata.dependencies !== undefined && metadata.dependencies !== null && !Array.isArray(metadata.dependencies)) {
    add("ERROR", "Chart.yaml", "dependencies should be a list");
  }
  const dependencies = Array.isArray(metadata.dependencies) ? metadata.dependencies : [];
  for (const dependency of dependencies) {
    if (!isLintDependency(dependency)) {
      add("ERROR", "Chart.yaml", "each dependency requires a name and version");
    }
  }
  if (dependencies.length > 0 && metadata.apiVersion !== "v2") {
    add("ERROR", "Chart.yaml", `dependencies are not valid in the Chart file with apiVersion '${String(metadata.apiVersion)}'. They are valid in apiVersion 'v2'`);
  }
  const version = typeof metadata.version === "string" ? metadata.version : "";
  if (!isStrictSemVerV2(version)) {
    add("WARNING", "Chart.yaml", `version '${version}' is not a valid SemVerV2`);
  }
}

function helmValueType(value: unknown): string {
  if (value === null) return "<nil>";
  if (typeof value === "number") return "float64";
  if (Array.isArray(value)) return "[]interface {}";
  if (typeof value === "object") return "map[string]interface {}";
  return typeof value;
}

function isRequestUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

export interface LintFormatOptions {
  readonly quiet?: boolean;
}

export function formatLintResult(result: LintResult, options: LintFormatOptions = {}): string {
  const reports = result.chartReports ?? [{
    chartPath: result.chartPath,
    messages: result.messages,
    totalChartsLinted: result.totalChartsLinted,
    totalChartsFailed: result.totalChartsFailed,
  }];
  const lines: string[] = [];
  let hasWarningsOrErrors = false;

  for (const report of reports) {
    const reportHasWarningsOrErrors = report.messages.some((message) => message.severity !== "INFO") ||
      (report.errors?.length ?? 0) > 0 || report.totalChartsFailed > 0;
    if (reportHasWarningsOrErrors) hasWarningsOrErrors = true;
    if (options.quiet && !reportHasWarningsOrErrors) continue;

    lines.push(`==> Linting ${report.chartPath}`);
    if (report.messages.length === 0) {
      for (const error of report.errors ?? []) lines.push(`Error ${error}`);
    }
    for (const message of report.messages) {
      if (options.quiet && message.severity === "INFO") continue;
      lines.push(`[${message.severity}] ${message.path}: ${message.message}`);
    }
    lines.push("");
  }

  if (result.totalChartsFailed > 0) return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  if (options.quiet && !hasWarningsOrErrors) return "";
  lines.push(`${result.totalChartsLinted} chart(s) linted, ${result.totalChartsFailed} chart(s) failed`);
  return `${lines.join("\n")}\n`;
}

function finish(chartPath: string, messages: LintMessage[], strict: boolean, totalChartsLinted: number): LintChartReport {
  const hasFailure = messages.some((message) => message.severity === "ERROR" || strict && message.severity === "WARNING");
  return {
    chartPath,
    messages,
    totalChartsLinted,
    totalChartsFailed: hasFailure || totalChartsLinted === 0 ? 1 : 0,
  };
}

async function lintValuesSchema(
  chart: HelmChart,
  options: LintOptions,
  add: (severity: LintSeverity, path: string, message: string) => void,
): Promise<void> {
  const schemaBuffer = chart.raw.get("values.schema.json");
  if (!schemaBuffer || options.skipSchemaValidation) return;

  const validation = validateSingleSchema(schemaBuffer, mergeChartValues(chart.values, options.values ?? {}));
  if ("error" in validation) {
    if (validation.errorType === "external") {
      add(
        "ERROR",
        "templates/",
        `values don't meet the specifications of the schema(s) in the following chart(s):\n${chart.metadata.name}:\n${validation.error}\n`,
      );
    } else {
      const message = validation.errorType === "parse"
        ? `unable to parse JSON: ${validation.error}`
        : `unable to validate values: ${validation.error}`;
      add("ERROR", "values.schema.json", message);
    }
  } else if (validation.errors.length > 0) {
    add("ERROR", "values.yaml", `${validation.errors.join("\n")}\n`);
  }
}

function lintDependencies(chart: HelmChart, add: (severity: LintSeverity, path: string, message: string) => void): void {
  const validationError = chartValidationError(chart);
  if (validationError) {
    add("ERROR", "", `unable to load chart\n\t${validationError}`);
    return;
  }
  const declared = Array.isArray(chart.metadata.dependencies) ? chart.metadata.dependencies.filter(isLintDependency) : [];
  const declaredNames = new Set(declared.map((dependency) => dependency.name));
  const loadedNames = new Set(chart.dependencies.map((dependency) => dependency.metadata.name));
  const missingCharts = declared.filter((dependency) => !loadedNames.has(dependency.name)).map((dependency) => dependency.name);
  if (missingCharts.length > 0) {
    add("WARNING", chart.path, `chart directory is missing these dependencies: ${missingCharts.join(",")}`);
  }
  const missingDeclarations = chart.dependencies.filter((dependency) => !declaredNames.has(dependency.metadata.name)).map((dependency) => dependency.metadata.name);
  if (missingDeclarations.length > 0) {
    add("ERROR", chart.path, `chart metadata is missing these dependencies: ${missingDeclarations.join(",")}`);
  }
}

function chartValidationError(chart: HelmChart): string | undefined {
  try {
    validateChartMetadata(chart.metadata);
  } catch (error) {
    return `validation: ${errorMessage(error)}`;
  }

  for (const dependency of chart.dependencies) {
    const dependencyError = chartValidationError(dependency);
    if (dependencyError) {
      return `error unpacking subchart ${path.basename(dependency.path)} in ${chart.metadata.name}: ${dependencyError}`;
    }
  }
  return undefined;
}

async function lintTemplates(
  chart: HelmChart,
  options: LintOptions,
  add: (severity: LintSeverity, path: string, message: string) => void,
): Promise<void> {
  if (chart.templates.length === 0) {
    add("WARNING", "templates/", "directory does not exist");
    return;
  }

  const chartError = chartValidationError(chart);
  if (chartError) {
    add("ERROR", "templates/", chartError.startsWith("validation:") ? chartError : `validation: ${chartError}`);
    return;
  }

  if (!options.skipSchemaValidation) {
    const schemaError = validateChartSchemas(chart, coalesceChartValues(chart, options.values ?? {}));
    if (schemaError) {
      add("ERROR", "templates/", schemaError);
      return;
    }
  }

  const allowedExtensions = new Set([".yaml", ".yml", ".tpl", ".txt"]);
  for (const template of chart.templates) {
    const extension = path.posix.extname(template.name);
    if (!allowedExtensions.has(extension)) {
      add("ERROR", template.name, `file extension '${extension}' not valid. Valid extensions are .yaml, .yml, .tpl, or .txt`);
    }
  }

  let rendered: Map<string, string>;
  try {
    rendered = await renderChart(chart, {
      name: "test-release",
      namespace: options.namespace ?? "default",
      ...(options.kubeVersion === undefined ? {} : { kubeVersion: options.kubeVersion }),
      values: options.values ?? {},
      lintMode: true,
    });
  } catch (error) {
    const message = error instanceof TemplateExecutionError ? formatTemplateExecutionError(error) : errorMessage(error);
    add("ERROR", "templates/", message);
    return;
  }

  for (const template of chart.templates) {
    const extension = path.posix.extname(template.name);
    if (extension !== ".yaml" && extension !== ".yml") continue;
    const renderedContent = rendered.get(`${chart.metadata.name}/${template.name}`) ?? "";
    if (renderedContent.trim() === "") continue;

    const firstLine = renderedContent.split("\n").find((line) => line.trim() !== "");
    if (firstLine && /^[ \t]/u.test(firstLine)) {
      add("WARNING", template.name, `document starts with an illegal indent: ${JSON.stringify(firstLine)}, which may cause parsing problems`);
    }

    const documents = parseAllDocuments(renderedContent, { uniqueKeys: true, version: "1.2" });
    let parseFailed = false;
    for (const document of documents) {
      if (document.errors.length > 0) {
        for (const error of document.errors) add("ERROR", template.name, `unable to parse YAML: error converting YAML to JSON: ${formatHelmYamlParserError(error)}`);
        parseFailed = true;
      }
    }
    if (parseFailed) continue;

    for (const document of documents) {
      const resource: unknown = document.toJS();
      if (!isRecord(resource)) continue;
      const kind = typeof resource.kind === "string" ? resource.kind : "";
      const metadata = isRecord(resource.metadata) ? resource.metadata : {};
      const name = typeof metadata.name === "string" ? metadata.name : "";
      const nameErrors = kubernetesNameValidationErrors(name, kind);
      if (nameErrors.length > 0) {
        add("WARNING", template.name, `object name does not conform to Kubernetes naming requirements: ${JSON.stringify(name)}: metadata.name: Invalid value: ${JSON.stringify(name)}: ${nameErrors.join("; ")}`);
      }
      const apiVersion = typeof resource.apiVersion === "string" ? resource.apiVersion : "";
      const deprecationWarning = getKubernetesDeprecationWarning(apiVersion, kind, options.kubeVersion);
      if (deprecationWarning) add("WARNING", template.name, deprecationWarning);
      if (["Deployment", "ReplicaSet", "DaemonSet", "StatefulSet"].includes(kind) &&
        !renderedContent.includes("matchLabels") && !renderedContent.includes("matchExpressions")) {
        add("ERROR", template.name, `a ${kind} must contain matchLabels or matchExpressions, and ${JSON.stringify(name)} does not`);
      }
    }
  }
}

function getKubernetesDeprecationWarning(apiVersion: string, kind: string, kubeVersion?: string): string | undefined {
  if (apiVersion === "" || kind === "") return undefined;
  const deprecation = KUBERNETES_API_DEPRECATIONS[`${apiVersion}/${kind}`];
  if (!deprecation) return undefined;

  const versionParts = /^(?:v)?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/u.exec(kubeVersion ?? "v1.37.0");
  if (!versionParts) return undefined;
  const current = [Number(versionParts[1]), Number(versionParts[2])];
  const [deprecatedMajor, deprecatedMinor] = deprecation.deprecated;
  if (current[0]! < deprecatedMajor || current[0] === deprecatedMajor && current[1]! < deprecatedMinor) return undefined;

  let message = `${apiVersion} ${kind} is deprecated in v${deprecatedMajor}.${deprecatedMinor}+`;
  if (deprecation.removed) message += `, unavailable in v${deprecation.removed[0]}.${deprecation.removed[1]}+`;
  if (deprecation.replacement) message += `; use ${deprecation.replacement}`;
  return message;
}

function lintCrds(chart: HelmChart, add: (severity: LintSeverity, path: string, message: string) => void): void {
  for (const crd of chart.files.filter((file) => file.name.startsWith("crds/"))) {
    const documents = parseAllDocuments(crd.data.toString("utf8"), { uniqueKeys: true, version: "1.2" });
    for (const document of documents) {
      if (document.errors.length > 0) {
        for (const error of document.errors) add("ERROR", crd.name, `unable to parse YAML: error converting YAML to JSON: ${formatHelmYamlParserError(error)}`);
        continue;
      }
      const resource: unknown = document.toJS();
      if (!isRecord(resource)) continue;
      if (typeof resource.apiVersion !== "string" || !resource.apiVersion.startsWith("apiextensions.k8s.io")) {
        add("ERROR", crd.name, "apiVersion is not in 'apiextensions.k8s.io'");
      }
      if (resource.kind !== "CustomResourceDefinition") add("ERROR", crd.name, "object kind is not 'CustomResourceDefinition'");
    }
  }
}

function kubernetesNameValidationErrors(name: string, kind: string): string[] {
  const normalizedKind = kind.toLowerCase();
  if (normalizedKind === "certificatesigningrequest") return [];
  if (["role", "clusterrole", "rolebinding", "clusterrolebinding"].includes(normalizedKind)) {
    if (name === "." || name === "..") return [`may not be '${name}'`];
    return [
      ...(name.includes("/") ? ["may not contain '/'"] : []),
      ...(name.includes("%") ? ["may not contain '%'"] : []),
    ];
  }
  if (normalizedKind === "service") return dnsLabelValidationErrors(name, "dns1035");
  if (normalizedKind === "namespace") return dnsLabelValidationErrors(name, "dns1123");
  return dnsSubdomainValidationErrors(name);
}

function dnsSubdomainValidationErrors(name: string): string[] {
  const errors: string[] = [];
  if (Buffer.byteLength(name) > 253) errors.push("must be no more than 253 characters");
  if (!/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/u.test(name)) {
    errors.push("a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character (e.g. 'example.com', regex used for validation is '[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*')");
  }
  return errors;
}

function dnsLabelValidationErrors(name: string, type: "dns1123" | "dns1035"): string[] {
  const maxLength = 63;
  const errors: string[] = [];
  if (Buffer.byteLength(name) > maxLength) errors.push(`must be no more than ${maxLength} characters`);
  const pattern = type === "dns1035" ? /^[a-z](?:[-a-z0-9]*[a-z0-9])?$/u : /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u;
  if (!pattern.test(name)) {
    if (type === "dns1123" && dnsSubdomainValidationErrors(name).length === 0) {
      errors.push("must not contain dots");
    } else if (type === "dns1035") {
      errors.push("a DNS-1035 label must consist of lower case alphanumeric characters or '-', start with an alphabetic character, and end with an alphanumeric character (e.g. 'my-name' or 'abc-123', regex used for validation is '[a-z]([-a-z0-9]*[a-z0-9])?')");
    } else {
      errors.push("a lowercase RFC 1123 label must consist of lower case alphanumeric characters or '-', and must start and end with an alphanumeric character (e.g. 'my-name' or '123-abc', regex used for validation is '[a-z0-9]([-a-z0-9]*[a-z0-9])?')");
    }
  }
  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLintDependency(value: unknown): value is { name: string; version: string } {
  return isRecord(value) && typeof value.name === "string" && typeof value.version === "string";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
