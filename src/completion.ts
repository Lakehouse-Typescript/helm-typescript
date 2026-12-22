import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { getCommandHelpSnapshot } from "./command-help-snapshots.js";
import { createHelmKubeConfig, getHelmKubeRateLimitOptions, installHelmKubeTransport, KubernetesReleaseStorage } from "./release-storage.js";
import { listInstalledPlugins } from "./plugins.js";
import { defaultRepositoryCachePath, listChartRepositories, loadRepositoryIndexFile } from "./repositories.js";

export type CompletionShell = "bash" | "fish" | "powershell" | "zsh";

const rootCommands = [
  "completion", "create", "dependency", "env", "get", "help", "history", "install", "lint", "list", "package",
  "plugin", "pull", "push", "registry", "repo", "rollback", "search", "show", "status", "template", "test",
  "uninstall", "upgrade", "verify", "version",
];

export function isKnownCompletionRootCommand(value: string): boolean {
  return rootCommands.includes(value) || value === "docs" || Object.prototype.hasOwnProperty.call(commandAliases, value);
}

export async function isKnownCompletionRootCommandAsync(value: string): Promise<boolean> {
  if (isKnownCompletionRootCommand(value)) return true;
  try {
    return (await listInstalledPlugins()).some((plugin) => plugin.type === "cli/v1" && plugin.name === value);
  } catch {
    return false;
  }
}

const nestedCommands: Readonly<Record<string, readonly string[]>> = {
  completion: ["bash", "fish", "powershell", "zsh"],
  dependency: ["build", "list", "update"],
  dep: ["build", "list", "update"],
  dependencies: ["build", "list", "update"],
  get: ["all", "hooks", "manifest", "metadata", "notes", "values"],
  plugin: ["install", "list", "package", "uninstall", "update", "verify"],
  registry: ["login", "logout"],
  repo: ["add", "index", "list", "remove", "update"],
  search: ["hub", "repo"],
  show: ["all", "chart", "crds", "readme", "values"],
  inspect: ["all", "chart", "crds", "readme", "values"],
};

const commandAliases: Readonly<Record<string, string>> = {
  dep: "dependency",
  dependencies: "dependency",
  fetch: "pull",
  hist: "history",
  inspect: "show",
  ls: "list",
  remove: "uninstall",
  rm: "uninstall",
  un: "uninstall",
};

const valueCandidates: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  root: { "--color": ["never", "auto", "always"], "--colour": ["never", "auto", "always"], "--kube-context": [] },
  docs: { "--type": ["bash", "man", "markdown"] },
  install: { "-o": ["json", "table", "yaml"], "--output": ["json", "table", "yaml"] },
  upgrade: { "-o": ["json", "table", "yaml"], "--output": ["json", "table", "yaml"] },
  list: { "--output": ["json", "table", "yaml"] },
  history: { "--output": ["json", "table", "yaml"] },
  status: { "--output": ["json", "table", "yaml"] },
  "get values": { "--output": ["json", "table", "yaml"] },
  "get metadata": { "--output": ["json", "table", "yaml"] },
  "search repo": { "--output": ["json", "table", "yaml"] },
  "search hub": { "--output": ["json", "table", "yaml"] },
};

const outputFormatDescriptions: Readonly<Record<string, string>> = {
  json: "Output result in JSON format",
  table: "Output result in human-readable format",
  yaml: "Output result in YAML format",
};

export function completionHelpText(): string {
  return `\nGenerate autocompletion scripts for Helm for the specified shell.\n\nUsage:\n  helm completion [command]\n\nAvailable Commands:\n  bash        generate autocompletion script for bash\n  fish        generate autocompletion script for fish\n  powershell  generate autocompletion script for powershell\n  zsh         generate autocompletion script for zsh\n\nFlags:\n  -h, --help   help for completion\n`;
}

export function generateCompletionScript(shell: CompletionShell, binary = "helm-typescript", noDescriptions = false, alias?: string): string {
  const commandName = path.basename(binary);
  const templateUrl = new URL(`./completion-scripts/${shell}.txt`, import.meta.url);
  const command = shell === "powershell" ? powerShellQuote(commandName) : shell === "fish" ? fishWord(commandName) : shellWord(commandName);
  let script = readFileSync(templateUrl, "utf8").replaceAll("__HELM_BINARY__", command);
  if (noDescriptions) script = script.replaceAll(" __complete ", " __completeNoDesc ");
  if (shell === "zsh") script = script.trimEnd();
  const aliasName = alias === undefined ? undefined : path.basename(alias);
  if (aliasName !== undefined && aliasName !== commandName) {
    const aliasCommand = shellWord(aliasName);
    if (shell === "bash") {
      script += `\nif [[ $(type -t compopt) = "builtin" ]]; then\n    complete -o default -F __start_helm ${aliasCommand}\nelse\n    complete -o default -o nospace -F __start_helm ${aliasCommand}\nfi\n`;
    } else if (shell === "zsh") {
      script += `\ncompdef _helm ${aliasCommand}\n`;
    }
  }
  return script;
}

export function getCompletionCandidates(args: readonly string[]): string[] {
  const current = args.at(-1) ?? "";
  const completed = args.slice(0, -1);
  const commandPath = getCommandPath(completed);
  const command = commandPath[0];
  if (command === undefined) {
    if (completed.includes("--")) return [];
    const previous = completed.at(-1) ?? "";
    const rootValues = valueCandidates.root?.[previous];
    if (rootValues) return previous === "--color" || previous === "--colour" ? [...rootValues] : matching(rootValues, current);
    const equalsIndex = current.indexOf("=");
    if (equalsIndex > 0) {
      const flag = current.slice(0, equalsIndex);
      const values = valueCandidates.root?.[flag];
      if (values) return [...values];
    }
    return current.startsWith("-")
      ? matching(availableCompletionFlagNames([], completed), current)
      : matching(rootCommands, current);
  }
  if (command === "help") return matching(rootCommands, current);
  if (!isKnownCompletionRootCommand(command)) return [];

  const previous = completed.at(-1) ?? "";
  const scopedValues = {
    ...valueCandidates.root,
    ...valueCandidates[command],
    ...valueCandidates[commandPath.join(" ")],
  };
  const valueOptions = scopedValues[previous];
  if (valueOptions) return previous === "--color" || previous === "--colour" ? [...valueOptions] : matching(valueOptions, current);

  const equalsIndex = current.indexOf("=");
  if (equalsIndex > 0) {
    const flag = current.slice(0, equalsIndex);
    const values = scopedValues[flag];
    if (values) return [...values];
  }

  if (current.startsWith("-")) {
    return matching(availableCompletionFlagNames(commandPath, completed), current);
  }
  if (command === "version") return [];

  if (commandPath.length === 1 && nestedCommands[command]) return matching(nestedCommands[command] ?? [], current);
  return [];
}

export function getCompletionResponse(args: readonly string[], noDescriptions = false): { readonly output: string; readonly directiveName: string } {
  const candidates = getCompletionCandidates(args);
  const directive = candidates.length > 0 ? 4 : completionDirective(args);
  return formatCompletionResponse(args, candidates, directive, noDescriptions);
}

export async function getCompletionResponseAsync(
  args: readonly string[],
  noDescriptions = false,
): Promise<{ readonly output: string; readonly directiveName: string; readonly debugError?: string }> {
  const current = args.at(-1) ?? "";
  const completed = args.slice(0, -1);
  const candidates = getCompletionCandidates(args);
  if (getCommandPath(completed).length === 0 && !completed.includes("--") && !current.startsWith("-")) {
    try {
      const plugins = (await listInstalledPlugins()).filter((plugin) => plugin.type === "cli/v1" && !isKnownCompletionRootCommand(plugin.name));
      const pluginCandidates = plugins
        .filter((plugin) => plugin.name.startsWith(current))
        .map((plugin) => {
          const description = typeof plugin.config.shortHelp === "string" ? plugin.config.shortHelp : "";
          return `${plugin.name}\t${description}`;
        });
      if (pluginCandidates.length > 0) {
        const staticCandidates = candidates.map((candidate) => `${candidate}\t${rootCommandDescriptions[candidate] ?? ""}`);
        const combined = [...staticCandidates, ...pluginCandidates]
          .sort((left, right) => {
            const leftName = left.slice(0, left.indexOf("\t"));
            const rightName = right.slice(0, right.indexOf("\t"));
            return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
          });
        return formatCompletionResponse(args, combined, 4, noDescriptions, true);
      }
    } catch {
      // Plugin command suggestions are optional when plugin metadata is unavailable.
    }
  }
  if (candidates.length > 0) return formatCompletionResponse(args, candidates, 4, noDescriptions);

  const debugError = completionFlagDebugError(completed);
  if (debugError !== undefined) return { ...formatCompletionResponse(args, [], 0, noDescriptions), debugError };

  const currentFlag = current.includes("=") ? current.slice(0, current.indexOf("=")) : "";
  if (["--dry-run", "--server-side", "--cascade"].includes(currentFlag)) {
    return formatCompletionResponse(args, [], 0, noDescriptions);
  }

  const commandPath = getCommandPath(completed);
  if (commandPath.length === 1 && !await isKnownCompletionRootCommandAsync(commandPath[0] ?? "")) {
    return formatCompletionResponse(args, [], 0, noDescriptions);
  }

  const dynamic = await getDynamicCompletion(args);
  if (dynamic.candidates.length > 0 || dynamic.directive !== 0) {
    return formatCompletionResponse(args, dynamic.candidates, dynamic.directive, noDescriptions, true);
  }

  const activeHelp = completionActiveHelp(completed, current);
  return formatCompletionResponse(args, [], completionDirective(args), noDescriptions, false, activeHelp);
}

interface DynamicCompletion {
  readonly candidates: readonly string[];
  readonly directive: number;
}

interface CompletionKubeOptions {
  readonly namespace?: string;
  readonly kubeConfig?: string;
  readonly kubeContext?: string;
  readonly kubeApiServer?: string;
  readonly kubeToken?: string;
  readonly kubeAsUser?: string;
  readonly kubeAsGroups?: readonly string[];
  readonly kubeCaFile?: string;
  readonly kubeInsecureSkipTlsVerify?: boolean;
  readonly kubeTlsServerName?: string;
  readonly qps?: number;
  readonly burstLimit?: number;
}

async function getDynamicCompletion(args: readonly string[]): Promise<DynamicCompletion> {
  const current = args.at(-1) ?? "";
  const completed = args.slice(0, -1);
  const commandPath = getCommandPath(completed);
  const root = commandPath[0] ?? "";
  const route = commandPath.join(" ");
  const positionals = completionPositionals(completed, commandPath);
  const previous = completed.at(-1) ?? "";
  const kubeOptions = completionKubeOptions(completed);

  if (previous === "--kube-context") return { candidates: await kubeContextCompletions(kubeOptions), directive: 4 };
  if (previous === "--namespace" || previous === "-n") return namespaceCompletions(kubeOptions);
  if (previous === "--revision") {
    const releaseName = positionals[0];
    return releaseName === undefined ? { candidates: [], directive: 4 } : releaseRevisionCompletions(releaseName, current, kubeOptions);
  }
  if (previous === "--version") {
    const generateName = completed.includes("--generate-name") || completed.includes("-g");
    const expectedArgs = root === "install" ? generateName ? 1 : 2 : root === "upgrade" ? 2 : 1;
    const chartReference = positionals.length === expectedArgs ? positionals.at(-1) : undefined;
    return chartVersionCompletions(chartReference);
  }

  if (root === "env") {
    const names = [
      "HELM_BIN", "HELM_BURST_LIMIT", "HELM_CACHE_HOME", "HELM_CONFIG_HOME", "HELM_CONTENT_CACHE", "HELM_DATA_HOME", "HELM_DEBUG",
      "HELM_KUBEAPISERVER", "HELM_KUBEASGROUPS", "HELM_KUBEASUSER", "HELM_KUBECAFILE", "HELM_KUBECONTEXT",
      "HELM_KUBEINSECURE_SKIP_TLS_VERIFY", "HELM_KUBETLS_SERVER_NAME", "HELM_KUBETOKEN", "HELM_MAX_HISTORY", "HELM_NAMESPACE",
      "HELM_PLUGINS", "HELM_QPS", "HELM_REGISTRY_CONFIG", "HELM_REPOSITORY_CACHE", "HELM_REPOSITORY_CONFIG",
    ];
    return { candidates: matching(names, current), directive: 4 };
  }

  if (route === "repo remove" || route === "repo update") {
    const ignored = new Set(positionals);
    const repositories = await listChartRepositories();
    return {
      candidates: repositories.filter((repository) => !ignored.has(repository.name)).map((repository) => `${repository.name}\t${repository.url}`),
      directive: 4,
    };
  }
  if (route === "plugin uninstall" || route === "plugin update") {
    const ignored = new Set(positionals);
    try {
      const plugins = await listInstalledPlugins();
      return { candidates: plugins.filter((plugin) => !ignored.has(plugin.name)).map((plugin) => `${plugin.name}\t${plugin.name}`), directive: 4 };
    } catch {
      return { candidates: [], directive: 0 };
    }
  }

  if (root === "install" || root === "template") {
    const generateName = completed.includes("--generate-name") || completed.includes("-g");
    const requiredArgs = generateName ? 0 : 1;
    if (positionals.length === requiredArgs) return chartCompletions(current, true);
    if (positionals.length > requiredArgs + 1) {
      return { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
    }
    return { candidates: [], directive: 4 };
  }
  if (root === "upgrade") {
    if (positionals.length === 0) return releaseNameCompletions(current, [], kubeOptions);
    if (positionals.length === 1) return chartCompletions(current, true);
    if (positionals.length > 2) {
      return { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
    }
    return { candidates: [], directive: 4 };
  }
  if (root === "pull") return positionals.length === 0 ? chartCompletions(current, false) : { candidates: [], directive: 4 };
  if (root === "push") {
    if (positionals.length === 0) return { candidates: [], directive: 0 };
    if (positionals.length === 1) return { candidates: ["oci://"], directive: 6 };
    return { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
  }
  if (root === "verify") {
    return positionals.length === 0
      ? { candidates: [], directive: 0 }
      : { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
  }
  if (root === "show" && commandPath.length === 2) {
    if (positionals.length === 0) return chartCompletions(current, true);
    return { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
  }

  if (["history", "status", "rollback", "test", "uninstall", "get"].includes(root)) {
    if (root === "get" && commandPath.length === 1) return { candidates: [], directive: 4 };
    if (positionals.length === 0) return releaseNameCompletions(current, [], kubeOptions);
    if (root === "rollback" && positionals.length === 1) return releaseRevisionCompletions(positionals[0] ?? "", current, kubeOptions);
    if (root === "uninstall") return releaseNameCompletions(current, positionals, kubeOptions);
    return { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
  }

  if (route === "repo add" || route === "registry login" || route === "registry logout") {
    return { candidates: [], directive: 4 };
  }
  if (route === "plugin install" || route === "repo index" || route === "search repo" || route === "search hub") {
    if (route === "plugin install" && positionals.length > 0) {
      return { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 };
    }
    return { candidates: [], directive: 0 };
  }
  if (route === "repo list" || route === "plugin list" || root === "list" || root === "version" || route.startsWith("completion ")) {
    return positionals.length === 0
      ? { candidates: ["_activeHelp_ This command does not take any more arguments (but may accept flags)."], directive: 4 }
      : { candidates: [], directive: 4 };
  }

  return { candidates: [], directive: completionDirective(args) };
}

async function chartCompletions(toComplete: string, includeFiles: boolean): Promise<DynamicCompletion> {
  let noSpace = false;
  let noFile = false;
  const completions: string[] = [];
  const repositories = await listChartRepositories();
  for (const repository of repositories) {
    const repoWithSlash = `${repository.name}/`;
    if (toComplete.startsWith(repoWithSlash)) {
      const chartNames = await repositoryChartNames(repository.name);
      completions.push(...chartNames.map((name) => `${repository.name}/${name}`));
      break;
    }
    if (repository.name.startsWith(toComplete)) {
      completions.push(`${repoWithSlash}\t${repository.url}`);
      noSpace = true;
    }
  }

  const urlPrefixes = [
    "oci://\tChart OCI prefix",
    "https://\tChart URL prefix",
    "http://\tChart URL prefix",
    "file://\tChart local URL prefix",
  ];
  for (const url of urlPrefixes) {
    if (url.startsWith(toComplete)) {
      completions.push(url);
      noSpace = true;
    } else if (toComplete.startsWith(url)) {
      noFile = true;
      noSpace = true;
    }
  }

  if (includeFiles && completions.length > 0 && toComplete !== "") {
    try {
      const files = await readdir(process.cwd());
      completions.push(...files.filter((file) => file.startsWith(toComplete)));
    } catch {
      // Local file suggestions are optional during completion.
    }
  }
  if (includeFiles && toComplete === "") {
    completions.push("./\tRelative path prefix to local chart", "/\tAbsolute path prefix to local chart");
    noSpace = true;
  }
  if (!includeFiles) noFile = true;
  return { candidates: completions, directive: (noFile ? 4 : 0) | (noSpace ? 2 : 0) };
}

async function repositoryChartNames(repositoryName: string): Promise<string[]> {
  const cacheDirectory = defaultRepositoryCachePath();
  try {
    const cache = await readFile(path.join(cacheDirectory, `${repositoryName}-charts.txt`), "utf8");
    return cache.split(/\r?\n/u).filter((name) => name !== "");
  } catch {
    try {
      const sourceName = path.join(cacheDirectory, `${repositoryName}-index.yaml`);
      const index = await loadRepositoryIndexFile(await readFile(sourceName, "utf8"), sourceName);
      return Object.keys(index.entries);
    } catch {
      return [];
    }
  }
}

async function chartVersionCompletions(chartReference: string | undefined): Promise<DynamicCompletion> {
  if (chartReference === undefined) return { candidates: [], directive: 4 };
  const chartParts = chartReference.split("/");
  if (chartParts.length !== 2) return { candidates: [], directive: 4 };
  const [repositoryName, chartName] = chartParts;
  if (repositoryName === undefined || chartName === undefined) return { candidates: [], directive: 4 };
  try {
    const sourceName = path.join(defaultRepositoryCachePath(), `${repositoryName}-index.yaml`);
    const index = await loadRepositoryIndexFile(await readFile(sourceName, "utf8"), sourceName);
    const entries = index.entries[chartName] ?? [];
    const candidates = entries.flatMap((entry) => {
      if (typeof entry.version !== "string") return [];
      const appVersion = typeof entry.appVersion === "string" && entry.appVersion !== "" ? `App: ${entry.appVersion}, ` : "";
      const created = typeof entry.created === "string" ? completionCreatedDate(entry.created) : "January 1, 1";
      const deprecated = entry.deprecated === true ? " (deprecated)" : "";
      return [`${entry.version}\t${appVersion}Created: ${created}${deprecated}`];
    });
    return { candidates, directive: 4 };
  } catch {
    return { candidates: [], directive: 4 };
  }
}

function completionCreatedDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "January 1, 1";
  const date = new Date(timestamp);
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }).format(date);
}

async function releaseNameCompletions(_toComplete: string, ignoredNames: readonly string[], options: CompletionKubeOptions): Promise<DynamicCompletion> {
  try {
    const releases = await new KubernetesReleaseStorage().list(options);
    const latest = new Map<string, (typeof releases)[number]>();
    for (const release of releases) {
      const existing = latest.get(release.name);
      if (!existing || existing.revision < release.revision) latest.set(release.name, release);
    }
    const ignored = new Set(ignoredNames);
    const candidates = [...latest.values()]
      .filter((release) => !ignored.has(release.name))
      .map((release) => `${release.name}\t${release.chartName ?? ""}-${release.chartVersion ?? ""} -> ${release.status}`);
    return { candidates, directive: 4 };
  } catch {
    return { candidates: [], directive: 0 };
  }
}

async function releaseRevisionCompletions(releaseName: string, _toComplete: string, options: CompletionKubeOptions): Promise<DynamicCompletion> {
  try {
    const releases = (await new KubernetesReleaseStorage().list(options))
      .filter((release) => release.name === releaseName)
      .sort((left, right) => left.revision - right.revision);
    if (releases.length === 0) return { candidates: [], directive: 1 };
    return {
      candidates: releases.map((release) => `${release.revision}\tApp: ${release.appVersion ?? ""}, Chart: ${release.chartName ?? ""}-${release.chartVersion ?? ""}`),
      directive: 4,
    };
  } catch {
    return { candidates: [], directive: 1 };
  }
}

async function namespaceCompletions(options: CompletionKubeOptions): Promise<DynamicCompletion> {
  try {
    const kubeConfig = createHelmKubeConfig(options);
    const { CoreV1Api } = await import("@kubernetes/client-node");
    const api = kubeConfig.makeApiClient(CoreV1Api);
    installHelmKubeTransport(api, getHelmKubeRateLimitOptions(options));
    const response = await api.listNamespace({ timeoutSeconds: 3 });
    return { candidates: response.items.map((namespace) => namespace.metadata?.name ?? ""), directive: 4 };
  } catch {
    return { candidates: [], directive: 0 };
  }
}

async function kubeContextCompletions(options: CompletionKubeOptions): Promise<string[]> {
  try {
    const kubeConfig = createHelmKubeConfig(options);
    return kubeConfig.getContexts()
      .map((context) => `${context.name}\t${context.cluster}`);
  } catch {
    return [];
  }
}

function completionKubeOptions(args: readonly string[]): CompletionKubeOptions {
  const values: Record<string, string | string[]> = {};
  const valueFlags: Readonly<Record<string, keyof CompletionKubeOptions>> = {
    "--namespace": "namespace", "-n": "namespace", "--kubeconfig": "kubeConfig", "--kube-context": "kubeContext",
    "--kube-apiserver": "kubeApiServer", "--kube-token": "kubeToken", "--kube-as-user": "kubeAsUser",
    "--kube-ca-file": "kubeCaFile", "--kube-tls-server-name": "kubeTlsServerName",
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const key = valueFlags[flag];
    if (key !== undefined) {
      const value = inlineValue ?? args[index + 1];
      if (value !== undefined) {
        values[key] = value;
        if (inlineValue === undefined) index += 1;
      }
    } else if (flag === "--kube-as-group") {
      const value = inlineValue ?? args[index + 1];
      if (value !== undefined) {
        const groups = Array.isArray(values.kubeAsGroups) ? values.kubeAsGroups : [];
        values.kubeAsGroups = [...groups, value];
        if (inlineValue === undefined) index += 1;
      }
    }
  }
  return {
    ...(typeof values.namespace === "string" ? { namespace: values.namespace } : {}),
    ...(typeof values.kubeConfig === "string" ? { kubeConfig: values.kubeConfig } : {}),
    ...(typeof values.kubeContext === "string" ? { kubeContext: values.kubeContext } : {}),
    ...(typeof values.kubeApiServer === "string" ? { kubeApiServer: values.kubeApiServer } : {}),
    ...(typeof values.kubeToken === "string" ? { kubeToken: values.kubeToken } : {}),
    ...(typeof values.kubeAsUser === "string" ? { kubeAsUser: values.kubeAsUser } : {}),
    ...(Array.isArray(values.kubeAsGroups) ? { kubeAsGroups: values.kubeAsGroups } : {}),
    ...(typeof values.kubeCaFile === "string" ? { kubeCaFile: values.kubeCaFile } : {}),
    ...(typeof values.kubeTlsServerName === "string" ? { kubeTlsServerName: values.kubeTlsServerName } : {}),
  };
}

function completionPositionals(completed: readonly string[], commandPath: readonly string[]): string[] {
  if (commandPath.length === 0) return [];
  const commandIndex = findCommandStartIndex(completed);
  let startIndex = commandIndex + 1;
  if (commandPath.length > 1) {
    const root = commandPath[0] ?? "";
    const nested = commandPath[1] ?? "";
    const rootFlags = new Map(getCommandFlags([root]).map((flag) => [flag.name, flag]));
    let index = commandIndex + 1;
    while (index < completed.length) {
      const argument = completed[index] ?? "";
      if (argument === nested) {
        startIndex = index + 1;
        break;
      }
      index = argument.startsWith("-") && argument !== "-"
        ? skipFlagArguments(completed, index, rootFlags)
        : index + 1;
    }
  }
  const flags = getCommandFlags(commandPath);
  const flagMap = new Map(flags.map((flag) => [flag.name, flag]));
  const positionals: string[] = [];
  for (let index = startIndex; index < completed.length; index += 1) {
    const argument = completed[index] ?? "";
    if (!argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    index = skipFlagArguments(completed, index, flagMap) - 1;
  }
  return positionals;
}

function completionFlagDebugError(args: readonly string[]): string | undefined {
  const commandPath = getCommandPath(args);
  const flags = commandPath.length === 0 ? getRootCompletionFlags() : getCommandFlags(commandPath);
  const flagMap = new Map(flags.map((flag) => [flag.name, flag]));
  let index = 0;
  while (index < args.length) {
    const argument = args[index] ?? "";
    if (argument === "--") return undefined;
    if (!argument.startsWith("-") || argument === "-") {
      index += 1;
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const flagName = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const flag = flagMap.get(flagName);
    if (flag === undefined) return `Error while parsing flags from args [${flagName}]: unknown flag: ${flagName}`;
    index = flag.takesValue && equalsIndex < 0 ? index + 2 : index + 1;
  }
  return undefined;
}

function completionDirective(args: readonly string[]): number {
  const previous = args.at(-2) ?? "";
  if (previous === "--namespace" || previous === "-n") return 0;
  const completed = args.slice(0, -1);
  const commandPath = getCommandPath(completed);
  if (commandPath.length === 0 && completed.includes("--")) return 4;
  const root = commandPath[0] ?? "";
  const route = commandPath.join(" ");
  const current = args.at(-1) ?? "";
  if (current.startsWith("-") && (route === "plugin package" || route === "plugin verify" || root === "get" && commandPath.length > 1)) return 4;
  const positionals = completionPositionals(completed, commandPath);
  if (root === "install" || root === "template") {
    const generateName = completed.includes("--generate-name") || completed.includes("-g");
    return positionals.length === (generateName ? 0 : 1) ? 0 : 4;
  }
  if (root === "pull") return 6;
  if (route === "dependency list" || route === "dependency build" || route === "dependency update") return 0;
  if (root === "upgrade" || ["history", "status", "rollback", "test", "uninstall", "get"].includes(root)) return 0;
  if (route === "repo list" || route === "plugin list" || root === "list" || root === "version" || route.startsWith("completion ")) return 4;
  if (route === "repo index" || route === "plugin install" || route === "plugin package" || route === "plugin verify" || route === "search repo" || route === "search hub" || root === "verify" || root === "push") return 0;
  if (root === "dependency" || root === "plugin" || root === "repo" || root === "show" || root === "search" || root === "get" || root === "completion" || root === "env") return 4;
  if (route === "repo add" || route === "repo remove" || route === "repo update" || route === "plugin install" || route === "plugin uninstall" || route === "plugin update") return 4;
  return 0;
}

function completionActiveHelp(completed: readonly string[], current: string): string | undefined {
  if (current !== "") return undefined;
  const commandPath = getCommandPath(completed);
  const root = commandPath[0] ?? "";
  const route = commandPath.join(" ");
  const positionals = completionPositionals(completed, commandPath);
  const noMoreArgs = route === "repo list" || route === "plugin list" || root === "list" || root === "version" || route.startsWith("completion ") ||
    root === "show" && positionals.length > 0 || root === "history" && positionals.length > 0 || root === "status" && positionals.length > 0 ||
    root === "test" && positionals.length > 0 || root === "get" && positionals.length > 0 || root === "uninstall" && positionals.length > 0 ||
    root === "rollback" && positionals.length > 1 || root === "verify" && positionals.length > 0 ||
    route === "plugin install" && positionals.length > 0 || root === "push" && positionals.length > 1 ||
    (root === "install" || root === "template") && positionals.length > 1;
  return noMoreArgs ? "This command does not take any more arguments (but may accept flags)." : undefined;
}

function formatCompletionResponse(
  args: readonly string[],
  candidates: readonly string[],
  directive: number,
  noDescriptions: boolean,
  candidatesHaveDescriptions = false,
  activeHelp?: string,
): { readonly output: string; readonly directiveName: string } {
  const lines = candidates.map((candidate) => {
    if (candidatesHaveDescriptions) {
      const [name, ...descriptionParts] = candidate.split("\t");
      const description = descriptionParts.join("\t");
      return !noDescriptions && description !== "" ? `${name}\t${description}` : name ?? "";
    }
    const description = completionDescription(args.slice(0, -1), candidate, args.at(-1) ?? "");
    return !noDescriptions && description !== undefined ? `${candidate}\t${description}` : candidate;
  });
  if (activeHelp) lines.unshift(`_activeHelp_ ${activeHelp}`);
  lines.push(`:${directive}`);
  const directiveNames = [
    ...(directive & 1 ? ["ShellCompDirectiveError"] : []),
    ...(directive & 2 ? ["ShellCompDirectiveNoSpace"] : []),
    ...(directive & 4 ? ["ShellCompDirectiveNoFileComp"] : []),
  ];
  const directiveName = directiveNames.length === 0 ? "ShellCompDirectiveDefault" : directiveNames.join(", ");
  return { output: `${lines.join("\n")}\n`, directiveName };
}

const rootCommandDescriptions: Readonly<Record<string, string>> = {
  completion: "generate autocompletion scripts for the specified shell",
  create: "create a new chart with the given name",
  dependency: "manage a chart's dependencies",
  env: "helm client environment information",
  get: "download extended information of a named release",
  help: "Help about any command",
  history: "fetch release history",
  install: "install a chart",
  lint: "examine a chart for possible issues",
  list: "list releases",
  package: "package a chart directory into a chart archive",
  plugin: "install, list, or uninstall Helm plugins",
  pull: "download a chart from a repository and (optionally) unpack it in local directory",
  push: "push a chart to remote",
  registry: "login to or logout from a registry",
  repo: "add, list, remove, update, and index chart repositories",
  rollback: "roll back a release to a previous revision",
  search: "search for a keyword in charts",
  show: "show information of a chart",
  status: "display the status of the named release",
  template: "locally render templates",
  test: "run tests for a release",
  uninstall: "uninstall a release",
  upgrade: "upgrade a release",
  verify: "verify that a chart at the given path has been signed and is valid",
  version: "print the helm version information",
};

const nestedCommandDescriptions: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  completion: {
    bash: "generate autocompletion script for bash",
    fish: "generate autocompletion script for fish",
    powershell: "generate autocompletion script for powershell",
    zsh: "generate autocompletion script for zsh",
  },
  dependency: {
    build: "rebuild the charts/ directory based on the Chart.lock file",
    list: "list the dependencies for the given chart",
    update: "update charts/ based on the contents of Chart.yaml",
  },
  get: {
    all: "download all information for a named release",
    hooks: "download all hooks for a named release",
    manifest: "download the manifest for a named release",
    metadata: "This command fetches metadata for a given release",
    notes: "download the notes for a named release",
    values: "download the values file for a named release",
  },
  plugin: {
    install: "install a Helm plugin",
    list: "list installed Helm plugins",
    package: "package a plugin directory into a plugin archive",
    uninstall: "uninstall one or more Helm plugins",
    update: "update one or more Helm plugins",
    verify: "verify that a plugin at the given path has been signed and is valid",
  },
  registry: { login: "login to a registry", logout: "logout from a registry" },
  repo: {
    add: "add a chart repository",
    index: "generate an index file given a directory containing packaged charts",
    list: "list chart repositories",
    remove: "remove one or more chart repositories",
    update: "update information of available charts locally from chart repositories",
  },
  search: {
    hub: "search for charts in the Artifact Hub or your own hub instance",
    repo: "search repositories for a keyword in charts",
  },
  show: {
    all: "show all information of the chart",
    chart: "show the chart's definition",
    crds: "show the chart's CRDs",
    readme: "show the chart's README",
    values: "show the chart's values",
  },
};

const completionFlagDescriptions: Readonly<Record<string, string>> = {
  "--burst-limit": "client-side default throttling limit",
  "--color": "use colored output (never, auto, always)",
  "--colour": "use colored output (never, auto, always)",
  "--content-cache": "path to the directory containing cached content",
  "--debug": "enable verbose output",
  "--kube-apiserver": "the address and the port for the Kubernetes API server",
  "--kube-as-group": "group to impersonate for the operation",
  "--kube-as-user": "username to impersonate for the operation",
  "--kube-ca-file": "the certificate authority file for the Kubernetes API server connection",
  "--kube-context": "name of the kubeconfig context to use",
  "--kube-insecure-skip-tls-verify": "skip Kubernetes API server certificate validation",
  "--kube-tls-server-name": "server name to use for Kubernetes API server certificate validation",
  "--kube-token": "bearer token used for authentication",
  "--kubeconfig": "path to the kubeconfig file",
  "--namespace": "namespace scope for this request",
  "--qps": "queries per second used when communicating with the Kubernetes API",
  "--registry-config": "path to the registry config file",
  "--repository-cache": "path to the directory containing cached repository indexes",
  "--repository-config": "path to the file containing repository names and URLs",
};

function completionDescription(args: readonly string[], candidate: string, current: string): string | undefined {
  const commandPath = getCommandPath(args);
  if (commandPath.length === 0) {
    if (candidate.startsWith("-")) return getRootCompletionFlags().find((flag) => flag.name === candidate)?.description;
    return rootCommandDescriptions[candidate];
  }
  if (commandPath[0] === "help") return rootCommandDescriptions[candidate];
  const currentFlag = current.includes("=") ? current.slice(0, current.indexOf("=")) : "";
  if ((args.at(-1) === "--output" || args.at(-1) === "-o" || currentFlag === "--output" || currentFlag === "-o") && outputFormatDescriptions[candidate]) {
    return outputFormatDescriptions[candidate];
  }
  if (!candidate.startsWith("-")) return nestedCompletionDescription(args, candidate);
  return getCommandFlags(commandPath).find((flag) => flag.name === candidate)?.description ?? completionFlagDescriptions[candidate];
}

interface CompletionFlag {
  readonly name: string;
  readonly description: string;
  readonly takesValue: boolean;
  readonly aliasNames?: readonly string[];
}

function getCommandPath(args: readonly string[]): string[] {
  const commandIndex = findCommandStartIndex(args);
  const first = args[commandIndex] ?? "";
  if (first === "") return [];
  if (first === "help") return ["help"];
  const root = commandAliases[first] ?? first;
  const nested = nestedCommands[root];
  if (!nested) return [root];
  const flags = new Map(getCommandFlags([root]).map((flag) => [flag.name, flag]));
  let index = commandIndex + 1;
  while (index < args.length) {
    const argument = args[index] ?? "";
    if (argument.startsWith("-") && argument !== "-") {
      index = skipFlagArguments(args, index, flags);
      continue;
    }
    if (nested.includes(argument)) return [root, argument];
    index += 1;
  }
  return [root];
}

function findCommandStartIndex(args: readonly string[]): number {
  const flags = new Map(getRootCompletionFlags().map((flag) => [flag.name, flag]));
  let index = 0;
  while (index < args.length) {
    const argument = args[index] ?? "";
    if (!argument.startsWith("-") || argument === "-") return index;
    if (argument === "--") return index + 1;
    index = skipFlagArguments(args, index, flags);
  }
  return index;
}

function skipFlagArguments(args: readonly string[], index: number, flags: ReadonlyMap<string, CompletionFlag>): number {
  const argument = args[index] ?? "";
  const equalsIndex = argument.indexOf("=");
  const flagName = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
  const flag = flags.get(flagName);
  return flag?.takesValue && equalsIndex < 0 ? index + 2 : index + 1;
}

function availableCompletionFlagNames(commandPath: readonly string[], completed: readonly string[]): string[] {
  const flags = commandPath.length === 0 ? getRootCompletionFlags() : getCommandFlags(commandPath);
  const flagMap = new Map(flags.map((flag) => [flag.name, flag]));
  const used = new Set<string>();
  for (let index = 0; index < completed.length; index += 1) {
    const argument = completed[index] ?? "";
    if (argument === "--") break;
    if (!argument.startsWith("-") || argument === "-") continue;
    const equalsIndex = argument.indexOf("=");
    const flagName = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const flag = flagMap.get(flagName);
    if (flag === undefined) continue;
    for (const aliasName of flag.aliasNames ?? [flag.name]) used.add(aliasName);
    if (flag.takesValue && equalsIndex < 0) index += 1;
  }
  return flags.filter((flag) => !used.has(flag.name)).map((flag) => flag.name);
}

function getRootCompletionFlags(): CompletionFlag[] {
  const globalFlags = getCommandFlags(["completion"])
    .filter((flag) => flag.name.startsWith("--") && flag.name !== "--help");
  const longFlags = [...globalFlags, { name: "--help", description: "help for helm", takesValue: false, aliasNames: ["--help", "-h"] }]
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const helpIndex = longFlags.findIndex((flag) => flag.name === "--help");
  if (helpIndex >= 0) longFlags.splice(helpIndex + 1, 0, { name: "-h", description: "help for helm", takesValue: false, aliasNames: ["--help", "-h"] });
  const namespaceIndex = longFlags.findIndex((flag) => flag.name === "--namespace");
  if (namespaceIndex >= 0) longFlags.splice(namespaceIndex + 1, 0, { name: "-n", description: "namespace scope for this request", takesValue: true, aliasNames: ["--namespace", "-n"] });
  return longFlags;
}

function getCommandFlags(commandPath: readonly string[]): CompletionFlag[] {
  const command = commandPath[0] ?? "completion";
  const commandArguments = commandPath.slice(1);
  const snapshot = getCommandHelpSnapshot(command, commandArguments) ?? "";
  const flags = parseHelpFlags(snapshot);
  if (flags.length > 0) return flags;

  const globalSnapshot = getCommandHelpSnapshot("completion", []) ?? "";
  return parseHelpFlags(globalSnapshot);
}

function parseHelpFlags(help: string): CompletionFlag[] {
  const localFlags = new Map<string, CompletionFlag>();
  const globalFlags = new Map<string, CompletionFlag>();
  let inFlagSection = false;
  let inGlobalFlagSection = false;
  for (const line of help.split("\n")) {
    if (/^Global Flags:\s*$/u.test(line)) {
      inFlagSection = true;
      inGlobalFlagSection = true;
      continue;
    }
    if (/^Flags:\s*$/u.test(line)) {
      inFlagSection = true;
      inGlobalFlagSection = false;
      continue;
    }
    if (inFlagSection && /^[A-Z][A-Za-z ]+:\s*$/u.test(line)) {
      inFlagSection = false;
      continue;
    }
    if (!inFlagSection) continue;

    const match = /^\s*(?:-([A-Za-z]),\s*)?(--[a-z0-9-]+)(?:\s+([^\s]+))?\s{2,}(.*)$/u.exec(line);
    if (!match) continue;
    const longName = match[2] ?? "";
    const description = (match[4] ?? "").replace(/\s+\(default\s+.*\)$/u, "");
    const flags = inGlobalFlagSection ? globalFlags : localFlags;
    const shortName = match[1];
    const aliasNames = shortName ? [longName, `-${shortName}`] : [longName];
    flags.set(longName, { name: longName, description, takesValue: match[3] !== undefined, aliasNames });
    if (shortName) flags.set(`-${shortName}`, { name: `-${shortName}`, description, takesValue: match[3] !== undefined, aliasNames });
  }
  return [...globalFlags.values(), ...localFlags.values()];
}

function nestedCompletionDescription(args: readonly string[], candidate: string): string | undefined {
  const root = getCommandPath(args)[0] ?? "";
  return nestedCommandDescriptions[root]?.[candidate];
}

function matching(candidates: readonly string[], prefix: string): string[] {
  return candidates.filter((candidate) => candidate.startsWith(prefix));
}

function shellWord(value: string): string {
  if (/^[A-Za-z0-9_.-]+$/u.test(value)) return value;
  return shellQuote(value);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fishWord(value: string): string {
  if (/^[A-Za-z0-9_.-]+$/u.test(value)) return value;
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function powerShellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
