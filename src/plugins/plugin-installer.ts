import { bytesToGoString } from "../compat/go-string.js";
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchContent } from "../repositories/getter.js";
import { errorMessage, isMissingFile, readFile, withErrorPrefix } from "../compat/go-errors.js";
import { goBaseName } from "../compat/go-path.js";
import { readTarGzip } from "../compat/encoding/go-tar.js";
import { quoteGoString } from "../compat/go-quote.js";
import { isOciUrl, parseChartReference } from "../registry/oci-reference.js";
import { downloadOciPlugin, type OciRegistryOptions } from "../registry/oci-registry.js";
import {
  getPluginDirectories,
  listInstalledPlugins,
  loadPluginMetadata,
  logPluginProblem,
  type HelmInstalledPlugin,
  type PluginDirectoryOptions,
} from "./plugin-loader.js";
import { parsePluginMetadata, type HelmPluginMetadata } from "./plugin-metadata.js";
import { getPluginArchiveName, verifyPluginArchive } from "./plugin-package.js";
import {
  clonePluginRepository,
  findPluginRepository,
  findRepositoryOrigin,
  unknownRepository,
  updateRepository,
  type PluginRepository,
} from "./plugin-repository.js";
import { runPluginHook } from "./plugin-runtime.js";
import { formatVerification, type ChartVerificationResult } from "../verification/provenance.js";

/* Installs, updates and removes plugins. */

export interface PluginInstallOptions extends PluginDirectoryOptions, OciRegistryOptions {
  /** Whether the plugin must have a valid signature. The default is true. */
  readonly verify?: boolean;
  readonly keyringPath?: string;
  /** Receives each part of the output as soon as it is known. */
  readonly onMessage?: (message: string) => void;
}

export interface PluginChangeOptions extends PluginDirectoryOptions {
  /** Receives each part of the output as soon as it is known. */
  readonly onMessage?: (message: string) => void;
}

interface PluginArchive {
  readonly content: Buffer;
  readonly provenance?: Buffer | undefined;
}

/** Where a plugin comes from. The name is that of its new directory. */
type PluginSource =
  | { readonly kind: "directory"; readonly name: string; readonly directory: string }
  | { readonly kind: "repository"; readonly name: string; readonly repository: PluginRepository }
  | {
    readonly kind: "archive";
    readonly name: string;
    /** The name that the signature must have for the archive. The default is made of the plugin's name and version. */
    readonly fileName?: string;
    readonly load: (verify: boolean) => Promise<PluginArchive>;
    readonly extractProblem: string;
  };

const maxArchiveBytes = 1024 * 1024 * 1024;
const maxArchiveEntries = 10_000;
const archiveSuffix = /\.(?:tar\.gz|tgz)$/u;

/** Installs a plugin from a directory, an archive, a registry or a Git repository. The result is what the command prints. */
export async function installPlugin(source: string, options: PluginInstallOptions = {}): Promise<string> {
  const { verify = true } = options;
  const output = createOutput(options);
  const plugin = await findPluginSource(source, options);
  if (plugin.kind === "directory") output.print("Installing plugin from local directory (development mode)\n");
  else if (!verify) output.print("WARNING: Skipping plugin signature verification\n");
  else if (plugin.kind === "repository") throw new Error("plugin source does not support verification. Use --verify=false to skip verification");
  else output.print("Verifying plugin signature...\n");

  const pluginsDirectory = getPluginDirectories(options)[0];
  if (pluginsDirectory === undefined) throw new Error("there is no directory for plugins");
  const destination = path.join(pluginsDirectory, plugin.name);
  await mkdir(pluginsDirectory, { recursive: true });
  await checkDestination(destination, options);

  if (plugin.kind === "directory") await linkPluginDirectory(plugin.directory, destination);
  else if (plugin.kind === "repository") await installRepository(plugin.repository, destination, options.version);
  else {
    const archive = await loadArchive(plugin, options);
    if (archive.verification) output.print(formatVerification(archive.verification, "Plugin"));
    await installArchive(archive, destination, plugin.extractProblem);
  }

  const installed = await withErrorPrefix("plugin is installed but unusable", () => loadPluginMetadata(destination));
  runPluginHook(installed, "install");
  output.print(`Installed plugin: ${installed.name}\n`);
  return output.text();
}

function createOutput({ onMessage }: PluginChangeOptions): { readonly print: (message: string) => void; readonly text: () => string } {
  const messages: string[] = [];
  return {
    print(message) {
      messages.push(message);
      onMessage?.(message);
    },
    text: () => messages.join(""),
  };
}

async function findPluginSource(source: string, options: PluginInstallOptions): Promise<PluginSource> {
  if (isOciUrl(source)) return describeRegistrySource(source, options);
  if (await stat(source).then(() => true, () => false)) return describeLocalSource(path.resolve(source));
  if (/^https?:\/\//u.test(source) && archiveSuffix.test(source)) return describeHttpSource(source);
  const problem = `cannot get information about plugin source ${quoteGoString(source)} (if it's a local directory, does it exist?), last error was`;
  return { kind: "repository", name: goBaseName(source), repository: await withErrorPrefix(problem, () => findPluginRepository(source)) };
}

async function describeRegistrySource(source: string, options: PluginInstallOptions): Promise<PluginSource> {
  const { repository } = await withErrorPrefix("invalid OCI reference", () => parseChartReference(source));
  // Helm does not print which plugin it pulled.
  const { onMessage: _onMessage, ...registryOptions } = options;
  return {
    kind: "archive",
    name: goBaseName(repository),
    extractProblem: "failed to extract plugin",
    load: () => withErrorPrefix(`failed to pull plugin from ${source}`, async () => {
      const { archive, provenance } = await downloadOciPlugin(source, registryOptions);
      return { content: archive, provenance };
    }),
  };
}

function describeLocalSource(source: string): PluginSource {
  const fileName = path.basename(source);
  if (!archiveSuffix.test(source)) return { kind: "directory", name: fileName, directory: source };
  return {
    kind: "archive",
    name: removeVersion(fileName),
    fileName,
    extractProblem: "failed to extract archive",
    async load(verify) {
      const content = await withErrorPrefix(verify ? "failed to read plugin file" : "failed to read archive", () => readFile(source));
      try {
        return { content, provenance: await readFile(`${source}.prov`) };
      } catch (error) {
        if (!verify || isMissingFile(error)) return { content };
        throw new Error(`failed to access provenance file ${source}.prov: ${errorMessage(error)}`, { cause: error });
      }
    },
  };
}

function describeHttpSource(source: string): PluginSource {
  const fileName = goBaseName(source);
  return {
    kind: "archive",
    name: removeVersion(fileName),
    fileName,
    extractProblem: "extracting files from archive",
    async load(verify) {
      const content = await (verify ? withErrorPrefix("failed to download plugin", () => fetchContent(source)) : fetchContent(source));
      return { content, provenance: await fetchContent(`${source}.prov`).catch(() => undefined) };
    },
  };
}

/** Turns "backup-1.2.0.tgz" into "backup". */
function removeVersion(fileName: string): string {
  return fileName.replace(archiveSuffix, "").replace(/(.*)-\d+\..*/u, "$1");
}

async function checkDestination(destination: string, options: PluginDirectoryOptions): Promise<void> {
  let problem = "<nil>";
  try {
    await stat(destination);
  } catch (error) {
    if (isMissingFile(error)) return;
    problem = errorMessage(error);
  }
  logPluginProblem(options, "plugin already exists", [["path", destination], ["error", problem]]);
  throw new Error("plugin already exists");
}

async function linkPluginDirectory(directory: string, destination: string): Promise<void> {
  if (!(await stat(directory)).isDirectory()) throw new Error("expected plugin to be a directory (containing a file 'plugin.yaml')");
  await checkPluginFile(directory);
  await symlink(directory, destination, process.platform === "win32" ? "junction" : "dir");
}

async function checkPluginFile(directory: string): Promise<void> {
  if (!await hasPluginFile(directory)) throw new Error("plugin metadata (plugin.yaml) missing");
}

function hasPluginFile(directory: string): Promise<boolean> {
  return stat(path.join(directory, "plugin.yaml")).then(() => true, () => false);
}

async function installRepository(repository: PluginRepository, destination: string, version: string | undefined): Promise<void> {
  await withStagingDirectory(destination, async (directory) => {
    clonePluginRepository(repository, directory, version);
    await checkPluginFile(directory);
    await rename(directory, destination);
  });
}

/** Gives an action a new directory, so that a failure or an interruption leaves no half-installed plugin behind. */
async function withStagingDirectory<T>(destination: string, action: (directory: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(path.dirname(destination), ".install-"));
  try {
    return await action(path.join(root, "plugin"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

interface CheckedArchive extends PluginArchive {
  readonly metadata: HelmPluginMetadata;
  readonly verification?: ChartVerificationResult;
}

async function loadArchive(
  { load, fileName }: Extract<PluginSource, { readonly kind: "archive" }>,
  { verify = true, keyringPath }: PluginInstallOptions,
): Promise<CheckedArchive> {
  const readMetadata = ({ content }: PluginArchive): Promise<HelmPluginMetadata> =>
    withErrorPrefix("failed to extract plugin metadata from tarball", () => readArchiveMetadata(content));
  if (!verify) {
    const archive = await load(verify);
    return { ...archive, metadata: await readMetadata(archive) };
  }

  const { archive, signedName } = await withErrorPrefix("failed to get verification data", async () => {
    const loaded = await load(verify);
    return { archive: loaded, signedName: fileName ?? getPluginArchiveName(await readMetadata(loaded)) };
  });
  const { content, provenance } = archive;
  if (provenance === undefined || provenance.length === 0) throw new Error("plugin verification failed: no provenance file (.prov) found");
  const verification = await withErrorPrefix("plugin verification failed", () => verifyPluginArchive(content, provenance, signedName, keyringPath));
  return { ...archive, verification, metadata: await readMetadata(archive) };
}

async function readArchiveMetadata(content: Buffer): Promise<HelmPluginMetadata> {
  for await (const entry of readTarGzip(content)) {
    if (goBaseName(entry.name) === "plugin.yaml") return parsePluginMetadata(bytesToGoString(await entry.read()));
  }
  throw new Error("plugin.yaml not found in tarball");
}

/** Unpacks an archive and keeps it next to the plugin, so that "helm plugin list" can check it later. */
async function installArchive({ content, provenance, metadata }: CheckedArchive, destination: string, extractProblem: string): Promise<void> {
  await withStagingDirectory(destination, async (directory) => {
    await withErrorPrefix(extractProblem, () => extractArchive(content, directory));
    await rename(await findExtractedPlugin(content, directory), destination);
  });
  const archivePath = path.join(path.dirname(destination), getPluginArchiveName(metadata));
  await withErrorPrefix("failed to save tarball", () => writeFile(archivePath, content, { mode: 0o644 }));
  if (provenance === undefined) await rm(`${archivePath}.prov`, { force: true });
  else await withErrorPrefix("failed to save provenance file", () => writeFile(`${archivePath}.prov`, provenance, { mode: 0o644 }));
}

async function extractArchive(content: Buffer, directory: string): Promise<void> {
  let entries = 0;
  let bytes = 0;
  await mkdir(directory, { recursive: true });
  for await (const entry of readTarGzip(content)) {
    entries += 1;
    bytes += entry.size;
    if (entries > maxArchiveEntries) throw new Error(`the archive contains more than ${maxArchiveEntries} files`);
    if (bytes > maxArchiveBytes) throw new Error(`the files in the archive are larger than ${maxArchiveBytes} bytes`);

    const filePath = path.join(directory, checkEntryName(entry.name));
    if (entry.type === "5") await mkdir(filePath, { recursive: true });
    else if (entry.type === "0") {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, await entry.read(), { mode: entry.mode & 0o777 });
    } else if (entry.type !== "g") throw new Error(`unknown type: ${entry.type.charCodeAt(0).toString(2)} in ${entry.name}`);
  }
}

function checkEntryName(name: string): string {
  if (name.includes(":")) throw new Error("path contains ':', which is illegal");
  const entryPath = name.replaceAll("\\", "/");
  if (entryPath.split("/").includes("..")) throw new Error("path contains '..', which is illegal");
  if (entryPath.startsWith("/")) throw new Error("path is absolute, which is illegal");
  return entryPath;
}

/** The plugin is the root of the archive or a directory in the root. */
async function findExtractedPlugin(content: Buffer, directory: string): Promise<string> {
  if (await hasPluginFile(directory)) return directory;
  for await (const { name } of readTarGzip(content)) {
    const [parent = "", fileName, ...rest] = checkEntryName(name).split("/").filter((part) => part !== "" && part !== ".");
    if (fileName === "plugin.yaml" && rest.length === 0) return path.join(directory, parent);
  }
  throw new Error("plugin metadata (plugin.yaml) missing");
}

/** Gets the newest version of plugins from Git repositories. The result is what the command prints. */
export async function updatePlugins(names: readonly string[], options: PluginChangeOptions = {}): Promise<string> {
  if (names.length === 0) throw new Error("please provide plugin name to update");
  return changePlugins(names, "update", options, async (plugin) => {
    const location = await realpath(plugin.path);
    if (await findRepositoryOrigin(location) === undefined) {
      const problem = "cannot get information about plugin source";
      logPluginProblem(options, problem, [["location", location], ["error", unknownRepository]]);
      throw new Error(problem);
    }
    updateRepository(location);
    await checkPluginFile(location);
    runPluginHook(await loadPluginMetadata(plugin.path), "update");
  });
}

/** Removes plugins with their archives. The result is what the command prints. */
export async function uninstallPlugins(names: readonly string[], options: PluginChangeOptions = {}): Promise<string> {
  if (names.length === 0) throw new Error("please provide plugin name to uninstall");
  return changePlugins(names, "uninstall", options, async (plugin) => {
    // This only removes the link of a plugin that was installed from a directory.
    await rm(plugin.path, { recursive: true, force: true });
    const archivePath = path.join(path.dirname(plugin.path), getPluginArchiveName(plugin));
    await rm(archivePath, { force: true });
    await rm(`${archivePath}.prov`, { force: true });
    runPluginHook(plugin, "delete");
  });
}

const changeReports = { update: "Updated", uninstall: "Uninstalled" } as const;

/** Changes the plugins one by one and goes on after an error. */
async function changePlugins(
  names: readonly string[],
  operation: keyof typeof changeReports,
  options: PluginChangeOptions,
  change: (plugin: HelmInstalledPlugin) => Promise<void>,
): Promise<string> {
  const output = createOutput(options);
  const plugins = await listInstalledPlugins(options);
  const problems: string[] = [];
  for (const name of names) {
    const plugin = plugins.find((candidate) => candidate.name === name);
    if (plugin === undefined) {
      problems.push(`plugin: ${name} not found`);
      continue;
    }
    try {
      await change(plugin);
      output.print(`${changeReports[operation]} plugin: ${name}\n`);
    } catch (error) {
      problems.push(`failed to ${operation} plugin ${name}, got error (${errorMessage(error)})`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return output.text();
}
