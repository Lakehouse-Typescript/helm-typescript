import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareChart } from "../src/charts/chart-values.js";
import { loadChart, type HelmChart } from "../src/charts/chart.js";
import { decodeHelmYaml, goAny } from "../src/compat/encoding/go-decode.js";
import { compileFileGlob } from "../src/compat/go-match.js";
import { compareVersions, formatVersion, parseConstraint, parseStrictVersion, parseVersion, satisfiesConstraint, type Version } from "../src/compat/go-semver.js";
import { bytesToGoString } from "../src/compat/go-string.js";
import { encodeYaml, encodeYamlPretty } from "../src/compat/yaml/go-yaml-emitter.js";
import { writeYamlDocuments } from "../src/compat/yaml/go-yaml-node-writer.js";
import { parseCommentedYaml } from "../src/compat/yaml/go-yaml-parser.js";
import { decodeYaml, yamlToJsonValue } from "../src/compat/yaml/go-yaml.js";
import { HelmLog } from "../src/helm-log.js";
import { getKubernetesNamespace, loadKubernetesConnection, type KubernetesConnection } from "../src/kubernetes/kubernetes-config.js";
import { createKubernetesPatch } from "../src/kubernetes/kubernetes-merge.js";
import { isReady } from "../src/kubernetes/kubernetes-ready.js";
import type { KubernetesObjects } from "../src/kubernetes/kubernetes-resources.js";
import { computeStatus } from "../src/kubernetes/kubernetes-status.js";
import { formatDuration, KubernetesTablePrinter } from "../src/kubernetes/kubernetes-table.js";
import { parseLabelSelector } from "../src/kubernetes/label-selector.js";
import { sortManifests } from "../src/templates/manifests.js";
import { parsePluginMetadata } from "../src/plugins/plugin-metadata.js";
import { mergeFiles, splitFiles } from "../src/templates/post-render-files.js";
import { decodeReleaseRecord } from "../src/releases/release-record.js";
import { formatReleaseAllTemplate } from "../src/releases/release-template.js";
import { renderChart, renderPreparedChart } from "../src/templates/render.js";
import { formatRepositoryFile, parseRepositoryFile } from "../src/repositories/repository-file.js";
import { formatRepositoryIndex, parseRepositoryIndex } from "../src/repositories/repository-index.js";
import { validateChartSchemas, validateSingleSchema } from "../src/schema/schema.js";
import { parseStrvalsInto, type StrvalsMode } from "../src/charts/strvals.js";
import { parseHelmValues, type Values } from "../src/yaml.js";

/*
 * How helm-typescript answers the cases that scripts/go-tools/run-cases answers with Helm's own code. Both have to
 * return the same text or structure, or fail with the same message.
 */

type JsonObject = Readonly<Record<string, unknown>>;

interface KubernetesObject extends JsonObject {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: { readonly name: string; readonly namespace?: string; readonly labels?: Readonly<Record<string, string>> };
}

interface YamlText {
  readonly text?: string;
  readonly base64?: string;
  readonly strict?: boolean;
}

interface PatchInput {
  readonly previous: JsonObject;
  readonly target: JsonObject;
  readonly live: JsonObject;
  readonly usesLiveCustomResource?: boolean;
}

interface KubeconfigInput {
  readonly files: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly kubeConfig?: string;
}

const ignore = (): void => undefined;
const readText = ({ text = "", base64 }: YamlText): string => base64 === undefined ? text : bytesToGoString(Buffer.from(base64, "base64"));

function createChart(template: string, values: Values): HelmChart {
  return {
    path: "c", metadata: { name: "c", version: "0.1.0", apiVersion: "v2", appVersion: "1.0" }, values, dependencies: [],
    templates: [{ name: "templates/t.yaml", data: Buffer.from(template) }], files: [], raw: new Map(),
  };
}

async function renderTemplate({ template, values = "" }: { readonly template: string; readonly values?: string }): Promise<string> {
  const files = await renderChart(createChart(template, parseHelmValues(values)), { name: "r", namespace: "ns", revision: 1, isInstall: true });
  return files.get("c/templates/t.yaml") ?? "";
}

async function withFiles<T>(files: Readonly<Record<string, string>>, action: (directory: string) => T | Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-case-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(directory, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text.replaceAll("$DIR", directory));
    }
    return await action(directory);
  } finally {
    await rm(directory, { recursive: true });
  }
}

function describeVersions({ version, other }: { readonly version: string; readonly other: string }): readonly string[] {
  const answer: string[] = [];
  const add = (parse: () => Version): Version | undefined => {
    try {
      const result = parse();
      answer.push(`${formatVersion(result)}, ${[result.prerelease, result.metadata, result.original].map((text) => JSON.stringify(text)).join(", ")}`);
      return result;
    } catch (error) {
      answer.push(`error: ${(error as Error).message}`);
      return undefined;
    }
  };
  add(() => parseStrictVersion(version));
  const [left, right] = [add(() => parseVersion(version)), add(() => parseVersion(other))];
  if (left && right) answer.push(String(compareVersions(left, right)));
  return answer;
}

function describeConnection(connection: KubernetesConnection): JsonObject {
  const { server, proxyUrl, disableCompression, tls, token, tokenFile, username, password, impersonation, exec, execClusterConfig, authProvider } = connection;
  const data = (file: string, content: Buffer): readonly string[] => [file, content.toString("base64")];
  return {
    server, disableCompression, hasProxy: proxyUrl !== "", ca: data(tls.caFile, tls.caData), cert: data(tls.certFile, tls.certData), key: data(tls.keyFile, tls.keyData),
    serverName: tls.serverName, insecure: tls.insecure, token, tokenFile, username, password, impersonation,
    ...(exec && { exec, ...(execClusterConfig !== undefined && { execClusterConfig }) }), ...(authProvider && { authProvider }),
  };
}

function loadKubeconfig({ files, env = {}, kubeConfig = "" }: KubeconfigInput): Promise<unknown> {
  return withFiles(files, (directory) => {
    const expand = (text: string): string => text.replaceAll("$DIR", directory);
    const previous = { ...process.env };
    try {
      for (const name of Object.keys(process.env)) if (/^(?:HELM_|KUBE)/u.test(name)) delete process.env[name];
      for (const [name, value] of Object.entries(env)) process.env[name] = expand(value);
      const options = kubeConfig === "" ? {} : { kubeConfig: expand(kubeConfig) };
      const answer: Record<string, unknown> = {};
      const attempt = (field: string, errorField: string, action: () => unknown): void => {
        try {
          answer[field] = action();
        } catch (error) {
          answer[errorField] = (error as Error).message;
        }
      };
      attempt("namespace", "namespaceError", () => getKubernetesNamespace(options));
      attempt("connection", "error", () => describeConnection(loadKubernetesConnection(options)));
      return JSON.parse(JSON.stringify(answer).replaceAll(directory, "$DIR"));
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, previous);
    }
  });
}

/** Renders a chart like `helm template`. The answer has the log lines without their times, sorted. */
async function renderChartFiles({ files, values = "" }: { readonly files: Readonly<Record<string, string>>; readonly values?: string }): Promise<JsonObject> {
  const log: string[] = [];
  const onWarning = (text: string): void => { log.push(...text.split("\n").filter((line) => line !== "").map((line) => line.replace(/^(?:time=\S+|\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d) /u, ""))); };
  const render = (directory: string): Promise<ReadonlyMap<string, string>> => loadChart(directory, { onWarning }).then((chart) => {
    const prepared = prepareChart(chart, parseHelmValues(values), { onWarning });
    const problem = validateChartSchemas(prepared.chart, prepared.values, { onWarning, onDebug: ignore });
    if (problem !== undefined) throw new Error(problem);
    return renderPreparedChart(prepared, { name: "r", namespace: "ns", onWarning });
  });
  const answer = await withFiles(files, render).then((rendered) => ({ files: Object.fromEntries(rendered) }), (error: Error) => ({ error: error.message }));
  return { ...answer, log: log.sort() };
}

/** Asks for the readiness of an object in a cluster that only has this object and the others. */
async function checkReadiness({ object, others = [] }: { readonly object: KubernetesObject; readonly others?: readonly KubernetesObject[] }): Promise<string> {
  const find = (kind: string, namespace: string | undefined, selector = ""): readonly KubernetesObject[] => {
    const matches = parseLabelSelector(selector);
    return others.filter((other) => other.kind === kind && other.metadata.namespace === namespace && matches(other.metadata.labels ?? {}));
  };
  const objects = {
    get: async () => object,
    refresh: async () => undefined,
    findPods: async (namespace: string, { labelSelector }: { readonly labelSelector?: string }) => find("Pod", namespace, labelSelector),
    client: { request: async ({ query }: { readonly query: { readonly labelSelector?: string } }) => ({ body: { items: find("ReplicaSet", object.metadata.namespace, query.labelSelector) } }) },
  } as unknown as KubernetesObjects;
  const [version = "", group = ""] = object.apiVersion.split("/").reverse();
  const { name, namespace = "" } = object.metadata;
  const resource = { mapping: { group, version, kind: object.kind }, name, namespace, object } as unknown as Parameters<typeof isReady>[1];
  return String(await isReady(objects, resource, { includesJobs: true, log: new HelmLog({ onWarning: ignore }) }));
}

/** Leaves out the fields of a configuration that say nothing. */
function withoutZeros(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutZeros);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]): [string, unknown] => [key, withoutZeros(field)]).filter(([, field]) =>
    !(field === undefined || field === null || field === "" || field === 0 || field === 0n || field === false || typeof field === "object" && Object.keys(field).length === 0)));
}

function loadPluginFile({ text }: { readonly text: string }): JsonObject {
  const { apiVersion, name, version, type, runtime, sourceURL = "", config, runtimeConfig } = parsePluginMetadata(text);
  return { apiVersion, name, version, type, runtime, sourceURL, config: withoutZeros(config), runtimeConfig: withoutZeros(runtimeConfig) };
}

const defineAreas = <Inputs extends Record<string, unknown>>(areas: { readonly [Area in keyof Inputs]: (input: Inputs[Area]) => unknown }): Readonly<Record<string, (input: unknown) => unknown>> =>
  areas as Readonly<Record<string, (input: unknown) => unknown>>;

export const goAreas = defineAreas({
  "chart-rendering": renderChartFiles,
  "file-globs": ({ pattern, names }: { readonly pattern: string; readonly names: readonly string[] }) => {
    const glob = compileFileGlob(pattern);
    return names.map((name) => glob.test(name));
  },
  "kubeconfigs": loadKubeconfig,
  "label-selectors": ({ selector, labels }: { readonly selector: string; readonly labels: readonly Readonly<Record<string, string>>[] }) => labels.map(parseLabelSelector(selector)),
  "manifest-sorting": ({ files }: { readonly files: Readonly<Record<string, string>> }) => {
    const { hooks, manifests } = sortManifests(new Map(Object.entries(files)), { onWarning: ignore });
    // Go leaves out a weight of zero, and empty texts and lists.
    const compact = (hook: object): object => Object.fromEntries(Object.entries(hook).filter(([, value]) => value !== 0 && value !== "" && !(Array.isArray(value) && value.length === 0)));
    return { hooks: hooks.map((hook) => ({ ...compact(hook), last_run: { phase: "" } })), manifests: manifests.map(({ source, content }) => ({ source, content })) };
  },
  "object-ages": ({ seconds }: { readonly seconds: number }) => formatDuration(seconds * 1000),
  "object-readiness": checkReadiness,
  "object-status": ({ object }: { readonly object: KubernetesObject }) => {
    try {
      const { status, message } = computeStatus(object);
      return `${status}: ${message}`;
    } catch {
      throw new Error("unknown");
    }
  },
  "object-tables": ({ objects }: { readonly objects: readonly JsonObject[] }) => {
    const printer = new KubernetesTablePrinter();
    return objects.map((object) => printer.print(object)).join("");
  },
  "patches": ({ previous, target, live, usesLiveCustomResource = false }: PatchInput) => createKubernetesPatch(previous, target, live, { usesLiveCustomResource }).document,
  "plugin-files": loadPluginFile,
  "post-rendering": ({ files }: { readonly files: Readonly<Record<string, string>> }) => {
    const merged = mergeFiles(new Map(Object.entries(files)));
    return { merged, files: Object.fromEntries(splitFiles(merged)) };
  },
  "release-templates": ({ release, template }: { readonly release: JsonObject; readonly template: string }) =>
    formatReleaseAllTemplate({ ...decodeReleaseRecord(Buffer.from(JSON.stringify(release)).toString("base64")), labels: { a: "b" } }, template),
  "repository-files": ({ text }: { readonly text: string }) => formatRepositoryFile(parseRepositoryFile(text)),
  "repository-indexes": ({ text }: { readonly text: string }) => {
    try {
      return formatRepositoryIndex(parseRepositoryIndex(Buffer.from(text), "FILE", ignore), "yaml");
    } catch (error) {
      throw new Error(`error loading FILE: ${(error as Error).message}`, { cause: error });
    }
  },
  "schemas": ({ schema, values }: { readonly schema: string; readonly values: string }) => {
    const result = validateSingleSchema(Buffer.from(schema), (decodeHelmYaml(values, { kind: "map", element: goAny, name: "common.Values" }) ?? {}) as Values, { onWarning: ignore });
    const problem = "error" in result ? result.error : result.errors.map((line) => `${line}\n`).join("");
    if (problem !== "") throw new Error(problem);
    return "valid";
  },
  "set-values": async ({ mode, text }: { readonly mode: StrvalsMode; readonly text: string }) => {
    const values: Values = {};
    await parseStrvalsInto(values, text, mode);
    return values;
  },
  "template-functions": renderTemplate,
  "template-syntax": renderTemplate,
  "toml": renderTemplate,
  "version-constraints": ({ constraint, version }: { readonly constraint: string; readonly version: string }) => {
    const parsed = parseConstraint(constraint);
    return String(satisfiesConstraint(parseVersion(version), parsed));
  },
  "versions": describeVersions,
  "yaml-comments": (input: YamlText) => {
    const document = parseCommentedYaml(readText(input));
    return document === undefined ? "" : writeYamlDocuments([document]);
  },
  "yaml-reading": (input: YamlText) => yamlToJsonValue(decodeYaml(readText(input), { strict: input.strict ?? false })) ?? null,
  "yaml-writing": ({ value, pretty = false }: { readonly value: unknown; readonly pretty?: boolean }) => (pretty ? encodeYamlPretty : encodeYaml)(value),
});
