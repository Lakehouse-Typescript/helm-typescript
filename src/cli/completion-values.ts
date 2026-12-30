import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { getIndexCachePath } from "../charts/chart-downloader.js";
import type { CommandPath } from "./cli-commands.js";
import type { CommandContext } from "./cli-context.js";
import { getHelmEnvironment } from "./environment.js";
import { isMissingFile } from "../compat/go-errors.js";
import { defaultRepositoryCachePath } from "../helm-paths.js";
import { listChartRepositories } from "../repositories/repositories.js";
import { getChartVersions, loadRepositoryIndex } from "../repositories/repository-index.js";

/** Tells the shell what to do with the suggestions. The numbers can be added up. */
export const completionDirective = { default: 0, error: 1, noSpace: 2, noFiles: 4 } as const;

export interface Completion {
  /** A description can follow the suggested text after a tab. */
  readonly suggestions: readonly string[];
  readonly directive: number;
}

export interface CompletionInput {
  readonly options: Readonly<Record<string, unknown>>;
  /** The complete arguments before the one that is being typed. */
  readonly positionals: readonly string[];
  readonly typed: string;
  readonly connection: CommandContext["connection"];
}

type CompletionSource = (input: CompletionInput) => Completion | Promise<Completion>;

const onlyValues = (suggestions: readonly string[]): Completion => ({ suggestions, directive: completionDirective.noFiles });
const files: Completion = { suggestions: [], directive: completionDirective.default };
const nothing = onlyValues([]);
const noMoreArguments = onlyValues(["_activeHelp_ This command does not take any more arguments (but may accept flags)."]);

/** Uses one source for each argument, and none for further arguments. */
function forEachArgument(...sources: readonly CompletionSource[]): CompletionSource {
  return (input) => sources[input.positionals.length]?.(input) ?? noMoreArguments;
}

const completeOneFile = forEachArgument(() => files);
const completeOneRelease = forEachArgument(completeRelease);
const completeOneChart = forEachArgument((input) => completeChart(input, true));
const completeNameAndChart: CompletionSource = (input) =>
  input.positionals.length === (input.options.generateName ? 0 : 1) ? completeChart(input, true) : nothing;

const argumentSources: Readonly<Partial<Record<CommandPath, CompletionSource>>> = {
  create: completeOneFile,
  verify: completeOneFile,
  "repo index": completeOneFile,
  "plugin install": completeOneFile,

  docs: () => noMoreArguments,
  list: () => noMoreArguments,
  version: () => noMoreArguments,
  "repo list": () => noMoreArguments,
  "plugin list": () => noMoreArguments,
  "completion bash": () => noMoreArguments,
  "completion fish": () => noMoreArguments,
  "completion powershell": () => noMoreArguments,
  "completion zsh": () => noMoreArguments,

  env: forEachArgument(() => onlyValues(Object.keys(getHelmEnvironment()).sort())),

  "get all": completeOneRelease,
  "get hooks": completeOneRelease,
  "get manifest": completeOneRelease,
  "get metadata": completeOneRelease,
  "get notes": completeOneRelease,
  "get values": completeOneRelease,
  history: completeOneRelease,
  status: completeOneRelease,
  test: completeOneRelease,
  uninstall: completeRelease,
  rollback: forEachArgument(completeRelease, completeRevision),
  upgrade: forEachArgument(completeRelease, (input) => completeChart(input, true)),

  install: completeNameAndChart,
  template: completeNameAndChart,
  pull: (input) => input.positionals.length === 0 ? completeChart(input, false) : nothing,
  "show all": completeOneChart,
  "show chart": completeOneChart,
  "show crds": completeOneChart,
  "show readme": completeOneChart,
  "show values": completeOneChart,

  push: forEachArgument(
    () => files,
    () => ({ suggestions: ["oci://"], directive: completionDirective.noFiles + completionDirective.noSpace }),
  ),
  "registry login": () => nothing,
  "registry logout": () => nothing,

  "repo add": forEachArgument(() => nothing, () => nothing),
  "repo remove": completeRepositories,
  "repo update": completeRepositories,
  "plugin uninstall": completePlugins,
  "plugin update": completePlugins,
};

/** Suggests the next argument of a command. */
export async function completeArgument(command: CommandPath, input: CompletionInput): Promise<Completion> {
  return await argumentSources[command]?.(input) ?? files;
}

/** Suggests the value of a flag. */
export async function completeFlagValue(command: CommandPath | "", flagName: string, input: CompletionInput): Promise<Completion> {
  const { positionals, options } = input;
  switch (flagName) {
    case "color":
    case "colour":
      return onlyValues(["never", "auto", "always"]);
    case "namespace":
      return completeNamespace(input);
    case "kube-context":
      return completeKubeContext(input);
    case "output":
      return onlyValues([
        "json\tOutput result in JSON format",
        "table\tOutput result in human-readable format",
        "yaml\tOutput result in YAML format",
      ]);
    case "revision":
      return positionals.length === 1 ? completeRevision(input) : nothing;
    case "type":
      return command === "docs" ? onlyValues(["bash", "man", "markdown"]) : files;
    case "version": {
      if (command === "package" || command === "plugin install" || command === "search repo") return files;
      const needsName = command === "upgrade" || (command === "install" || command === "template") && !options.generateName;
      return positionals.length === (needsName ? 2 : 1) ? completeChartVersion(positionals.at(-1) ?? "") : nothing;
    }
    default:
      return files;
  }
}

async function completeRelease({ connection, positionals }: CompletionInput): Promise<Completion> {
  try {
    const { listReleases } = await import("../releases/release-list.js");
    const releases = await listReleases({ ...connection, max: 0 });
    return onlyValues(releases
      .filter(({ name }) => !positionals.includes(name))
      .map(({ name, chart, status }) => `${name}\t${chart} -> ${status}`));
  } catch {
    return files;
  }
}

async function completeRevision({ connection, positionals: [releaseName = ""] }: CompletionInput): Promise<Completion> {
  try {
    const { listReleaseHistory } = await import("../releases/release-history.js");
    const history = await listReleaseHistory({ ...connection, releaseName, max: Number.MAX_SAFE_INTEGER });
    return onlyValues(history.map(({ revision, app_version: appVersion, chart }) => `${revision}\tApp: ${appVersion}, Chart: ${chart}`));
  } catch {
    return { suggestions: [], directive: completionDirective.error };
  }
}

async function completeNamespace({ connection }: CompletionInput): Promise<Completion> {
  try {
    const { getKubernetesClient } = await import("../kubernetes/kubernetes-http.js");
    const { body } = await getKubernetesClient(connection).request({ path: "/api/v1/namespaces", query: { timeoutSeconds: 3 } });
    const { items = [] } = body as { readonly items?: readonly { readonly metadata?: { readonly name?: string } }[] };
    return onlyValues(items.map(({ metadata }) => metadata?.name ?? ""));
  } catch {
    return files;
  }
}

async function completeKubeContext({ connection }: CompletionInput): Promise<Completion> {
  try {
    const { listKubernetesContexts } = await import("../kubernetes/kubernetes-config.js");
    return onlyValues(Array.from(listKubernetesContexts(connection), ([name, { cluster }]) => `${name}\t${cluster}`));
  } catch {
    return nothing;
  }
}

async function completeRepositories({ positionals }: CompletionInput): Promise<Completion> {
  const repositories = await listChartRepositories();
  return onlyValues(repositories.filter(({ name }) => !positionals.includes(name)).map(({ name, url }) => `${name}\t${url}`));
}

async function completePlugins({ positionals }: CompletionInput): Promise<Completion> {
  try {
    const { listInstalledPlugins } = await import("../plugins/plugin-loader.js");
    return onlyValues((await listInstalledPlugins())
      .filter(({ name, type }) => type === "cli/v1" && !positionals.includes(name))
      .map(({ name, config: { shortHelp } }) => `${name}\t${typeof shortHelp === "string" ? shortHelp : ""}`));
  } catch {
    return nothing;
  }
}

/** Suggests repositories, their charts, and the other ways to name a chart. */
async function completeChart({ typed }: CompletionInput, includesFiles: boolean): Promise<Completion> {
  const suggestions: string[] = [];
  let isPrefix = false;
  for (const { name, url } of await listChartRepositories()) {
    if (typed.startsWith(`${name}/`)) {
      suggestions.push(...(await listRepositoryCharts(name)).map((chart) => `${name}/${chart}`));
      isPrefix = false;
      break;
    }
    if (name.startsWith(typed)) {
      suggestions.push(`${name}/\t${url}`);
      isPrefix = true;
    }
  }
  for (const prefix of ["oci://\tChart OCI prefix", "https://\tChart URL prefix", "http://\tChart URL prefix", "file://\tChart local URL prefix"]) {
    if (!prefix.startsWith(typed)) continue;
    suggestions.push(prefix);
    isPrefix = true;
  }

  // The shell only adds file names itself when there are no other suggestions.
  if (includesFiles && typed === "") {
    suggestions.push("./\tRelative path prefix to local chart", "/\tAbsolute path prefix to local chart");
  } else if (includesFiles && suggestions.length > 0) {
    const fileNames = await readdir(".").catch(() => []);
    suggestions.push(...fileNames.filter((name) => name.startsWith(typed)).sort());
  }
  return {
    suggestions,
    directive: (isPrefix ? completionDirective.noSpace : 0) + (includesFiles ? 0 : completionDirective.noFiles),
  };
}

async function listRepositoryCharts(repositoryName: string): Promise<readonly string[]> {
  try {
    const names = await readFile(path.join(defaultRepositoryCachePath(), `${repositoryName}-charts.txt`), "utf8");
    return names.replace(/\r?\n$/u, "").split(/\r?\n/u);
  } catch (error) {
    if (!isMissingFile(error)) return [];
  }
  try {
    return Object.keys((await loadRepositoryIndex(getIndexCachePath(repositoryName))).entries);
  } catch {
    return [];
  }
}

async function completeChartVersion(chartReference: string): Promise<Completion> {
  const [repositoryName = "", chartName, ...others] = chartReference.split("/");
  if (chartName === undefined || others.length > 0) return nothing;
  try {
    const versions = getChartVersions(await loadRepositoryIndex(getIndexCachePath(repositoryName)), chartName) ?? [];
    return onlyValues(versions.map(({ version, appVersion, created, deprecated }) =>
      `${version}\t${appVersion ? `App: ${appVersion}, ` : ""}Created: ${formatCreatedDate(created)} ${deprecated ? "(deprecated)" : ""}`));
  } catch {
    return nothing;
  }
}

/** Formats the date of an RFC 3339 time in the time zone that it was written in. */
function formatCreatedDate(time = "0001-01-01T00:00:00Z"): string {
  const [year = "", month, day] = time.slice(0, 10).split("-");
  const monthName = new Date(Date.UTC(2000, Number(month) - 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  return `${monthName} ${Number(day)}, ${year}`;
}
