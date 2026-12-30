import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getFileStatus, readFile, withErrorPrefix } from "../compat/go-errors.js";
import { readKeyring } from "../verification/keyring.js";
import { defaultKeyringPath } from "../verification/keyring-path.js";
import { createHelmTarball, type HelmTarFile } from "../charts/package.js";
import { loadPluginMetadata, listInstalledPlugins, type HelmInstalledPlugin, type PluginDirectoryOptions } from "./plugin-loader.js";
import type { HelmPluginMetadata } from "./plugin-metadata.js";
import { formatVerification, type ChartVerificationResult, type SignProvenanceOptions } from "../verification/provenance.js";
import { isRecord } from "../record.js";
import { findSigningKey, hashArchive, readChecksums, readSignedMessage, signArchive, unlockSigningKey, verifySignedArchive } from "../verification/signed-archives.js";
import { compareUtf8 } from "../string-order.js";
import { formatTable } from "../cli/table.js";
import { stringifyYaml } from "../yaml.js";

/* Packs, signs, verifies and lists plugins. */

export interface PluginPackageOptions extends SignProvenanceOptions {
  readonly destination?: string;
  readonly sign?: boolean;
  /** Receives each part of the output as soon as it is known. */
  readonly onMessage?: (message: string) => void;
}

export interface PluginVerifyOptions {
  readonly keyringPath?: string;
}

/** Packs a plugin directory into an archive. The result is what the command prints. */
export async function packagePlugin(pluginDirectory: string, options: PluginPackageOptions = {}): Promise<string> {
  const { destination = ".", sign = true, onMessage } = options;
  const output: string[] = [];
  const print = (message: string): void => {
    output.push(message);
    onMessage?.(message);
  };

  if (!(await getFileStatus(pluginDirectory)).isDirectory()) throw new Error("plugin package only supports directories, not tarballs");
  const plugin = await withErrorPrefix("invalid plugin directory", () => loadPluginMetadata(pluginDirectory));
  await mkdir(destination, { recursive: true });
  const signingKey = sign
    ? await unlockSigningKey(await withErrorPrefix("error reading from keyring", () => findSigningKey(options)), options)
    : undefined;
  if (!sign) print("WARNING: Skipping plugin signing. This is not recommended for plugins intended for distribution.\n");

  const fileName = getPluginArchiveName(plugin);
  const archivePath = path.join(destination, fileName);
  const archive = createHelmTarball(await withErrorPrefix("failed to create plugin tarball", () => listPluginFiles(pluginDirectory, plugin.name)));
  await withErrorPrefix("failed to create tarball", () => writeFile(archivePath, archive));

  const provenancePath = `${archivePath}.prov`;
  // A signature from an earlier run would not fit the new archive.
  if (signingKey === undefined) await rm(provenancePath, { force: true });
  else {
    try {
      await writeFile(provenancePath, await signArchive(archive, fileName, stringifyYaml(describePluginForSigning(plugin)), signingKey), { mode: 0o644 });
    } catch (error) {
      await rm(archivePath, { force: true });
      throw error;
    }
    print(`Successfully signed. Signature written to: ${provenancePath}\n`);
  }
  print(`Successfully packaged plugin and saved it to: ${archivePath}\n`);
  return output.join("");
}

export function getPluginArchiveName({ name, version }: Pick<HelmPluginMetadata, "name" | "version">): string {
  // The version of an old plugin can be any text, and must not lead to another directory.
  return `${name}-${version.replaceAll(/[\\/]/gu, "_")}.tgz`;
}

/** Lists a directory and everything in it as entries of an archive. */
async function listPluginFiles(directory: string, archivePath: string): Promise<HelmTarFile[]> {
  const status = await lstat(directory);
  const files: HelmTarFile[] = [{ name: `${archivePath}/`, data: Buffer.alloc(0), modTime: status.mtime, mode: status.mode & 0o777 }];
  for (const name of (await readdir(directory)).sort(compareUtf8)) {
    const filePath = path.join(directory, name);
    const entryPath = `${archivePath}/${name}`;
    const entry = await lstat(filePath);
    if (entry.isDirectory()) files.push(...await listPluginFiles(filePath, entryPath));
    else if (entry.isFile()) files.push({ name: entryPath, data: await readFile(filePath), modTime: entry.mtime, mode: entry.mode & 0o777 });
    // Helm packs these, but then cannot install the archive.
    else throw new Error(`${filePath} is a symbolic link or a special file, which plugins cannot have`);
  }
  return files;
}

/** The metadata in a provenance file has the names that the fields have in Helm's source code. */
function describePluginForSigning({ apiVersion, name, type, runtime, version, sourceURL = "", config, runtimeConfig }: HelmPluginMetadata): Record<string, unknown> {
  return {
    APIVersion: apiVersion,
    Config: describeConfig(type, config),
    Name: name,
    Runtime: runtime,
    RuntimeConfig: runtime === "subprocess" ? describeSubprocessConfig(runtimeConfig) : describeExtismConfig(runtimeConfig),
    SourceURL: sourceURL,
    Type: type,
    Version: version,
  };
}

type Fields = Readonly<Record<string, unknown>>;

function describeConfig(type: string, { usage = "", shortHelp = "", longHelp = "", ignoreFlags = false, protocols = null }: Fields): Fields {
  if (type === "cli/v1") return { IgnoreFlags: ignoreFlags, LongHelp: longHelp, ShortHelp: shortHelp, Usage: usage };
  return type === "getter/v1" ? { Protocols: protocols } : {};
}

function describeSubprocessConfig({ platformCommand = null, platformHooks = null, protocolCommands = null }: Fields): Fields {
  return {
    PlatformCommand: describeCommands(platformCommand),
    PlatformHooks: isRecord(platformHooks)
      ? Object.fromEntries(Object.entries(platformHooks).sort(([left], [right]) => compareUtf8(left, right)).map(([event, commands]) => [event, describeCommands(commands)]))
      : null,
    ProtocolCommands: Array.isArray(protocolCommands)
      ? protocolCommands.filter(isRecord).map(({ protocols = null, platformCommand: commands }) => ({ PlatformCommand: describeCommands(commands), Protocols: protocols }))
      : null,
  };
}

function describeCommands(commands: unknown): Fields[] | null {
  if (!Array.isArray(commands)) return null;
  return commands.filter(isRecord).map(({ os = "", arch = "", command = "", args = null }) => ({ Architecture: arch, Args: args, Command: command, OperatingSystem: os }));
}

function describeExtismConfig({ memory, config = null, allowedHosts = null, fileSystem, timeout = 0, hostFunctions = null, entryFuncName = "" }: Fields): Fields {
  const { maxPages = 0, maxHttpResponseBytes = 0, maxVarBytes = 0 } = isRecord(memory) ? memory : {};
  const { createTempDir = false } = isRecord(fileSystem) ? fileSystem : {};
  return {
    AllowedHosts: allowedHosts,
    Config: config,
    EntryFuncName: entryFuncName,
    FileSystem: { CreateTempDir: createTempDir },
    HostFunctions: hostFunctions,
    Memory: { MaxHTTPResponseBytes: maxHttpResponseBytes, MaxPages: maxPages, MaxVarBytes: maxVarBytes },
    Timeout: timeout,
  };
}

/** Checks the signature of a plugin archive. The result is what the command prints. */
export async function verifyPlugin(pluginPath: string, { keyringPath = defaultKeyringPath() }: PluginVerifyOptions = {}): Promise<string> {
  if ((await getFileStatus(pluginPath)).isDirectory()) throw new Error("directory verification not supported - only plugin tarballs can be verified");
  if (![".gz", ".tgz"].includes(path.extname(pluginPath))) throw new Error("plugin file must be a gzipped tarball (.tar.gz or .tgz)");
  const provenancePath = `${pluginPath}.prov`;
  await withErrorPrefix(`could not find provenance file ${provenancePath}`, () => getFileStatus(provenancePath));
  const archive = await withErrorPrefix("failed to read plugin file", () => readFile(pluginPath));
  const provenance = await withErrorPrefix("failed to read provenance file", () => readFile(provenancePath));
  return formatVerification(await verifyPluginArchive(archive, provenance, path.basename(pluginPath), keyringPath), "Plugin");
}

export async function verifyPluginArchive(
  archive: Buffer,
  provenance: Buffer,
  fileName: string,
  keyringPath = defaultKeyringPath(),
): Promise<ChartVerificationResult> {
  return verifySignedArchive(archive, provenance, fileName, await readKeyring(keyringPath));
}

/** Lists the installed plugins as a table. */
export async function formatPluginList(options: PluginDirectoryOptions & { readonly type?: string } = {}): Promise<string> {
  const { type = "" } = options;
  const plugins = (await listInstalledPlugins(options)).filter((plugin) => type === "" || plugin.type === type);
  const rows = await Promise.all(plugins.map(async (plugin) =>
    [plugin.name, plugin.version, plugin.type, plugin.apiVersion, await getSigningStatus(plugin), plugin.sourceURL || "unknown"]));
  return formatTable([["NAME", "VERSION", "TYPE", "APIVERSION", "PROVENANCE", "SOURCE"], ...rows]);
}

/** Compares a plugin with the archive and the signature that were saved next to it. Nobody checks who signed it. */
async function getSigningStatus(plugin: HelmInstalledPlugin): Promise<string> {
  const archivePath = path.join(path.dirname(plugin.path), getPluginArchiveName(plugin));
  if ((await lstat(plugin.path)).isSymbolicLink()) return "local dev";
  let archive: Buffer;
  let provenance: Buffer;
  try {
    archive = await readFile(archivePath);
    provenance = await readFile(`${archivePath}.prov`);
  } catch {
    return "unsigned";
  }
  const message = await readSignedMessage(provenance);
  if (message === undefined) return "invalid provenance";
  try {
    const archiveHash = hashArchive(archive);
    const isListed = Object.entries(readChecksums(message.getText())).some(([name, hash]) => name.includes(path.basename(archivePath)) && hash === archiveHash);
    return isListed ? "signed" : "mismatched provenance";
  } catch {
    return "mismatched provenance";
  }
}
