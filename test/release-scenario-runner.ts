import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createKubeconfig, startFakeCluster, type FakeCluster, type FakeClusterOptions, type FakeRequest, type JsonObject } from "./fake-cluster.js";

export interface ScenarioStep {
  readonly args: readonly string[];
  /** Files that change before the command runs. */
  readonly files?: Readonly<Record<string, string>>;
  readonly change?: (cluster: FakeCluster) => void;
  /** Presses Ctrl+C soon after this request. */
  readonly interruptAfter?: (request: FakeRequest) => boolean;
}

/** Commands that run one after the other against a cluster of their own. */
export interface Scenario {
  readonly files: Readonly<Record<string, string>>;
  readonly cluster?: Omit<FakeClusterOptions, "decodeBody" | "onRequest">;
  readonly env?: Readonly<Record<string, string>>;
  readonly steps: readonly (ScenarioStep | readonly string[])[];
}

/** The file with what the real Helm does in a scenario. */
export const getRecordingFile = (name: string): URL => new URL(`../../test/fixtures/helm-v4.3.3/releases/${name.replaceAll(" ", "-")}.txt`, import.meta.url);

const interruptDelayMs = 400;
const commandTimeoutMs = 60_000;

/** Runs a scenario with a Helm command, and describes everything that can be seen of it: output, requests and objects. */
export async function runScenario(command: readonly string[], scenario: Scenario, decodeBody?: FakeClusterOptions["decodeBody"]): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-scenario-"));
  let onRequest: (request: FakeRequest) => void = () => undefined;
  const cluster = await startFakeCluster({ ...scenario.cluster, ...(decodeBody === undefined ? {} : { decodeBody }), onRequest: (request) => onRequest(request) });
  const parts: string[] = [];
  try {
    const kubeconfig = path.join(root, "kubeconfig");
    await writeFile(kubeconfig, createKubeconfig(cluster.url), { mode: 0o600 });
    const env = {
      PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: "C.UTF-8", TZ: "UTC", KUBECONFIG: kubeconfig,
      HELM_CACHE_HOME: path.join(root, "cache"), HELM_CONFIG_HOME: path.join(root, "config"), HELM_DATA_HOME: path.join(root, "data"), ...scenario.env,
    };
    await writeFiles(root, scenario.files);
    for (const step of scenario.steps) {
      const { args, files = {}, change, interruptAfter } = "args" in step ? step : { args: step };
      await writeFiles(root, files);
      change?.(cluster);
      const start = cluster.requests.length;
      const child = spawn(command[0] ?? "", [...command.slice(1), ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: commandTimeoutMs, killSignal: "SIGKILL" });
      onRequest = (request) => {
        if (interruptAfter?.(request)) setTimeout(() => child.kill("SIGINT"), interruptDelayMs);
      };
      const output = { stdout: "", stderr: "" };
      child.stdout.setEncoding("utf8").on("data", (text: string) => { output.stdout += text; });
      child.stderr.setEncoding("utf8").on("data", (text: string) => { output.stderr += text; });
      const code = await new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
      parts.push([
        `$ helm ${args.join(" ")}`, `exit ${code}`,
        ...splitLines(output.stdout).map((line) => `  ${line}`), ...splitLines(output.stderr).map((line) => `! ${line}`),
        ...describeRequests(cluster.requests.slice(start)),
      ].join("\n"));
    }
    parts.push(["objects", ...cluster.listObjects().map((object) => JSON.stringify(simplify(object))).sort()].join("\n"));
  } finally {
    await cluster.close();
    await rm(root, { recursive: true, force: true });
  }
  return hideVariableTexts(`${parts.join("\n\n")}\n`.replaceAll(root, "ROOT").replaceAll(cluster.url, "http://cluster"));
}

const splitLines = (text: string): string[] => text === "" ? [] : text.replace(/\n$/u, "").split("\n");

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

/** Replaces times and the few things that Helm does in a random order or that helm-typescript does its own way on purpose. */
function hideVariableTexts(text: string): string {
  return text
    .replace(/LAST DEPLOYED: .*/gu, "LAST DEPLOYED: TIME")
    .replace(/time=\S+ /gu, "")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/gu, "TIME")
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? [+-]\d{4} \w+/gu, "TIME")
    .replace(/(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \w{3} +\d+ \d\d:\d\d:\d\d \d{4}/gu, "TIME")
    .replace(/(modifiedAt\W+)\d{10}/gu, "$1SECONDS")
    .replace(/\bweb-\d{10}\b/gu, "web-SECONDS")
    .replace(/UPDATED +\t/gu, "UPDATED\t")
    .replaceAll("Helm/4.3.3", "Helm/4.3")
    // Helm logs what hooks write as one line, which makes longer texts unreadable.
    .replace(/! level=INFO msg="(log of [^"]*)"/gu, "! $1")
    // The kinds in the status of a release have no fixed order in Helm. A kind has no heading when the one before it had the same, and the width of columns depends on the order too.
    .replace(/ {2}RESOURCES:\n(?: {2}.*\n)*?(?= {2}\n {2}(?:\n|[A-Z]))/gu, (section) => {
      const [heading = "", ...kinds] = section.split(/(?: {2}\n)*(?= {2}==> )/u);
      return heading + kinds.map((kind) => kind.replace(/^ {2}NAME +AGE\n/mu, "").replace(/ {3,}/gu, "   ").trimEnd()).sort().join("\n") + "\n";
    });
}

function describeRequests(requests: readonly FakeRequest[]): string[] {
  const lines: string[] = [];
  let group: { readonly key: string; readonly lines: string[] } | undefined;
  for (const request of requests.filter(isInteresting)) {
    const { method, path: url, headers, body } = request;
    // Requests for objects of one kind are sent at the same time, so their order is not fixed. The steps of a release are.
    const isRelease = url.includes("/secrets") || url.includes("/configmaps/sh.helm");
    const key = isRelease ? String(lines.length) : [method, method === "GET" ? "" : url.replace(/\/[^/]+$/u, ""), headers["content-type"]].join(" ");
    if (group?.key !== key) {
      lines.push(...group?.lines.sort() ?? []);
      group = { key, lines: [] };
    }
    const type = (headers["content-type"] ?? "").replace("application/vnd.kubernetes.protobuf", "application/json");
    const query = Object.entries(request.query).filter(([name]) => !["timeout", "timeoutSeconds"].includes(name)).map((entry) => entry.join("="));
    // Helm reads its flags twice and sends every group twice, which means the same.
    const user = [...new Set(["impersonate-user", "impersonate-group"].flatMap((name) => String(headers[name] ?? "").split(", ")))].join(" ").trim();
    group.lines.push([
      `> ${method} ${url}${query.length === 0 ? "" : `?${query.join("&")}`}`, ...(user === "" ? [] : [`as ${user}`]),
      ...(body === undefined || isRelease && method === "DELETE" ? [] : [type, JSON.stringify(simplify(body as JsonObject))]), `-> ${request.code}`,
    ].join(" "));
  }
  lines.push(...group?.lines.sort() ?? []);
  return lines;
}

/** Leaves out how a client finds out what the cluster has, and how it reads releases and waits. Clients may do that in their own way. */
function isInteresting({ method, path: url, query }: FakeRequest): boolean {
  if (method !== "GET") return true;
  return !/^\/(?:version|openapi.*|api|apis|api\/[^/]+|apis\/[^/]+\/[^/]+)$/u.test(url) && !/\/(?:replicasets|customresourcedefinitions)$/u.test(url) &&
    !url.includes("/secrets/sh.helm.") && !url.includes("/configmaps/sh.helm.") && !query.labelSelector?.includes("owner=helm") && query.watch === undefined && query.limit === undefined;
}

/** Shortens a request or object to what matters, with the keys in order. */
function simplify(content: JsonObject): unknown {
  if (!("metadata" in content)) return sortKeys(content);
  const { resourceVersion: _resourceVersion, uid: _uid, creationTimestamp: _time, managedFields, ...metadata } = content.metadata as JsonObject;
  const fields = managedFields === undefined ? {} : { managers: (managedFields as JsonObject[]).map(({ manager, operation }) => `${String(manager)} ${String(operation)}`) };
  const { data, status: _status, ...others } = content;
  const labels = metadata.labels as JsonObject | undefined;
  if (/^sh\.helm\.release\./u.test(String(metadata.name))) {
    // Helm copies the time of the last change to new releases by mistake.
    const { modifiedAt: _modifiedAt, createdAt: _createdAt, ...rest } = labels ?? {};
    return sortKeys({ ...others, metadata: { ...metadata, ...fields, labels: rest }, release: describeRelease(String((data as JsonObject).release), content.kind === "Secret") });
  }
  const { spec, ...named } = others;
  return sortKeys({ ...named, metadata: { ...metadata, ...fields }, ...(data === undefined ? {} : { data }), ...(spec === undefined || Object.keys(spec as object).length === 0 ? {} : { spec }) });
}

function describeRelease(text: string, isSecret: boolean): JsonObject {
  const release = JSON.parse(gunzipSync(Buffer.from(isSecret ? Buffer.from(text, "base64").toString("latin1") : text, "base64")).toString("utf8")) as JsonObject;
  const { chart, hooks, manifest, info, ...others } = release;
  const { first_deployed: _first, last_deployed: _last, notes: _notes, ...facts } = info as JsonObject;
  const { templates, files, modtime: _modtime, schemamodtime: _schemaTime, ...content } = chart as JsonObject;
  const getNames = (list: unknown): unknown => list === null ? null : (list as JsonObject[]).map(({ name }) => name);
  return {
    ...others,
    info: facts,
    chart: { ...content, templates: getNames(templates), files: getNames(files) },
    hooks: (hooks as { name: string; last_run: { phase: string } }[] | undefined)?.map(({ name, last_run: { phase } }) => `${name} ${phase}`.trimEnd()),
    manifest: String(manifest ?? "").match(/^# Source: .*$/gmu),
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1).map(([name, item]) => [name, sortKeys(item)]));
}
