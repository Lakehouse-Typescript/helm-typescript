import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChartFile, HelmChart } from "../charts/chart.js";
import {
  createCapabilities, createChartMetadata, createFiles, createRelease, createValues, listFiles,
} from "../charts/chart-context.js";
import { lookupTable, prepareChart, type PreparedChart } from "../charts/chart-values.js";
import { errorMessage } from "../compat/go-errors.js";
import { matchGoPath } from "../compat/go-match.js";
import { isCompatibleRange } from "../compat/go-semver.js";
import { bytesToGoString, trimGoSpace } from "../compat/go-string.js";
import { setEntry, stringType, type GoMap } from "../compat/go-values.js";
import { defaultKubeVersion, getComparableVersion, parseKubeVersion, type KubeVersion } from "../kubernetes/kube-version.js";
import { readKubernetesDocuments } from "../kubernetes/kubernetes-yaml.js";
import { formatManifest, installRank, manifestFiles, sortByKind, sortManifests, splitManifests, type RenderedHook, type RenderedManifest } from "./manifests.js";
import { isRecord } from "../record.js";
import { compareUtf8 } from "../string-order.js";
import { createFunctionTable, type AsyncTemplateFunction, type TemplateEngineOptions } from "./template-engine.js";
import { createHelmFunctions, sprigFunctions, type FunctionTable } from "./template-functions.js";
import { renderGoTemplateAsync, TemplateRenderer } from "./template-renderer.js";
import { createPlainFunction, toTemplateValue } from "./template-values.js";
import type { Values } from "../yaml.js";

export interface RenderOptions {
  readonly name?: string;
  readonly nameTemplate?: string;
  readonly namespace?: string;
  readonly service?: string;
  readonly revision?: number;
  readonly isInstall?: boolean;
  readonly isUpgrade?: boolean;
  readonly values?: Values;
  /** The version of Kubernetes to render for, or all that is known about the version of a cluster. */
  readonly kubeVersion?: string | KubeVersion;
  readonly apiVersions?: readonly string[];
  readonly serverApiVersions?: readonly string[];
  readonly includeCrds?: boolean;
  readonly strict?: boolean;
  readonly lintMode?: boolean;
  readonly functions?: TemplateEngineOptions["functions"];
  /** Receives Helm's warnings about values, dependencies and hooks. They go to stderr by default. */
  readonly onWarning?: (message: string) => void;
}

export interface AsyncRenderOptions extends RenderOptions {
  readonly enableDNS?: boolean;
  readonly lookup?: AsyncTemplateFunction;
}

export interface RenderNameTemplateAsyncOptions {
  readonly functions?: Readonly<Record<string, AsyncTemplateFunction>>;
}

export interface WriteRenderedChartOptions {
  readonly outputDir: string;
  readonly releaseName?: string;
  readonly useReleaseName?: boolean;
  readonly skipHooks?: boolean;
  readonly skipTests?: boolean;
  readonly onWarning?: (message: string) => void;
}

interface ChartTemplateEntry {
  readonly file: ChartFile;
  readonly name: string;
  readonly depth: number;
  readonly basePath: string;
  readonly context: GoMap;
}

const lookupParameters = [stringType, stringType, stringType, stringType];

export async function renderNameTemplate(nameTemplate: string, functions: RenderNameTemplateAsyncOptions["functions"] = {}): Promise<string> {
  return renderNameTemplateAsync(nameTemplate, { functions });
}

/** Renders the template for the name of a release. It has the functions of Go and sprig, but not those that Helm adds for charts. */
export async function renderNameTemplateAsync(nameTemplate: string, options: RenderNameTemplateAsyncOptions = {}): Promise<string> {
  return renderGoTemplateAsync("name-template", nameTemplate, undefined, new Map([...sprigFunctions, ...createFunctionTable(options.functions)]));
}

export function renderChart(chart: HelmChart, options: AsyncRenderOptions = {}): Promise<Map<string, string>> {
  return renderChartAsync(chart, options);
}

export async function renderChartAsync(chart: HelmChart, options: AsyncRenderOptions = {}): Promise<Map<string, string>> {
  const { nameTemplate, ...others } = options;
  if (!nameTemplate) return renderPreparedChart(prepareChart(chart, options.values ?? {}, options), options);
  if (options.name !== undefined) throw new Error("cannot set --name-template and also specify a name");
  const name = await renderNameTemplateAsync(nameTemplate, options.functions ? { functions: options.functions } : {});
  return renderPreparedChart(prepareChart(chart, options.values ?? {}, options), { ...others, name });
}

/** Renders a chart whose dependencies and values are already processed. */
export async function renderPreparedChart(prepared: PreparedChart, options: AsyncRenderOptions = {}): Promise<Map<string, string>> {
  const kubeVersion = typeof options.kubeVersion === "string" ? parseKubeVersion(options.kubeVersion) : options.kubeVersion ?? defaultKubeVersion;
  validateKubeVersion(prepared.chart, kubeVersion);
  const entries = collectChartTemplates(prepared, createCommonContext(options, kubeVersion));

  const renderer = new TemplateRenderer({ functions: createChartFunctions(options), missingKey: options.strict ? "error" : "zero" });
  const entriesInOrder = [...entries].sort(compareTemplateRegistrationOrder);
  for (const { name, file } of entriesInOrder) renderer.add(name, bytesToGoString(file.data));
  const outputs = new Map<string, string>();
  for (const { name, basePath, context } of entriesInOrder) {
    if (path.posix.basename(name).startsWith("_")) continue;
    context.Template = createValues({ Name: name, BasePath: basePath });
    // Go writes "<no value>" for a missing value, and Helm takes it out again.
    outputs.set(name, (await renderer.renderAsync(name, createValues(context))).replaceAll("<no value>", ""));
  }

  const rendered = new Map<string, string>();
  for (const { name } of entries) {
    const output = outputs.get(name);
    if (output !== undefined) rendered.set(name, output);
  }
  if (options.includeCrds) for (const { source, content } of getChartCrds(prepared.chart)) rendered.set(source, content);
  return rendered;
}

type CommonContext = Pick<GoMap, "Capabilities" | "Release">;

function createCommonContext(options: RenderOptions, kubeVersion: KubeVersion): CommonContext {
  return {
    Capabilities: createCapabilities({
      kubeVersion,
      ...(options.serverApiVersions ? { serverVersions: options.serverApiVersions } : {}),
      ...(options.apiVersions ? { additionalVersions: options.apiVersions } : {}),
    }),
    Release: createRelease({
      name: options.name ?? "release-name",
      namespace: options.namespace ?? "default",
      revision: options.revision ?? 1,
      isInstall: options.isInstall ?? true,
      isUpgrade: options.isUpgrade ?? false,
      service: options.service ?? "Helm",
    }),
  };
}

function createChartFunctions(options: AsyncRenderOptions): FunctionTable {
  const functions = createHelmFunctions({
    enableDns: options.enableDNS ?? false,
    isLinting: options.lintMode ?? false,
    ...(options.onWarning ? { onWarning: options.onWarning } : {}),
  });
  // The numbers of a resource are those of its JSON, where whole numbers have the type int64.
  if (options.lookup) functions.set("lookup", { ...createPlainFunction(options.lookup, "int64"), parameters: lookupParameters, isVariadic: false });
  for (const [name, target] of createFunctionTable(options.functions)) functions.set(name, target);
  return functions;
}

function compareTemplateRegistrationOrder(left: ChartTemplateEntry, right: ChartTemplateEntry): number {
  return right.depth - left.depth || compareUtf8(right.name, left.name);
}

/** Lists the templates of a chart and its dependencies, together with the data for each. */
function collectChartTemplates({ chart, values }: PreparedChart, commonContext: CommonContext): ChartTemplateEntry[] {
  const entries: ChartTemplateEntry[] = [];
  const visit = (current: HelmChart, currentValues: GoMap, fullPath: string, isRoot: boolean): GoMap => {
    const subcharts: GoMap = {};
    const context: GoMap = {
      Chart: createChartMetadata(current.metadata, isRoot),
      Files: createFiles(listFiles(current.files)),
      Release: commonContext.Release,
      Capabilities: commonContext.Capabilities,
      Values: createValues(currentValues),
      Subcharts: subcharts,
    };
    const isLibrary = String(current.metadata.type ?? "").toLowerCase() === "library";
    for (const file of [...current.templates].sort((left, right) => compareUtf8(left.name, right.name))) {
      if (isLibrary && !path.posix.basename(file.name).startsWith("_")) continue;
      const name = path.posix.join(fullPath, file.name);
      entries.push({ file, name, depth: name.split("/").length - 1, basePath: `${fullPath}/templates`, context });
    }
    for (const dependency of current.dependencies) {
      const { name } = dependency.metadata;
      // Helm looks the values up as a dotted path, so a dependency with a dot in its name gets none.
      const table = lookupTable(currentValues, name);
      setEntry(subcharts, name, visit(dependency, typeof table === "string" ? {} : table, `${fullPath}/charts/${name}`, false));
    }
    return context;
  };
  visit(chart, toTemplateValue(values, "float64") as GoMap, chart.metadata.name, true);
  return entries;
}

/** A file in the crds directory of a chart. */
export interface ChartCrd {
  /** The path in its own chart, such as "crds/backup.yaml". */
  readonly name: string;
  /** The path that starts with the name of the root chart. */
  readonly source: string;
  readonly content: string;
}

/** Returns the files in the crds directories of a chart and its dependencies. */
export function getChartCrds({ metadata, files, dependencies }: HelmChart, parentPath = ""): readonly ChartCrd[] {
  const fullPath = parentPath === "" ? metadata.name : `${parentPath}/charts/${metadata.name}`;
  return [
    ...files.filter(({ name }) => name.startsWith("crds/") && /\.(?:yaml|yml|json)$/iu.test(name))
      .map(({ name, data }) => ({ name, source: path.posix.join(fullPath, name), content: bytesToGoString(data) })),
    ...dependencies.flatMap((dependency) => getChartCrds(dependency, fullPath)),
  ];
}

export interface FormatRenderedChartOptions {
  readonly includeNotes?: boolean;
  readonly skipHooks?: boolean;
  readonly skipTests?: boolean;
  /** Keeps only the documents whose template path, without the chart name, matches a pattern. */
  readonly showOnly?: readonly string[];
  /** Leaves out the whitespace changes that "helm template" makes to the combined output. */
  readonly releaseManifest?: boolean;
  readonly onWarning?: (message: string) => void;
}

/** Formats rendered files as one YAML stream, sorted the way "helm template" prints them. */
export function formatRenderedChart(rendered: ReadonlyMap<string, string>, options: FormatRenderedChartOptions = {}): string {
  const { crds, manifests, hooks } = collectRenderedDocuments(rendered, options);
  const manifest = [...crds, ...manifests].map(({ source, content }) => formatManifest(source, content)).join("");
  const output = formatTemplateOutput(manifest, hooks, options.releaseManifest);
  if (options.showOnly === undefined || options.showOnly.length === 0) return output;
  return selectManifests(output, options.showOnly).output || "\n";
}

/** Combines a release's manifest and hooks into the text that "helm template" prints. */
export function formatTemplateOutput(manifest: string, hooks: readonly RenderedHook[], releaseManifest = false): string {
  const hookText = hooks.map((hook) => formatManifest(hook.path, hook.manifest)).join("");
  return releaseManifest ? `${manifest}${hookText}` : `${trimGoSpace(manifest)}\n${hookText}`;
}

export interface SelectedManifests {
  readonly output: string;
  /** The first pattern that matched nothing. */
  readonly missingPattern?: string;
}

/** Picks the documents that "helm template --show-only" prints, in the order of the patterns. */
export function selectManifests(output: string, patterns: readonly string[]): SelectedManifests {
  const documents = splitManifests(output).flatMap((content) => {
    const source = /# Source: [^/]+\/([^\n]+)/u.exec(content)?.[1];
    return source === undefined ? [] : [{ source, content }];
  });
  let selected = "";
  for (const pattern of patterns) {
    const matches = documents.filter(({ source }) => matchGoPath(pattern, source));
    if (matches.length === 0) return { output: selected, missingPattern: pattern };
    for (const { content } of matches) selected += `---\n${content}\n`;
  }
  return { output: selected };
}

export function getRenderedChartNotes(
  rendered: ReadonlyMap<string, string>,
  rootChartName: string,
  renderSubchartNotes = false,
): string {
  const rootNotesPath = `${rootChartName}/templates/NOTES.txt`;
  let notes = "";
  for (const [source, content] of rendered) {
    if (!source.endsWith("NOTES.txt")) continue;
    if (!renderSubchartNotes && source !== rootNotesPath) continue;
    if (notes.length > 0) notes += "\n";
    notes += content;
  }
  return notes;
}

const crdSourcePattern = /^[^/]+\/(?:charts\/[^/]+\/)*crds\//u;

interface RenderedDocuments {
  readonly crds: readonly { readonly source: string; readonly content: string }[];
  readonly manifests: readonly RenderedManifest[];
  readonly hooks: readonly RenderedHook[];
}

function partitionRenderedFiles(rendered: ReadonlyMap<string, string>, includeNotes = false) {
  const templates = new Map<string, string>();
  const crds: { readonly source: string; readonly content: string }[] = [];
  for (const [source, content] of rendered) {
    if (crdSourcePattern.test(source)) crds.push({ source, content });
    else if (includeNotes || !source.endsWith("NOTES.txt")) templates.set(source, content);
  }
  return { templates, crds };
}

export interface RenderedResource {
  /** Chart-relative path including the chart name. */
  readonly source: string;
  /** Kubernetes values, including bigint for integers outside the safe number range. */
  readonly object: Record<string, unknown> & { readonly apiVersion: string; readonly kind: string };
  /** JSON for the object as rendered, with exact integer tokens. */
  readonly json: string;
}

/** Reads ordinary resources in Helm install order, with bundled CRDs first. */
export function renderedResources(rendered: ReadonlyMap<string, string>): RenderedResource[] {
  const { templates, crds } = partitionRenderedFiles(rendered);
  const definitions: RenderedResource[] = [];
  const resources: RenderedResource[] = [];
  // Keep the release's document boundaries, including trailing newlines in
  // literal blocks. Use the decoded kind for sorting instead of parsing twice.
  function collect(source: string, content: string, isCrd: boolean) {
    try {
      for (const { object, text } of readKubernetesDocuments(formatManifest(source, content))) {
        if (!isRecord(object)) throw new Error("expected a Kubernetes object");
        const { apiVersion, kind, metadata } = object;
        if (typeof apiVersion !== "string" || !apiVersion || typeof kind !== "string" || !kind) {
          throw new Error("expected a Kubernetes object with apiVersion and kind");
        }
        const annotations = isRecord(metadata) ? metadata.annotations : undefined;
        if (!isCrd && isRecord(annotations) && Object.hasOwn(annotations, "helm.sh/hook")) continue;
        const target = isCrd ? definitions : resources;
        target.push({ source, object: object as RenderedResource["object"], json: text });
      }
    } catch (error) {
      throw new Error(`Cannot read resource from ${source}: ${errorMessage(error)}`, { cause: error });
    }
  }
  for (const { source, content } of crds) collect(source, content, true);
  for (const [source, content] of manifestFiles(templates)) {
    for (const document of splitManifests(content)) collect(source, document, false);
  }
  return definitions.concat(sortByKind(resources, ({ object }) => object.kind, installRank));
}

function collectRenderedDocuments(rendered: ReadonlyMap<string, string>, options: FormatRenderedChartOptions): RenderedDocuments {
  const { templates, crds } = partitionRenderedFiles(rendered, options.includeNotes);
  const { hooks, manifests } = sortManifests(templates, options);
  return {
    crds,
    manifests,
    hooks: options.skipHooks ? [] : hooks.filter((hook) => !(options.skipTests && isTestHook(hook))),
  };
}

export function isTestHook(hook: RenderedHook): boolean {
  return hook.events.includes("test");
}

export async function writeRenderedChart(
  rendered: ReadonlyMap<string, string>,
  options: WriteRenderedChartOptions,
): Promise<string[]> {
  const { crds, manifests, hooks } = collectRenderedDocuments(rendered, options);
  const releaseDirectory = options.useReleaseName ? options.releaseName ?? "release-name" : "";
  const written = new Set<string>();
  const outputPaths: string[] = [];
  const write = async (directory: string, source: string, content: string, append: boolean): Promise<void> => {
    outputPaths.push(await writeRenderedFile({ outputDir: options.outputDir, directory, source, content, append }));
    written.add(source);
  };
  await mkdir(options.outputDir, { recursive: true });
  // Helm leaves the release name out of the path of a CRD.
  for (const { source, content } of crds) await write("", source, content, written.has(source));
  for (const { source, content } of manifests) await write(releaseDirectory, source, content, written.has(source));
  for (const hook of hooks) {
    const exists = await pathExists(path.join(options.outputDir, releaseDirectory, hook.path));
    await write(releaseDirectory, hook.path, hook.manifest, exists);
  }
  return outputPaths;
}

export interface RenderedFile {
  readonly outputDir: string;
  /** A directory inside outputDir, or an empty string. */
  readonly directory: string;
  readonly source: string;
  readonly content: string;
  readonly append: boolean;
}

/** Writes one rendered document below outputDir and returns its path. It never follows symbolic links out of there. */
export async function writeRenderedFile(file: RenderedFile): Promise<string> {
  await mkdir(file.outputDir, { recursive: true });
  const outputRoot = await realpath(file.outputDir);
  const base = path.resolve(outputRoot, file.directory);
  ensurePathWithin(outputRoot, base);
  const outputPath = path.resolve(base, file.source);
  ensurePathWithin(base, outputPath);
  await mkdir(path.dirname(outputPath), { recursive: true });
  ensurePathWithin(outputRoot, await realpath(path.dirname(outputPath)));
  if (await isSymbolicLink(outputPath)) throw new Error(`render output target ${outputPath} is a symbolic link`);
  await writeFile(outputPath, formatManifest(file.source, file.content), { flag: file.append ? "a" : "w" });
  return path.join(file.outputDir, file.directory, file.source);
}

async function isSymbolicLink(fileName: string): Promise<boolean> {
  try {
    return (await lstat(fileName)).isSymbolicLink();
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

export async function pathExists(fileName: string): Promise<boolean> {
  try {
    await lstat(fileName);
    return true;
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

function ensurePathWithin(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`render output path ${JSON.stringify(target)} is outside ${JSON.stringify(root)}`);
  }
}

function isMissingPath(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function validateKubeVersion(chart: HelmChart, kubeVersion: KubeVersion): void {
  const constraint = chart.metadata.kubeVersion;
  if (constraint && !isCompatibleRange(constraint, getComparableVersion(kubeVersion))) {
    throw new Error(`chart requires kubeVersion: ${constraint} which is incompatible with Kubernetes ${kubeVersion.version}`);
  }
}
