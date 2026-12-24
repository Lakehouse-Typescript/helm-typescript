import { flag, flagAlias, indexFlags, type FlagIndex, type FlagSet, type FlagValues } from "./cli-flags.js";

type ArgumentRule = { readonly exactly: number } | { readonly atLeast: number } | { readonly atMost: number };

export interface CommandDefinition {
  /** The name and the arguments, as the help text shows them. */
  readonly usage: string;
  readonly summary: string;
  readonly aliases?: readonly string[];
  /** Mistyped names for which Helm suggests this command. */
  readonly suggestFor?: readonly string[];
  readonly hidden?: boolean;
  /** A group only has subcommands and shows its help text when it is used alone. */
  readonly isGroup?: boolean;
  readonly arguments?: ArgumentRule;
  readonly flags?: FlagSet;
  /** Names of flags that cannot be used together. */
  readonly exclusiveFlags?: readonly (readonly string[])[];
}

/** The flags that work with every command. */
export const globalFlags = {
  namespace: flag.string({ shorthand: "n" }),
  kubeConfig: flag.string({ name: "kubeconfig" }),
  kubeContext: flag.string(),
  kubeToken: flag.string(),
  kubeAsUser: flag.string(),
  kubeAsGroups: flag.stringArray({ name: "kube-as-group" }),
  kubeApiServer: flag.string({ name: "kube-apiserver" }),
  kubeCaFile: flag.string(),
  kubeTlsServerName: flag.string(),
  kubeInsecureSkipTlsVerify: flag.boolean(),
  debug: flag.boolean(),
  registryConfig: flag.string(),
  repositoryConfig: flag.string(),
  repositoryCache: flag.string(),
  contentCache: flag.string(),
  burstLimit: flag.exactInteger(),
  qps: flag.float32(),
  colorMode: flag.string({ name: "color" }),
  colour: flagAlias("colorMode"),
  help: flag.boolean({ shorthand: "h" }),
  // Helm accepts the flags of its Kubernetes logging library without documenting them. They have no effect here.
  v: flag.integer({ shorthand: "v", hidden: true }),
  addDirHeader: flag.boolean({ hidden: true }),
  alsologtostderr: flag.boolean({ hidden: true }),
  alsologtostderrthreshold: flag.string({ hidden: true }),
  legacyStderrThresholdBehavior: flag.boolean({ hidden: true }),
  logBacktraceAt: flag.string({ hidden: true }),
  logDir: flag.string({ hidden: true }),
  logFile: flag.string({ hidden: true }),
  logFileMaxSize: flag.unsignedInteger({ hidden: true }),
  logtostderr: flag.boolean({ hidden: true }),
  oneOutput: flag.boolean({ hidden: true }),
  skipHeaders: flag.boolean({ hidden: true }),
  skipLogHeaders: flag.boolean({ hidden: true }),
  stderrthreshold: flag.string({ hidden: true }),
  vmodule: flag.string({ hidden: true }),
} satisfies FlagSet;

export type GlobalOptions = FlagValues<typeof globalFlags>;

const tlsFlags = {
  certFile: flag.string(),
  keyFile: flag.string(),
  caFile: flag.string(),
  insecureSkipTlsVerify: flag.boolean(),
} satisfies FlagSet;

const loginFlags = { username: flag.string(), password: flag.string() } satisfies FlagSet;
const plainHttpFlag = { plainHttp: flag.boolean() } satisfies FlagSet;
const passCredentialsFlag = { passCredentialsAll: flag.boolean() } satisfies FlagSet;
const passCredentialsFlags = {
  ...passCredentialsFlag,
  passCredentials: flagAlias("passCredentialsAll", { deprecated: "use --pass-credentials-all instead" }),
} satisfies FlagSet;
const keyringFlag = { keyringPath: flag.string({ name: "keyring" }) } satisfies FlagSet;
const outputFlag = { output: flag.outputFormat({ shorthand: "o" }) } satisfies FlagSet;
const timeoutFlag = { timeoutMs: flag.duration({ name: "timeout" }) } satisfies FlagSet;
const develFlag = { devel: flag.boolean() } satisfies FlagSet;
const maxColumnWidthFlag = { maxColumnWidth: flag.unsignedInteger({ name: "max-col-width" }) } satisfies FlagSet;
const revisionFlag = { revision: flag.integer() } satisfies FlagSet;
const waitFlag = { wait: flag.wait() } satisfies FlagSet;
const dryRunFlag = { dryRun: flag.string() } satisfies FlagSet;
const noDescriptionsFlag = { noDescriptions: flag.boolean() } satisfies FlagSet;

/** "--dry-run" without a value is an old spelling, which Helm turns into this word. */
export const unsetDryRun = "unset";
const optionalDryRunFlag = { dryRun: { ...dryRunFlag.dryRun, valueWhenOmitted: unsetDryRun } } satisfies FlagSet;

const chartLocationFlags = {
  version: flag.string(),
  verify: flag.boolean(),
  ...keyringFlag,
  repositoryUrl: flag.string({ name: "repo" }),
  ...loginFlags,
  ...tlsFlags,
  ...plainHttpFlag,
  ...passCredentialsFlags,
} satisfies FlagSet;

const valueFlags = {
  valueFiles: flag.stringSlice({ name: "values", shorthand: "f" }),
  setValues: flag.stringArray({ name: "set" }),
  setStringValues: flag.stringArray({ name: "set-string" }),
  setFileValues: flag.stringArray({ name: "set-file" }),
  setJsonValues: flag.stringArray({ name: "set-json" }),
  setLiteralValues: flag.stringArray({ name: "set-literal" }),
} satisfies FlagSet;

const forceFlags = {
  forceReplace: flag.boolean(),
  force: flagAlias("forceReplace", { deprecated: "use --force-replace instead" }),
  forceConflicts: flag.boolean(),
} satisfies FlagSet;
const exclusiveForceFlags = [["force-replace", "force-conflicts"], ["force", "force-conflicts"]] as const;

const rollbackOnFailureFlags = {
  rollbackOnFailure: flag.boolean(),
  atomic: flagAlias("rollbackOnFailure", { deprecated: "use --rollback-on-failure instead" }),
} satisfies FlagSet;

const postRendererFlags = {
  postRendererPlugin: flag.postRenderer({ name: "post-renderer" }),
  // Another name that only helm-typescript has.
  postRendererPluginAlias: flagAlias("postRendererPlugin", { name: "post-renderer-plugin", hidden: true }),
  postRendererArgs: flag.postRendererArguments(),
} satisfies FlagSet;

/** The flags that "helm install" and "helm upgrade" have in common. */
const deployFlags = {
  createNamespace: flag.boolean(),
  ...forceFlags,
  disableHooks: flag.boolean({ name: "no-hooks" }),
  ...timeoutFlag,
  waitForJobs: flag.boolean(),
  description: flag.string(),
  ...develFlag,
  dependencyUpdate: flag.boolean(),
  disableOpenApiValidation: flag.boolean({ name: "disable-openapi-validation" }),
  ...rollbackOnFailureFlags,
  skipCrds: flag.boolean(),
  renderSubchartNotes: flag.boolean(),
  skipSchemaValidation: flag.boolean(),
  labels: flag.stringMap({ shorthand: "l" }),
  enableDNS: flag.boolean({ name: "enable-dns" }),
  hideNotes: flag.boolean(),
  takeOwnership: flag.boolean(),
  ...valueFlags,
  ...chartLocationFlags,
  ...waitFlag,
  ...optionalDryRunFlag,
  ...postRendererFlags,
} satisfies FlagSet;

const installFlags = {
  ...deployFlags,
  serverSideApply: flag.boolean({ name: "server-side" }),
  replace: flag.boolean(),
  generateName: flag.boolean({ shorthand: "g" }),
  nameTemplate: flag.string(),
} satisfies FlagSet;

const unusedByTemplate = "this flag has no effect for 'helm template' and will be removed in Helm 5";

const dependencyOperationFlags = {
  verify: flag.boolean(),
  ...keyringFlag,
  skipRefresh: flag.boolean(),
  ...loginFlags,
  ...tlsFlags,
  ...plainHttpFlag,
  ...passCredentialsFlag,
} satisfies FlagSet;

const showFlags = { ...develFlag, ...chartLocationFlags } satisfies FlagSet;

/** All commands by their full names, in the order in which Helm suggests them. */
export const commands = {
  create: {
    usage: "create NAME",
    summary: "create a new chart with the given name",
    arguments: { exactly: 1 },
    flags: { starter: flag.string({ shorthand: "p" }), chartApiVersion: flag.string() },
  },

  dependency: {
    usage: "dependency update|build|list",
    summary: "manage a chart's dependencies",
    aliases: ["dep", "dependencies"],
    isGroup: true,
  },
  "dependency list": {
    usage: "list CHART",
    summary: "list the dependencies for the given chart",
    aliases: ["ls"],
    arguments: { atMost: 1 },
    flags: maxColumnWidthFlag,
  },
  "dependency update": {
    usage: "update CHART",
    summary: "update charts/ based on the contents of Chart.yaml",
    aliases: ["up"],
    arguments: { atMost: 1 },
    flags: dependencyOperationFlags,
  },
  "dependency build": {
    usage: "build CHART",
    summary: "rebuild the charts/ directory based on the Chart.lock file",
    arguments: { atMost: 1 },
    flags: dependencyOperationFlags,
  },

  pull: {
    usage: "pull [chart URL | repo/chartname] [...]",
    summary: "download a chart from a repository and (optionally) unpack it in local directory",
    aliases: ["fetch"],
    arguments: { atLeast: 1 },
    flags: {
      ...develFlag,
      untar: flag.boolean(),
      provenance: flag.boolean({ name: "prov" }),
      untarDirectory: flag.string({ name: "untardir" }),
      destination: flag.string({ shorthand: "d" }),
      ...chartLocationFlags,
    },
  },

  show: { usage: "show", summary: "show information of a chart", aliases: ["inspect"], isGroup: true },
  "show all": { usage: "all [CHART]", summary: "show all information of the chart", arguments: { exactly: 1 }, flags: showFlags },
  "show values": {
    usage: "values [CHART]",
    summary: "show the chart's values",
    arguments: { exactly: 1 },
    flags: { ...showFlags, jsonPath: flag.string({ name: "jsonpath" }) },
  },
  "show chart": { usage: "chart [CHART]", summary: "show the chart's definition", arguments: { exactly: 1 }, flags: showFlags },
  "show readme": { usage: "readme [CHART]", summary: "show the chart's README", arguments: { exactly: 1 }, flags: showFlags },
  "show crds": { usage: "crds [CHART]", summary: "show the chart's CRDs", arguments: { exactly: 1 }, flags: showFlags },

  lint: {
    usage: "lint PATH",
    summary: "examine a chart for possible issues",
    arguments: { atLeast: 1 },
    flags: {
      strict: flag.boolean(),
      withSubcharts: flag.boolean(),
      quiet: flag.boolean(),
      skipSchemaValidation: flag.boolean(),
      kubeVersion: flag.string(),
      ...valueFlags,
    },
  },

  package: {
    usage: "package [CHART_PATH] [...]",
    summary: "package a chart directory into a chart archive",
    flags: {
      sign: flag.boolean(),
      key: flag.string(),
      ...keyringFlag,
      passphraseFile: flag.string(),
      version: flag.string(),
      appVersion: flag.string(),
      destination: flag.string({ shorthand: "d" }),
      dependencyUpdate: flag.boolean({ shorthand: "u" }),
      ...loginFlags,
      ...tlsFlags,
      ...plainHttpFlag,
      ...passCredentialsFlag,
    },
  },

  repo: {
    usage: "repo add|remove|list|index|update [ARGS]",
    summary: "add, list, remove, update, and index chart repositories",
    isGroup: true,
  },
  "repo add": {
    usage: "add [NAME] [URL]",
    summary: "add a chart repository",
    arguments: { exactly: 2 },
    flags: {
      ...loginFlags,
      passwordFromStdin: flag.boolean({ name: "password-stdin" }),
      forceUpdate: flag.boolean(),
      ...tlsFlags,
      allowDeprecatedRepos: flag.boolean(),
      ...passCredentialsFlags,
      ...timeoutFlag,
    },
  },
  "repo list": {
    usage: "list",
    summary: "list chart repositories",
    aliases: ["ls"],
    arguments: { exactly: 0 },
    flags: { noHeaders: flag.boolean(), ...outputFlag },
  },
  "repo remove": {
    usage: "remove [REPO1 [REPO2 ...]]",
    summary: "remove one or more chart repositories",
    aliases: ["rm"],
    arguments: { atLeast: 1 },
  },
  "repo index": {
    usage: "index [DIR]",
    summary: "generate an index file given a directory containing packaged charts",
    arguments: { exactly: 1 },
    flags: { url: flag.string(), merge: flag.string(), json: flag.boolean() },
  },
  "repo update": {
    usage: "update [REPO1 [REPO2 ...]]",
    summary: "update information of available charts locally from chart repositories",
    aliases: ["up"],
    flags: timeoutFlag,
  },

  search: { usage: "search [keyword]", summary: "search for a keyword in charts", isGroup: true },
  "search hub": {
    usage: "hub [KEYWORD]",
    summary: "search for charts in the Artifact Hub or your own hub instance",
    flags: {
      endpoint: flag.string(),
      ...maxColumnWidthFlag,
      listRepoUrl: flag.boolean(),
      failOnNoResult: flag.boolean(),
      ...outputFlag,
    },
  },
  "search repo": {
    usage: "repo [keyword]",
    summary: "search repositories for a keyword in charts",
    flags: {
      regexp: flag.boolean({ shorthand: "r" }),
      versions: flag.boolean({ shorthand: "l" }),
      ...develFlag,
      version: flag.string(),
      ...maxColumnWidthFlag,
      failOnNoResult: flag.boolean(),
      ...outputFlag,
    },
  },

  verify: {
    usage: "verify PATH",
    summary: "verify that a chart at the given path has been signed and is valid",
    arguments: { exactly: 1 },
    flags: keyringFlag,
  },

  get: { usage: "get", summary: "download extended information of a named release", isGroup: true },
  "get all": {
    usage: "all RELEASE_NAME",
    summary: "download all information for a named release",
    arguments: { exactly: 1 },
    flags: { ...revisionFlag, template: flag.string() },
  },
  "get values": {
    usage: "values RELEASE_NAME",
    summary: "download the values file for a named release",
    arguments: { exactly: 1 },
    flags: { ...revisionFlag, allValues: flag.boolean({ name: "all", shorthand: "a" }), ...outputFlag },
  },
  "get manifest": {
    usage: "manifest RELEASE_NAME",
    summary: "download the manifest for a named release",
    arguments: { exactly: 1 },
    flags: revisionFlag,
  },
  "get hooks": {
    usage: "hooks RELEASE_NAME",
    summary: "download all hooks for a named release",
    arguments: { exactly: 1 },
    flags: revisionFlag,
  },
  "get notes": {
    usage: "notes RELEASE_NAME",
    summary: "download the notes for a named release",
    arguments: { exactly: 1 },
    flags: revisionFlag,
  },
  "get metadata": {
    usage: "metadata RELEASE_NAME",
    summary: "This command fetches metadata for a given release",
    arguments: { exactly: 1 },
    flags: { ...revisionFlag, ...outputFlag },
  },

  history: {
    usage: "history RELEASE_NAME",
    summary: "fetch release history",
    aliases: ["hist"],
    arguments: { exactly: 1 },
    flags: { max: flag.integer(), showRollbackRevision: flag.boolean(), ...outputFlag },
  },

  install: {
    usage: "install [NAME] [CHART]",
    summary: "install a chart",
    arguments: { atLeast: 1 },
    flags: { ...installFlags, hideSecret: flag.boolean(), ...outputFlag },
    exclusiveFlags: exclusiveForceFlags,
  },

  list: {
    usage: "list",
    summary: "list releases",
    aliases: ["ls"],
    arguments: { exactly: 0 },
    flags: {
      short: flag.boolean({ shorthand: "q" }),
      noHeaders: flag.boolean(),
      timeFormat: flag.string(),
      byDate: flag.boolean({ name: "date", shorthand: "d" }),
      reverse: flag.boolean({ shorthand: "r" }),
      uninstalled: flag.boolean(),
      superseded: flag.boolean(),
      uninstalling: flag.boolean(),
      deployed: flag.boolean(),
      failed: flag.boolean(),
      pending: flag.boolean(),
      allNamespaces: flag.boolean({ shorthand: "A" }),
      max: flag.integer({ shorthand: "m" }),
      offset: flag.integer(),
      filter: flag.string({ shorthand: "f" }),
      selector: flag.string({ shorthand: "l" }),
      ...outputFlag,
    },
  },

  test: {
    usage: "test [RELEASE]",
    summary: "run tests for a release",
    arguments: { exactly: 1 },
    flags: { ...timeoutFlag, logs: flag.boolean(), filters: flag.stringSlice({ name: "filter" }) },
  },

  rollback: {
    usage: "rollback <RELEASE> [REVISION]",
    summary: "roll back a release to a previous revision",
    arguments: { atLeast: 1 },
    flags: {
      description: flag.string(),
      ...forceFlags,
      serverSideApply: flag.string({ name: "server-side" }),
      disableHooks: flag.boolean({ name: "no-hooks" }),
      ...timeoutFlag,
      waitForJobs: flag.boolean(),
      cleanupOnFail: flag.boolean(),
      historyMax: flag.integer(),
      ...optionalDryRunFlag,
      ...waitFlag,
    },
    exclusiveFlags: exclusiveForceFlags,
  },

  status: {
    usage: "status RELEASE_NAME",
    summary: "display the status of the named release",
    arguments: { exactly: 1 },
    flags: { ...revisionFlag, ...outputFlag },
  },

  template: {
    usage: "template [NAME] [CHART]",
    summary: "locally render templates",
    arguments: { atLeast: 1 },
    flags: {
      ...installFlags,
      hideNotes: flag.boolean({ hidden: true, deprecated: unusedByTemplate }),
      renderSubchartNotes: flag.boolean({ hidden: true, deprecated: unusedByTemplate }),
      showOnly: flag.stringArray({ shorthand: "s" }),
      outputDir: flag.string(),
      validate: flag.boolean({ deprecated: "use '--dry-run=server' instead" }),
      includeCrds: flag.boolean(),
      skipTests: flag.boolean(),
      isUpgrade: flag.boolean(),
      kubeVersion: flag.string(),
      apiVersions: flag.stringSlice({ shorthand: "a" }),
      useReleaseName: flag.boolean({ name: "release-name" }),
    },
    exclusiveFlags: [...exclusiveForceFlags, ["validate", "dry-run"]],
  },

  uninstall: {
    usage: "uninstall RELEASE_NAME [...]",
    summary: "uninstall a release",
    aliases: ["del", "delete", "un"],
    suggestFor: ["remove", "rm"],
    arguments: { atLeast: 1 },
    flags: {
      dryRun: flag.boolean(),
      disableHooks: flag.boolean({ name: "no-hooks" }),
      ignoreNotFound: flag.boolean(),
      keepHistory: flag.boolean(),
      cascade: flag.string(),
      ...timeoutFlag,
      description: flag.string(),
      ...waitFlag,
    },
  },

  upgrade: {
    usage: "upgrade [RELEASE] [CHART]",
    summary: "upgrade a release",
    arguments: { exactly: 2 },
    flags: {
      ...deployFlags,
      install: flag.boolean({ shorthand: "i" }),
      hideSecret: flag.boolean(),
      serverSideApply: flag.string({ name: "server-side" }),
      resetValues: flag.boolean(),
      reuseValues: flag.boolean(),
      resetThenReuseValues: flag.boolean(),
      historyMax: flag.integer(),
      cleanupOnFail: flag.boolean(),
      ...outputFlag,
    },
    exclusiveFlags: exclusiveForceFlags,
  },

  completion: {
    usage: "completion",
    summary: "generate autocompletion scripts for the specified shell",
    isGroup: true,
  },
  "completion bash": {
    usage: "bash",
    summary: "generate autocompletion script for bash",
    arguments: { exactly: 0 },
    flags: noDescriptionsFlag,
  },
  "completion zsh": {
    usage: "zsh",
    summary: "generate autocompletion script for zsh",
    arguments: { exactly: 0 },
    flags: noDescriptionsFlag,
  },
  "completion fish": {
    usage: "fish",
    summary: "generate autocompletion script for fish",
    arguments: { exactly: 0 },
    flags: noDescriptionsFlag,
  },
  "completion powershell": {
    usage: "powershell",
    summary: "generate autocompletion script for powershell",
    arguments: { exactly: 0 },
    flags: noDescriptionsFlag,
  },

  env: { usage: "env", summary: "helm client environment information", arguments: { atMost: 1 } },

  plugin: { usage: "plugin", summary: "install, list, or uninstall Helm plugins", isGroup: true },
  "plugin install": {
    usage: "install [options] <path|url>",
    summary: "install a Helm plugin",
    aliases: ["add"],
    arguments: { exactly: 1 },
    flags: {
      version: flag.string(),
      verify: flag.boolean(),
      ...keyringFlag,
      ...loginFlags,
      ...tlsFlags,
      ...plainHttpFlag,
    },
  },
  "plugin list": {
    usage: "list",
    summary: "list installed Helm plugins",
    aliases: ["ls"],
    flags: { type: flag.string() },
  },
  "plugin uninstall": {
    usage: "uninstall <plugin>...",
    summary: "uninstall one or more Helm plugins",
    aliases: ["rm", "remove"],
  },
  "plugin update": { usage: "update <plugin>...", summary: "update one or more Helm plugins", aliases: ["up"] },
  "plugin package": {
    usage: "package [PATH]",
    summary: "package a plugin directory into a plugin archive",
    arguments: { exactly: 1 },
    flags: {
      sign: flag.boolean(),
      key: flag.string(),
      ...keyringFlag,
      passphraseFile: flag.string(),
      destination: flag.string({ shorthand: "d" }),
    },
  },
  "plugin verify": {
    usage: "verify [PATH]",
    summary: "verify that a plugin at the given path has been signed and is valid",
    arguments: { exactly: 1 },
    flags: keyringFlag,
  },

  version: {
    usage: "version",
    summary: "print the helm version information",
    arguments: { exactly: 0 },
    flags: { short: flag.boolean(), template: flag.string() },
  },

  docs: {
    usage: "docs",
    summary: "generate documentation as markdown or man pages",
    hidden: true,
    arguments: { exactly: 0 },
    flags: { directory: flag.string({ name: "dir" }), type: flag.string(), generateHeaders: flag.boolean() },
  },

  registry: { usage: "registry", summary: "login to or logout from a registry", isGroup: true },
  "registry login": {
    usage: "login [host]",
    summary: "login to a registry",
    arguments: { atLeast: 1 },
    flags: {
      username: flag.string({ shorthand: "u" }),
      password: flag.string({ shorthand: "p" }),
      passwordFromStdin: flag.boolean({ name: "password-stdin" }),
      ...tlsFlags,
      insecureSkipTlsVerify: flag.boolean({ name: "insecure" }),
      ...plainHttpFlag,
    },
  },
  "registry logout": { usage: "logout [host]", summary: "logout from a registry", arguments: { atLeast: 1 } },

  push: {
    usage: "push [chart] [remote]",
    summary: "push a chart to remote",
    arguments: { atLeast: 2 },
    flags: { ...tlsFlags, ...plainHttpFlag, ...loginFlags },
  },
} as const satisfies Readonly<Record<string, CommandDefinition>>;

type Commands = typeof commands;
export type CommandPath = keyof Commands;
export type RunnableCommandPath = { [Path in CommandPath]: Commands[Path] extends { isGroup: true } ? never : Path }[CommandPath];
export type CommandFlags<Path extends CommandPath> = Commands[Path] extends { flags: infer Flags extends FlagSet } ? Flags : Record<never, never>;
export type CommandOptions<Path extends CommandPath> = FlagValues<CommandFlags<Path>>;

const commandTable: Readonly<Record<string, CommandDefinition>> = commands;

/** The text that Helm shows for the built-in "help" command, which has no entry in the table. */
export const helpCommandSummary = "Help about any command";

export interface FoundCommand {
  /** Empty for "helm" itself. */
  readonly path: CommandPath | "";
  /** The arguments without the names of the command. */
  readonly arguments: readonly string[];
}

/** Lists the names of the commands right below a command. */
export function getSubcommandNames(path: CommandPath | ""): string[] {
  const prefix = path === "" ? "" : `${path} `;
  return Object.keys(commandTable)
    .filter((name) => name.startsWith(prefix) && name !== path && !name.slice(prefix.length).includes(" "))
    .map((name) => name.slice(prefix.length));
}

/** Lists the commands right below a command as the help texts show them. Plugins add commands to "helm" itself. */
export function describeSubcommands(
  path: CommandPath | "",
  pluginCommands: ReadonlyArray<{ readonly name: string; readonly summary: string }> = [],
): Array<{ readonly name: string; readonly summary: string }> {
  const prefix = path === "" ? "" : `${path} `;
  const listedCommands = getSubcommandNames(path).flatMap((name) => {
    const definition = commandTable[`${prefix}${name}`];
    return definition === undefined || definition.hidden ? [] : [{ name, summary: definition.summary }];
  });
  const extraCommands = path === "" ? [{ name: "help", summary: helpCommandSummary }, ...pluginCommands] : [];
  return [...listedCommands, ...extraCommands].sort((left, right) => left.name < right.name ? -1 : 1);
}

export function getCommandDefinition(path: CommandPath): CommandDefinition {
  return commands[path];
}

export function getCommandFlags(path: CommandPath | ""): FlagSet {
  return path === "" ? globalFlags : { ...globalFlags, ...getCommandDefinition(path).flags };
}

/** Finds the command that the arguments name. Flags can stand anywhere between the names. */
export function findCommand(arguments_: readonly string[]): FoundCommand {
  let path: CommandPath | "" = "";
  let remaining = arguments_;
  for (;;) {
    const flags = indexFlags(getCommandFlags(path));
    const nameIndex = findFirstPositional(remaining, flags);
    const subcommand: CommandPath | undefined = nameIndex === undefined ? undefined : findSubcommand(path, remaining[nameIndex] ?? "");
    if (nameIndex === undefined || subcommand === undefined) return { path, arguments: remaining };
    path = subcommand;
    remaining = [...remaining.slice(0, nameIndex), ...remaining.slice(nameIndex + 1)];
  }
}

/** Finds the first argument that is neither a flag nor the value of a flag. */
export function findFirstPositional(arguments_: readonly string[], { byName, byShorthand }: FlagIndex): number | undefined {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (argument === "--") return undefined;
    if (!argument.startsWith("-")) {
      if (argument !== "") return index;
      continue;
    }
    if (argument.includes("=")) continue;
    const isLong = argument.startsWith("--");
    const definition = isLong ? byName.get(argument.slice(2)) : byShorthand.get(argument.charAt(1));
    if ((isLong || argument.length === 2) && definition?.valueWhenOmitted === undefined) index += 1;
  }
  return undefined;
}

/** Describes an unknown command with the names that the user may have meant. */
export function formatUnknownCommand(name: string, pluginNames: readonly string[], quote: (text: string) => string): string {
  const typedName = name.toLowerCase();
  const suggestions: string[] = [];
  const candidates = [
    ...getSubcommandNames("").map((candidate) => ({ name: candidate, ...commandTable[candidate] })),
    ...pluginNames.map((candidate): { name: string; hidden?: boolean; suggestFor?: readonly string[] } => ({ name: candidate })),
    { name: "help" },
  ];
  for (const { name: candidate, hidden = false, suggestFor = [] } of candidates) {
    if (hidden) continue;
    if (candidate.startsWith(typedName) || getEditDistance(typedName, candidate) <= 2) suggestions.push(candidate);
    if (suggestFor.includes(typedName)) suggestions.push(candidate);
  }
  const hint = suggestions.length === 0 ? "" : `\n\nDid you mean this?\n${suggestions.map((suggestion) => `\t${suggestion}\n`).join("")}`;
  return `unknown command ${quote(name)} for "helm"${hint}`;
}

/** Throws when a command got too few or too many arguments, or flags that exclude each other. */
export function validateCommandUsage(path: CommandPath, positionals: readonly string[], changedFlags: ReadonlySet<string>): void {
  const { usage, arguments: rule, exclusiveFlags = [] } = getCommandDefinition(path);
  const requirement = rule === undefined ? undefined : describeViolation(rule, positionals.length);
  if (requirement !== undefined) {
    const parent = path.includes(" ") ? `${path.slice(0, path.lastIndexOf(" "))} ` : "";
    throw new Error(`"helm ${path}" ${requirement}\n\nUsage:  helm ${parent}${usage} [flags]`);
  }
  const groups = exclusiveFlags.map((group) => ({ group, name: group.join(" ") })).sort((left, right) => left.name < right.name ? -1 : 1);
  for (const { group, name } of groups) {
    const used = group.filter((flagName) => changedFlags.has(flagName)).sort();
    if (used.length > 1) {
      throw new Error(`if any flags in the group [${name}] are set none of the others can be; [${used.join(" ")}] were all set`);
    }
  }
}

function describeViolation(rule: ArgumentRule, count: number): string | undefined {
  const formatCount = (expected: number): string => `${expected} argument${expected === 1 ? "" : "s"}`;
  if ("atLeast" in rule) return count < rule.atLeast ? `requires at least ${formatCount(rule.atLeast)}` : undefined;
  if ("atMost" in rule) return count > rule.atMost ? `accepts at most ${formatCount(rule.atMost)}` : undefined;
  if (count === rule.exactly) return undefined;
  return rule.exactly === 0 ? "accepts no arguments" : `requires ${formatCount(rule.exactly)}`;
}

function findSubcommand(path: CommandPath | "", name: string): CommandPath | undefined {
  const prefix = path === "" ? "" : `${path} `;
  const subcommand = getSubcommandNames(path)
    .find((candidate) => candidate === name || commandTable[`${prefix}${candidate}`]?.aliases?.includes(name));
  return subcommand === undefined ? undefined : `${prefix}${subcommand}` as CommandPath;
}

/** The number of characters to insert, delete or replace to turn one text into the other. */
function getEditDistance(left: string, right: string): number {
  let previousRow = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const currentRow = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const replaced = (previousRow[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1);
      currentRow.push(Math.min(replaced, (previousRow[column] ?? 0) + 1, (currentRow[column - 1] ?? 0) + 1));
    }
    previousRow = currentRow;
  }
  return previousRow[right.length] ?? 0;
}
