import { getSubcommandNames, globalFlags, type GlobalOptions } from "./cli-commands.js";
import { logError } from "./cli-context.js";
import { parseFlags } from "./cli-flags.js";
import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { listInstalledPlugins, type HelmInstalledPlugin } from "../plugins/plugin-loader.js";

export interface PluginCommand {
  readonly name: string;
  readonly usage: string;
  readonly summary: string;
  readonly description: string;
  readonly plugin: HelmInstalledPlugin;
}

/** The global flags that Helm keeps for itself when it starts a plugin. All other arguments go to the plugin. */
const flagsWithValue = new Set([
  "--kube-context", "--namespace", "-n", "--kubeconfig", "--kube-apiserver", "--kube-token", "--kube-as-user", "--kube-as-group",
  "--kube-ca-file", "--registry-config", "--repository-cache", "--repository-config", "--kube-insecure-skip-tls-verify",
  "--kube-tls-server-name",
]);

/** Lists the commands that plugins add to Helm. */
export async function loadPluginCommands(): Promise<readonly PluginCommand[]> {
  if (process.env.HELM_NO_PLUGINS === "1") return [];
  let plugins: readonly HelmInstalledPlugin[];
  try {
    plugins = await listInstalledPlugins();
  } catch (error) {
    logError("failed to load plugins", [["error", errorMessage(error)]]);
    return [];
  }

  const usedNames = new Set(getSubcommandNames(""));
  const commands: PluginCommand[] = [];
  for (const plugin of plugins) {
    if (plugin.type !== "cli/v1") continue;
    const readText = (key: string): string => typeof plugin.config[key] === "string" ? plugin.config[key] : "";
    const usage = readText("usage") || plugin.name;
    const name = usage.split(" ", 1)[0] ?? usage;
    if (usedNames.has(name)) {
      logError("failed to load plugins: name conflicts", [["name", name]]);
      break;
    }
    usedNames.add(name);
    commands.push({
      name,
      usage,
      summary: readText("shortHelp") || `the ${quoteGoString(plugin.name)} plugin`,
      description: readText("longHelp"),
      plugin,
    });
  }
  return commands;
}

export interface PluginArguments {
  readonly globalOptions: GlobalOptions;
  readonly pluginArguments: readonly string[];
}

export function parsePluginArguments(arguments_: readonly string[]): PluginArguments {
  const helmArguments: string[] = [];
  const pluginArguments: string[] = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (flagsWithValue.has(argument)) {
      helmArguments.push(...arguments_.slice(index, index + 2));
      index += 1;
    } else if (argument === "--debug" || argument.includes("=") && flagsWithValue.has(argument.slice(0, argument.indexOf("=")))) {
      helmArguments.push(argument);
    } else pluginArguments.push(argument);
  }
  return { globalOptions: parseFlags(helmArguments, globalFlags).options, pluginArguments };
}
