import { errorMessage } from "../compat/go-errors.js";
import {
  findCommand,
  findFirstPositional,
  formatUnknownCommand,
  getCommandDefinition,
  getCommandFlags,
  globalFlags,
  validateCommandUsage,
  type CommandPath,
  type GlobalOptions,
  type RunnableCommandPath,
} from "./cli-commands.js";
import { logWarning, printOutput, printWarning, type CommandContext } from "./cli-context.js";
import { indexFlags, parseFlags } from "./cli-flags.js";
import { getDefaultColorMode, getHelmEnvironment, parseColorMode, type ColorMode } from "./environment.js";
import { describeExpiredRepositories } from "../repositories/expired-repositories.js";
import { quoteGoString } from "../compat/go-quote.js";

type CommandRunner = (input: {
  readonly options: Readonly<Record<string, unknown>>;
  readonly positionals: readonly string[];
  readonly context: CommandContext;
}) => Promise<void>;

const environmentVariables: Readonly<Partial<Record<keyof GlobalOptions, string>>> = {
  namespace: "HELM_NAMESPACE",
  kubeConfig: "KUBECONFIG",
  kubeContext: "HELM_KUBECONTEXT",
  kubeToken: "HELM_KUBETOKEN",
  kubeAsUser: "HELM_KUBEASUSER",
  kubeAsGroups: "HELM_KUBEASGROUPS",
  kubeApiServer: "HELM_KUBEAPISERVER",
  kubeCaFile: "HELM_KUBECAFILE",
  kubeTlsServerName: "HELM_KUBETLS_SERVER_NAME",
  kubeInsecureSkipTlsVerify: "HELM_KUBEINSECURE_SKIP_TLS_VERIFY",
  debug: "HELM_DEBUG",
  registryConfig: "HELM_REGISTRY_CONFIG",
  repositoryConfig: "HELM_REPOSITORY_CONFIG",
  repositoryCache: "HELM_REPOSITORY_CACHE",
  contentCache: "HELM_CONTENT_CACHE",
  burstLimit: "HELM_BURST_LIMIT",
  qps: "HELM_QPS",
};

/** Runs one Helm command and sets the exit code of the process. */
export async function runCli(arguments_: readonly string[]): Promise<void> {
  try {
    await runCommandLine(arguments_);
  } catch (error) {
    printWarning(`Error: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}

async function runCommandLine(arguments_: readonly string[]): Promise<void> {
  // Helm reads the color mode before anything else, so a wrong one fails every command, even "help".
  const { colorMode: colorText = getDefaultColorMode(), repositoryConfig } = parseFlags(arguments_, globalFlags, { lenient: true }).options;
  const colorMode = parseColorMode(colorText);
  if (colorMode === undefined) {
    logWarning("command failed", [["error", `invalid color mode ${quoteGoString(colorText)}: must be one of: never, auto, always`]]);
    process.exitCode = 1;
    return;
  }
  printWarning(await describeExpiredRepositories(repositoryConfig));

  const { path, arguments: commandArguments } = findCommand(arguments_);
  if (path === "") return runRootCommand(commandArguments);
  const { options, positionals, changed } = parseFlags(commandArguments, getCommandFlags(path), { onWarning: printWarning });
  if (options.help || getCommandDefinition(path).isGroup) return printCommandHelp(path);
  validateCommandUsage(path, positionals, changed);

  const context = applyGlobalOptions(options, colorMode);
  const commandOptions = Object.fromEntries(Object.entries(options).filter(([key]) => !Object.hasOwn(globalFlags, key)));
  const runner = await loadCommandRunner(path as RunnableCommandPath);
  await runner({ options: commandOptions, positionals, context });
}

/** Handles everything that the command table does not describe: help, shell completion and plugins. */
async function runRootCommand(arguments_: readonly string[]): Promise<void> {
  const nameIndex = findFirstPositional(arguments_, indexFlags(globalFlags));
  const name = nameIndex === undefined ? undefined : arguments_[nameIndex];
  if (nameIndex === undefined || name === undefined) {
    parseFlags(arguments_, globalFlags, { onWarning: printWarning });
    return printRootHelp();
  }

  const otherArguments = [...arguments_.slice(0, nameIndex), ...arguments_.slice(nameIndex + 1)];
  if (name === "help") return runHelpCommand(otherArguments);
  if (name === "__complete" || name === "__completeNoDesc") {
    const { runCompletionRequest } = await import("./completion.js");
    const { connection } = applyGlobalOptions(parseFlags(otherArguments, globalFlags, { lenient: true }).options, getDefaultColorMode());
    return runCompletionRequest(otherArguments, name === "__completeNoDesc", connection);
  }

  const { loadPluginCommands, parsePluginArguments } = await import("./cli-plugins.js");
  const plugins = await loadPluginCommands();
  const plugin = plugins.find((candidate) => candidate.name === name);
  if (plugin === undefined) {
    printWarning(`Error: ${formatUnknownCommand(name, plugins.map((candidate) => candidate.name), quoteGoString)}\nRun 'helm --help' for usage.\n`);
    process.exitCode = 1;
    return;
  }
  const { runPluginCommand } = await import("../plugins/plugin-runtime.js");
  const { globalOptions, pluginArguments } = parsePluginArguments(otherArguments);
  applyGlobalOptions(globalOptions, getDefaultColorMode());
  const exitCode = await runPluginCommand(plugin.plugin, pluginArguments);
  if (exitCode !== 0) printWarning(`Error: plugin ${quoteGoString(plugin.plugin.name)} exited with error\n`);
  process.exitCode = exitCode;
}

async function runHelpCommand(arguments_: readonly string[]): Promise<void> {
  const { options, positionals } = parseFlags(arguments_, globalFlags, { onWarning: printWarning });
  if (options.help || positionals[0] === "help") return printCommandHelp("help");
  if (positionals.length === 0) return printRootHelp();
  const { path } = findCommand(positionals);
  if (path !== "") return printCommandHelp(path);

  const { pluginHelpText, rootUsageText } = await import("./cli-help.js");
  const { loadPluginCommands } = await import("./cli-plugins.js");
  const plugins = await loadPluginCommands();
  const plugin = plugins.find((candidate) => candidate.name === positionals[0]);
  if (plugin !== undefined) printOutput(invokedHelp(pluginHelpText(plugin)));
  else printWarning(`Unknown help topic [${positionals.map(quoteWithBackquotes).join(" ")}]\n${rootUsageText(plugins, "error")}`);
}

function invokedHelp(text: string): string {
  const name = process.argv[1]?.split(/[\\/]/).pop();
  if (name !== "helm-ts" && name !== "helm-typescript") return text;
  return text.replace(/(^[ \t]*(?:- )?|['"`])helm(?= )/gm, "$1" + name);
}

async function printRootHelp(): Promise<void> {
  const [{ rootHelpText }, { loadPluginCommands }] = await Promise.all([import("./cli-help.js"), import("./cli-plugins.js")]);
  printOutput(invokedHelp(rootHelpText(await loadPluginCommands())));
}

async function printCommandHelp(path: CommandPath | "help"): Promise<void> {
  const { readCommandHelp } = await import("../command-help-snapshots.js");
  printOutput(invokedHelp(readCommandHelp(path)));
}

/** Makes the global flags visible to the library, and to plugins, as environment variables. */
function applyGlobalOptions(options: GlobalOptions, colorMode: ColorMode): CommandContext {
  for (const [key, variable] of Object.entries(environmentVariables)) {
    const value = options[key as keyof GlobalOptions];
    if (value !== undefined) process.env[variable] = String(value);
  }
  const { kubeConfig, kubeAsGroups } = options;
  return {
    debug: getHelmEnvironment().HELM_DEBUG === "true",
    colorMode,
    connection: {
      ...(kubeConfig === undefined ? {} : { kubeConfig }),
      ...(kubeAsGroups === undefined ? {} : { kubeAsGroups }),
    },
  };
}

/** Loads only the code that a command needs, which keeps the others fast to start. */
export async function loadCommandRunner(path: RunnableCommandPath): Promise<CommandRunner> {
  const runners = await importRunners(path.split(" ", 1)[0] ?? "");
  // The command table and the runners use the same names, so the options fit the runner.
  return (runners as unknown as Readonly<Record<string, CommandRunner>>)[path] as CommandRunner;
}

async function importRunners(commandName: string): Promise<object> {
  switch (commandName) {
    case "completion":
    case "docs":
    case "env":
    case "plugin":
    case "version":
      return (await import("./cli-tool-commands.js")).toolCommands;
    case "push":
    case "registry":
    case "repo":
    case "search":
      return (await import("./cli-repository-commands.js")).repositoryCommands;
    case "get":
    case "history":
    case "list":
    case "rollback":
    case "status":
    case "test":
    case "uninstall":
      return (await import("./cli-release-commands.js")).releaseCommands;
    case "install":
    case "template":
    case "upgrade":
      return (await import("./cli-install-commands.js")).installCommands;
    default:
      return (await import("./cli-chart-commands.js")).chartCommands;
  }
}

/** Quotes text like Go's %#q: with backquotes when the text allows it. */
function quoteWithBackquotes(text: string): string {
  const quoted = quoteGoString(text);
  const isPlain = quoted.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\").replaceAll("\\t", "\t") === text;
  return isPlain && !text.includes("`") ? `\`${text}\`` : quoted;
}
