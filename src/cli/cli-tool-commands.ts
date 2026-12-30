import path from "node:path";
import { commands, getSubcommandNames, type CommandPath } from "./cli-commands.js";
import { commandOutput, printOutput, printWarning, type CommandInput, type CommandRunners } from "./cli-context.js";
import { rootHelpText } from "./cli-help.js";
import { promptForPassword, readPassphraseFile } from "./cli-input.js";
import { readCommandHelp } from "../command-help-snapshots.js";
import { generateCompletionScript, type CompletionShell } from "../completion-script.js";
import { writeHelmDocumentation, type HelmDocumentationCommand, type HelmDocumentationFormat } from "./docs.js";
import { getHelmEnvironment } from "./environment.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatToolVersion, TOOL_VERSION_INFO } from "../package-version.js";
import { installPlugin, uninstallPlugins, updatePlugins } from "../plugins/plugin-installer.js";
import { formatPluginList, packagePlugin, verifyPlugin } from "../plugins/plugin-package.js";

type ToolCommand =
  | "completion bash" | "completion fish" | "completion powershell" | "completion zsh"
  | "docs" | "env" | "version"
  | "plugin install" | "plugin list" | "plugin package" | "plugin uninstall" | "plugin update" | "plugin verify";

export const toolCommands: CommandRunners<ToolCommand> = {
  "completion bash": (input) => printCompletionScript("bash", input),
  "completion fish": (input) => printCompletionScript("fish", input),
  "completion powershell": (input) => printCompletionScript("powershell", input),
  "completion zsh": (input) => printCompletionScript("zsh", input),

  async docs({ options: { directory = "./", type = "markdown", generateHeaders = false } }) {
    await writeHelmDocumentation({
      directory,
      format: parseDocumentationFormat(type),
      generateHeaders,
      commands: listDocumentedCommands(),
    });
  },

  async env({ positionals: [name], context: { debug, connection } }) {
    // Helm reads the global flags twice here, so every group shows up twice.
    const { kubeConfig, kubeAsGroups } = connection;
    const environment = getHelmEnvironment({
      debug,
      ...(kubeConfig === undefined ? {} : { kubeConfig }),
      ...(kubeAsGroups === undefined ? {} : { kubeAsGroups: [...kubeAsGroups, ...kubeAsGroups] }),
    });
    if (name !== undefined) printOutput(`${environment[name] ?? ""}\n`);
    else printOutput(Object.keys(environment).sort().map((key) => `${key}="${environment[key]}"\n`).join(""));
  },

  async "plugin install"({ options, positionals: [source = ""] }) {
    await installPlugin(source, { ...options, ...commandOutput });
  },
  async "plugin list"({ options }) {
    printOutput(await formatPluginList({ ...options, onWarning: printWarning }));
  },
  async "plugin package"({ options, positionals: [directory = ""] }) {
    const { passphraseFile = "", ...packageOptions } = options;
    const passphraseFetcher = async (keyName: string): Promise<string> => passphraseFile === ""
      ? promptForPassword(`Password for key ${quoteGoString(keyName)} >  `)
      : (await readPassphraseFile(passphraseFile)).replace(/[\r\n]+$/u, "");
    await packagePlugin(directory, { ...packageOptions, passphraseFetcher, onMessage: printOutput });
  },
  async "plugin uninstall"({ positionals }) {
    await uninstallPlugins(positionals, commandOutput);
  },
  async "plugin update"({ positionals }) {
    await updatePlugins(positionals, commandOutput);
  },
  async "plugin verify"({ options, positionals: [pluginPath = ""] }) {
    printOutput(await verifyPlugin(pluginPath, options));
  },

  async version({ options: { short = false, template = "" } }) {
    if (template !== "") {
      const [{ createToolInfo }, { goFunctions }, { renderGoTemplate }] = await Promise.all([
        import("../charts/chart-context.js"), import("../templates/template-functions.js"), import("../templates/template-renderer.js"),
      ]);
      printOutput(renderGoTemplate("_", template, createToolInfo(TOOL_VERSION_INFO), goFunctions));
    } else printOutput(short ? `${TOOL_VERSION_INFO.Version}\n` : formatToolVersion());
  },
};

async function printCompletionScript(
  shell: CompletionShell,
  { options: { noDescriptions = false } }: CommandInput<"completion bash">,
): Promise<void> {
  const configuredName = process.env.HELM_BIN;
  const invokedPath = configuredName === undefined ? process.argv[1] : undefined;
  // A command that runs the script file directly has no name of its own to complete.
  const isScriptFile = invokedPath === undefined || /\.[cm]?[jt]sx?$/iu.test(path.basename(invokedPath));
  printOutput(generateCompletionScript(shell, configuredName ?? (isScriptFile ? "helm" : invokedPath), noDescriptions));
}

function parseDocumentationFormat(type: string): HelmDocumentationFormat {
  if (type === "markdown" || type === "mdown" || type === "md") return "markdown";
  if (type === "man" || type === "bash") return type;
  throw new Error(`unknown doc type ${quoteGoString(type)}. Try 'markdown' or 'man'`);
}

function listDocumentedCommands(): HelmDocumentationCommand[] {
  const list = (path: CommandPath | ""): CommandPath[] => getSubcommandNames(path)
    .map((name) => (path === "" ? name : `${path} ${name}`) as CommandPath)
    .filter((subcommand) => !("hidden" in commands[subcommand]))
    .sort()
    .flatMap((subcommand) => [subcommand, ...list(subcommand)]);
  return [
    { path: [], help: rootHelpText() },
    ...list("").map((path) => ({ path: path.split(" "), help: readCommandHelp(path) })),
  ];
}
