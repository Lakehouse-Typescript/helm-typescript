import { bytesToGoString } from "../compat/go-string.js";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { getHelmEnvironment } from "../cli/environment.js";
import { errorMessage, isMissingFile, readFile } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatHelmLog, type HelmLogAttribute } from "../helm-log.js";
import { parsePluginMetadata, type HelmPluginMetadata } from "./plugin-metadata.js";
import { compareUtf8 } from "../string-order.js";

export interface HelmInstalledPlugin extends HelmPluginMetadata {
  /** The directory of the plugin. */
  readonly path: string;
}

export interface PluginDirectoryOptions {
  /** One or more directories, separated like in PATH. The default is HELM_PLUGINS. */
  readonly pluginsDirectory?: string;
  /** Receives log lines, for example about plugins that cannot be loaded. The default is to print them on stderr. */
  readonly onWarning?: (line: string) => void;
}

/** Loads the plugin in a directory. */
export async function loadPluginMetadata(pluginDirectory: string): Promise<HelmInstalledPlugin> {
  const filePath = path.join(pluginDirectory, "plugin.yaml");
  let content: string;
  try {
    content = bytesToGoString(await readFile(filePath));
  } catch (error) {
    throw new Error(`failed to read plugin at ${quoteGoString(filePath)}: ${errorMessage(error)}`, { cause: error });
  }
  const metadata = parsePluginMetadata(content, pluginDirectory);
  if (metadata.runtime === "extism/v1") await checkWasmFile(path.join(pluginDirectory, "plugin.wasm"));
  return { ...metadata, path: pluginDirectory };
}

async function checkWasmFile(wasmPath: string): Promise<void> {
  try {
    await stat(wasmPath);
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`wasm binary missing for extism/v1 plugin: ${quoteGoString(wasmPath)}`, { cause: error });
    throw new Error(`failed to stat extism/v1 plugin wasm binary ${quoteGoString(wasmPath)}: ${errorMessage(error)}`, { cause: error });
  }
}

/** Lists the directories that hold plugins. New plugins go into the first one. */
export function getPluginDirectories({ pluginsDirectory }: PluginDirectoryOptions = {}): string[] {
  return (pluginsDirectory ?? getHelmEnvironment().HELM_PLUGINS ?? "").split(path.delimiter).filter(Boolean);
}

/** Loads all installed plugins. A broken plugin is logged and left out. */
export async function listInstalledPlugins(options: PluginDirectoryOptions = {}): Promise<HelmInstalledPlugin[]> {
  const plugins: HelmInstalledPlugin[] = [];
  for (const directory of getPluginDirectories(options)) plugins.push(...await loadPluginsIn(directory, options));
  return plugins;
}

async function loadPluginsIn(directory: string, options: PluginDirectoryOptions): Promise<HelmInstalledPlugin[]> {
  const names = await readdir(directory).catch(() => []);
  const plugins = new Map<string, HelmInstalledPlugin>();
  for (const name of names.sort(compareUtf8)) {
    const pluginDirectory = path.join(directory, name);
    const filePath = path.join(pluginDirectory, "plugin.yaml");
    if (!await exists(filePath)) continue;
    let plugin: HelmInstalledPlugin;
    try {
      plugin = await loadPluginMetadata(pluginDirectory);
    } catch (error) {
      reportBrokenPlugin(filePath, errorMessage(error), options);
      continue;
    }
    const other = plugins.get(plugin.name);
    if (other !== undefined) {
      throw new Error(`two plugins claim the name ${quoteGoString(plugin.name)} at ${quoteGoString(other.path)} and ${quoteGoString(plugin.path)}`);
    }
    plugins.set(plugin.name, plugin);
  }
  return [...plugins.values()];
}

function exists(filePath: string): Promise<boolean> {
  return lstat(filePath).then(() => true, () => false);
}

const reportedProblems = new Set<string>();

/** Logs a broken plugin once, however often the plugins are loaded. */
function reportBrokenPlugin(filePath: string, problem: string, options: PluginDirectoryOptions): void {
  const key = `${filePath}\n${problem}`;
  if (reportedProblems.has(key)) return;
  reportedProblems.add(key);
  logPluginProblem(options, "failed to load plugin (ignoring)", [["plugin_yaml", filePath], ["error", problem]]);
}

export function logPluginProblem(options: PluginDirectoryOptions, message: string, attributes: readonly HelmLogAttribute[]): void {
  const line = formatHelmLog("WARN", message, attributes);
  if (options.onWarning) options.onWarning(line);
  else process.stderr.write(line);
}
