import { isRecord } from "./record.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as openpgp from "openpgp";
import { maxSatisfying as maxSemVerSatisfying, parse as parseSemVer } from "semver";
import { extractChartArchive } from "./archive.js";
import { getHelmEnvironment } from "./environment.js";
import { defaultKeyringPath, signProvenanceBytes, verifyChartBytes } from "./provenance.js";
import { createHelmTarball, type HelmTarFile } from "./package.js";
import { downloadOciPlugin } from "./oci-registry.js";
import { DEFAULT_RESPONSE_MEMORY_THRESHOLD_BYTES, readBoundedResponseBody } from "./response-body.js";
import { parseYamlDocument } from "./yaml.js";

export const MAX_PLUGIN_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export interface HelmPluginMetadata {
  readonly apiVersion: string;
  readonly name: string;
  readonly version: string;
  readonly type: string;
  readonly runtime: string;
  readonly sourceURL?: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly runtimeConfig: Readonly<Record<string, unknown>>;
  readonly legacy: boolean;
}

export interface HelmInstalledPlugin extends HelmPluginMetadata {
  readonly path: string;
}

export interface PluginDirectoryOptions {
  readonly pluginsDirectory?: string;
}

export interface PluginInstallOptions extends PluginDirectoryOptions {
  readonly verify?: boolean;
  readonly keyringPath?: string;
  readonly version?: string;
  readonly registryConfig?: string;
  readonly username?: string;
  readonly password?: string;
  readonly plainHttp?: boolean;
  readonly insecureSkipTlsVerify?: boolean;
  readonly caFile?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
}

export interface PluginPackageOptions {
  readonly destination?: string;
  readonly sign?: boolean;
  readonly keyringPath?: string;
  readonly key?: string;
  readonly passphrase?: string;
  readonly passphraseFetcher?: (keyName: string) => Promise<string>;
}

export interface PluginVerifyOptions {
  readonly keyringPath?: string;
}

export async function loadPluginMetadata(pluginDirectory: string): Promise<HelmInstalledPlugin> {
  const filePath = path.join(pluginDirectory, "plugin.yaml");
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`plugin metadata (plugin.yaml) missing at ${filePath}`);
    throw error;
  }
  const metadata = parsePluginMetadata(content, filePath);
  return { ...metadata, path: path.resolve(pluginDirectory) };
}

export function parsePluginMetadata(content: string, source = "plugin.yaml"): HelmPluginMetadata {
  const parsed = parseYamlDocument(content, source);
  if (!isRecord(parsed)) throw new Error(`failed to load plugin ${JSON.stringify(source)}: plugin metadata must be a mapping`);
  const apiVersion = typeof parsed.apiVersion === "string" ? parsed.apiVersion : "legacy";
  const name = typeof parsed.name === "string" ? parsed.name : "";
  if (!/^[A-Za-z0-9_-]+$/u.test(name)) throw new Error(`invalid plugin name ${JSON.stringify(name)}: use letters, numbers, underscores, or hyphens`);

  const legacy = apiVersion === "legacy";
  if (!legacy && apiVersion !== "v1") throw new Error(`invalid plugin apiVersion: ${JSON.stringify(apiVersion)}`);
  const version = typeof parsed.version === "string" ? parsed.version : "";
  if (!legacy && version === "") throw new Error("plugin `version` is required");
  if (version !== "" && (parseSemVer(version, { loose: false })?.version !== version)) {
    throw new Error(`invalid plugin version ${JSON.stringify(version)}: must be valid semver`);
  }

  const runtime = legacy ? "subprocess" : typeof parsed.runtime === "string" ? parsed.runtime : "";
  if (runtime === "") throw new Error("plugin runtime is required");
  const legacyType = isArrayOfRecords(parsed.downloaders) && parsed.downloaders.length > 0 ? "getter/v1" : "cli/v1";
  const type = legacy ? legacyType : typeof parsed.type === "string" ? parsed.type : "";
  if (type === "") throw new Error("plugin type is required");
  if (!legacy && !["cli/v1", "getter/v1", "postrenderer/v1"].includes(type)) throw new Error(`unsupported plugin type ${JSON.stringify(type)}`);
  if (!legacy && !["subprocess", "extism/v1"].includes(runtime)) throw new Error(`unsupported plugin runtime type: ${JSON.stringify(runtime)}`);
  if (legacy && Array.isArray(parsed.platformCommand) && parsed.platformCommand.length > 0 && typeof parsed.command === "string" && parsed.command !== "") {
    throw new Error("both platformCommand and command are set");
  }
  if (legacy && hasEntries(parsed.platformHooks) && hasEntries(parsed.hooks)) throw new Error("both platformHooks and hooks are set");

  const config = legacy
    ? legacyType === "getter/v1"
      ? { protocols: legacyGetterProtocols(parsed.downloaders) }
      : {
          shortHelp: typeof parsed.usage === "string" ? parsed.usage : "",
          longHelp: typeof parsed.description === "string" ? parsed.description : "",
          ignoreFlags: parsed.ignoreFlags === true,
        }
    : asRecord(parsed.config);
  const runtimeConfig = legacy
    ? legacyRuntimeConfig(parsed)
    : asRecord(parsed.runtimeConfig);
  if (type === "getter/v1") validateGetterConfig(config);
  if (runtime === "extism/v1") validateExtismRuntimeConfig(runtimeConfig);
  return {
    apiVersion,
    name,
    version,
    type,
    runtime,
    ...(typeof parsed.sourceURL === "string" ? { sourceURL: parsed.sourceURL } : {}),
    config,
    runtimeConfig,
    legacy,
  };
}

export async function packagePlugin(pluginDirectory: string, options: PluginPackageOptions = {}): Promise<string> {
  const sourcePath = path.resolve(pluginDirectory);
  const sourceStats = await stat(sourcePath);
  if (!sourceStats.isDirectory()) throw new Error("plugin package only supports directories, not tarballs");
  const pluginYaml = await readFile(path.join(sourcePath, "plugin.yaml"), "utf8");
  const metadata = parsePluginMetadata(pluginYaml, path.join(sourcePath, "plugin.yaml"));
  const files: HelmTarFile[] = [];
  await appendPluginFiles(sourcePath, metadata.name, "", files);
  const archive = createHelmTarball(files);
  const fileName = `${metadata.name}-${metadata.version}.tgz`;
  const destination = path.resolve(options.destination ?? ".");
  await mkdir(destination, { recursive: true });
  const archivePath = path.join(destination, fileName);
  const provenancePath = `${archivePath}.prov`;
  const sign = options.sign ?? true;
  const provenance = sign
    ? await signProvenanceBytes(archive, fileName, pluginYaml, {
        ...(options.keyringPath === undefined ? {} : { keyringPath: options.keyringPath }),
        ...(options.key === undefined ? {} : { key: options.key }),
        ...(options.passphrase === undefined ? {} : { passphrase: options.passphrase }),
        ...(options.passphraseFetcher === undefined ? {} : { passphraseFetcher: options.passphraseFetcher }),
      })
    : undefined;

  await writeFile(archivePath, archive, { mode: 0o644 });
  if (provenance !== undefined) {
    try {
      await writeFile(provenancePath, provenance, { mode: 0o644 });
    } catch (error) {
      await rm(archivePath, { force: true });
      throw error;
    }
  } else {
    await rm(provenancePath, { force: true });
  }

  const output = [];
  if (!sign) output.push("WARNING: Skipping plugin signing. This is not recommended for plugins intended for distribution.");
  if (provenance !== undefined) output.push(`Successfully signed. Signature written to: ${provenancePath}`);
  output.push(`Successfully packaged plugin and saved it to: ${archivePath}`);
  return `${output.join("\n")}\n`;
}

export async function verifyPlugin(pluginPath: string, options: PluginVerifyOptions = {}): Promise<string> {
  let pluginStats;
  try {
    pluginStats = await stat(pluginPath);
  } catch (error) {
    throw new Error(`cannot get information about plugin source ${JSON.stringify(pluginPath)}: ${errorMessage(error)}`);
  }
  if (pluginStats.isDirectory()) throw new Error("directory verification not supported - only plugin tarballs can be verified");
  if (!pluginPath.endsWith(".tgz") && !pluginPath.endsWith(".tar.gz")) {
    throw new Error("plugin file must be a gzipped tarball (.tar.gz or .tgz)");
  }
  const provenancePath = `${pluginPath}.prov`;
  let archive: Buffer;
  let provenance: Buffer;
  try {
    [archive, provenance] = await Promise.all([readFile(pluginPath), readFile(provenancePath)]);
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`could not find provenance file ${provenancePath}: ${errorMessage(error)}`);
    throw error;
  }
  const result = await verifyChartBytes(archive, provenance, path.basename(pluginPath), options.keyringPath ?? defaultKeyringPath());
  const output = [
    ...result.signedBy.map((name) => `Signed by: ${name}`),
    `Using Key With Fingerprint: ${result.fingerprint}`,
    `Plugin Hash Verified: ${result.fileHash}`,
  ];
  return `${output.join("\n")}\n`;
}

export async function updatePlugins(names: readonly string[], options: PluginDirectoryOptions = {}): Promise<string> {
  if (names.length === 0) throw new Error("please provide plugin name to update");
  const installed = await listInstalledPlugins(options);
  const output: string[] = [];
  const errors: string[] = [];
  for (const name of names) {
    const plugin = installed.find((candidate) => candidate.name === name);
    if (!plugin) {
      errors.push(`plugin: ${name} not found`);
      continue;
    }
    try {
      if (!await updateGitPlugin(await realpath(plugin.path))) throw new Error("cannot get information about plugin source");
      invokePluginHook(await loadPluginMetadata(plugin.path), "update");
      output.push(`Updated plugin: ${name}`);
    } catch (error) {
      errors.push(`failed to update plugin ${name}, got error (${errorMessage(error)})`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return `${output.join("\n")}\n`;
}

async function appendPluginFiles(
  sourceDirectory: string,
  archiveRoot: string,
  relativeDirectory: string,
  output: HelmTarFile[],
): Promise<void> {
  const entries = await readdir(path.join(sourceDirectory, relativeDirectory), { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const relativePath = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
    const filePath = path.join(sourceDirectory, ...relativePath.split("/"));
    const fileStats = await lstat(filePath);
    if (fileStats.isDirectory()) {
      await appendPluginFiles(sourceDirectory, archiveRoot, relativePath, output);
      continue;
    }
    if (!fileStats.isFile()) throw new Error(`plugin package does not support symbolic links or special files at ${JSON.stringify(relativePath)}`);
    output.push({
      name: `${archiveRoot}/${relativePath}`,
      data: await readFile(filePath),
      modTime: fileStats.mtime,
      mode: fileStats.mode & 0o777,
    });
  }
}

export async function listInstalledPlugins(options: PluginDirectoryOptions = {}): Promise<HelmInstalledPlugin[]> {
  const plugins: HelmInstalledPlugin[] = [];
  for (const directory of pluginDirectories(options)) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try {
        plugins.push(await loadPluginMetadata(path.join(directory, entry.name)));
      } catch {
        // An invalid plugin directory does not prevent other plugins from loading.
      }
    }
  }
  return plugins;
}

export async function formatPluginList(options: PluginDirectoryOptions & { readonly type?: string } = {}): Promise<string> {
  const plugins = (await listInstalledPlugins(options))
    .filter((plugin) => options.type === undefined || options.type === "" || plugin.type === options.type)
    .sort((left, right) => left.name.localeCompare(right.name));
  if (plugins.length === 0) return "NAME\tVERSION\tTYPE\tAPIVERSION\tPROVENANCE\tSOURCE\n";
  const rows = [
    ["NAME", "VERSION", "TYPE", "APIVERSION", "PROVENANCE", "SOURCE"],
    ...await Promise.all(plugins.map(async (plugin) => [
      plugin.name,
      plugin.version,
      plugin.type,
      plugin.apiVersion,
      await pluginProvenanceStatus(plugin),
      plugin.sourceURL || "unknown",
    ])),
  ];
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length))) ?? [];
  return `${rows.map((row) => row.map((value, index) => value.padEnd(widths[index] ?? 0)).join("  ").trimEnd()).join("\n")}\n`;
}

async function pluginProvenanceStatus(plugin: HelmInstalledPlugin): Promise<string> {
  let pluginStats;
  try {
    pluginStats = await lstat(plugin.path);
  } catch {
    return "unknown";
  }
  if (pluginStats.isSymbolicLink()) return "local dev";
  if (plugin.version === "") return "unsigned";
  const archivePath = path.join(path.dirname(plugin.path), `${plugin.name}-${plugin.version}.tgz`);
  let archive: Buffer;
  let provenance: Buffer;
  try {
    [archive, provenance] = await Promise.all([readFile(archivePath), readFile(`${archivePath}.prov`)]);
  } catch (error) {
    return isMissingFile(error) ? "unsigned" : "unknown";
  }
  let message: openpgp.CleartextMessage;
  try {
    message = await openpgp.readCleartextMessage({ cleartextMessage: provenance.toString("utf8") });
  } catch {
    return "invalid provenance";
  }
  const signedText = message.getText();
  const separator = "\n...\n";
  const separatorIndex = signedText.indexOf(separator);
  if (separatorIndex < 0) return "invalid provenance";
  try {
    const checksums = parseYamlDocument(signedText.slice(separatorIndex + separator.length), "plugin provenance checksums");
    const files = isRecord(checksums) && isRecord(checksums.files) ? checksums.files : undefined;
    if (!files || Object.keys(files).length === 0) return "mismatched provenance";
    const expectedHash = files[`${plugin.name}-${plugin.version}.tgz`];
    if (typeof expectedHash !== "string") return "mismatched provenance";
    const actualHash = `sha256:${createHash("sha256").update(archive).digest("hex")}`;
    return expectedHash === actualHash ? "signed" : "mismatched provenance";
  } catch {
    return "invalid provenance";
  }
}

export async function installPlugin(source: string, options: PluginInstallOptions = {}): Promise<string> {
  const pluginRoots = pluginDirectories(options);
  const pluginRoot = pluginRoots[0] ?? path.join(os.homedir(), ".local", "share", "helm", "plugins");
  if (/^https?:\/\//iu.test(source)) {
    if (!/\.(?:tgz|tar\.gz)$/iu.test(new URL(source).pathname)) return installVcsPlugin(source, options, pluginRoot);
    return installRemotePlugin(source, options, pluginRoot);
  }
  if (source.startsWith("oci://")) {
    const messages: string[] = [];
    const artifact = await downloadOciPlugin(source, {
      ...(options.version === undefined ? {} : { version: options.version }),
      ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
      ...(options.username === undefined ? {} : { username: options.username }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
      ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
      ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
      ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
      ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
      onMessage: (message) => messages.push(message),
    });
    const output = await installPluginArchive(artifact.archive, artifact.archiveName, {
      ...options,
      pluginsDirectory: pluginRoot,
      ...(artifact.provenance === undefined ? {} : { provenance: artifact.provenance }),
    });
    return `${messages.join("")}${output}`;
  }
  const sourcePath = path.resolve(source);
  let sourceStats;
  try {
    sourceStats = await stat(sourcePath);
  } catch (error) {
    if (isMissingFile(error)) return installVcsPlugin(source, options, pluginRoot);
    throw new Error(`cannot get information about plugin source ${JSON.stringify(source)}: ${errorMessage(error)}`);
  }

  if (sourceStats.isDirectory()) {
    const realSource = await realpath(sourcePath);
    const metadata = await loadPluginMetadata(realSource);
    const destination = path.join(pluginRoot, metadata.name);
    await ensurePluginDestinationAvailable(destination);
    await mkdir(pluginRoot, { recursive: true });
    await symlink(realSource, destination, process.platform === "win32" ? "junction" : "dir");
    try {
      invokePluginHook({ ...metadata, path: destination }, "install");
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
    return `Installing plugin from local directory (development mode)\nInstalled plugin: ${metadata.name}\n`;
  }
  if (!sourceStats.isFile()) throw new Error("plugin source must be a directory or a gzipped tarball");

  const extension = sourcePath.endsWith(".tar.gz") ? ".tar.gz" : sourcePath.endsWith(".tgz") ? ".tgz" : "";
  if (extension === "") throw new Error("plugin source must be a directory or a gzipped tarball (.tar.gz or .tgz)");
  const archive = await readFile(sourcePath);
  const provenancePath = `${sourcePath}.prov`;
  let provenance: Buffer | undefined;
  try {
    provenance = await readFile(provenancePath);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  return installPluginArchive(archive, path.basename(sourcePath), {
    ...options,
    pluginsDirectory: pluginRoot,
    ...(provenance === undefined ? {} : { provenance }),
  });
}

export async function uninstallPlugins(names: readonly string[], options: PluginDirectoryOptions = {}): Promise<string> {
  if (names.length === 0) throw new Error("please provide plugin name to uninstall");
  const installed = await listInstalledPlugins(options);
  const output: string[] = [];
  const errors: string[] = [];
  for (const name of names) {
    const plugin = installed.find((candidate) => candidate.name === name);
    if (!plugin) {
      errors.push(`plugin: ${name} not found`);
      continue;
    }
    try {
      invokePluginHook(plugin, "delete");
      await rm(plugin.path, { recursive: true, force: true });
      if (plugin.version) {
        for (const directory of pluginDirectories(options)) {
          const archivePath = path.join(directory, `${plugin.name}-${plugin.version}.tgz`);
          await rm(archivePath, { force: true });
          await rm(`${archivePath}.prov`, { force: true });
        }
      }
      output.push(`Uninstalled plugin: ${name}`);
    } catch (error) {
      errors.push(`failed to uninstall plugin ${name}, got error (${errorMessage(error)})`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return `${output.join("\n")}\n`;
}

export async function runInstalledPluginCommand(
  name: string,
  args: readonly string[],
  options: PluginDirectoryOptions = {},
): Promise<number | undefined> {
  if (process.env.HELM_NO_PLUGINS === "1") return undefined;
  const plugin = (await listInstalledPlugins(options)).find((candidate) => candidate.name === name && candidate.type === "cli/v1");
  if (!plugin) return undefined;
  if (plugin.runtime === "extism/v1") return runExtismPluginCommand(plugin, args);
  if (plugin.runtime !== "subprocess") throw new Error(`unsupported plugin runtime type: ${JSON.stringify(plugin.runtime)}`);
  const env = pluginEnvironment(plugin);
  const commands = platformCommands(plugin.runtimeConfig.platformCommand);
  const selected = selectPlatformCommand(commands);
  if (!selected) throw new Error(`plugin ${JSON.stringify(plugin.name)} has no command for the current platform`);
  const prepared = preparePlatformCommand(selected, env);
  const main = prepared.command;
  if (!main) throw new Error(`plugin ${JSON.stringify(plugin.name)} has an empty command`);
  const extraArgs = plugin.config.ignoreFlags === true ? [] : [...args];
  const result = spawnSync(main, [...prepared.args, ...extraArgs], {
    cwd: plugin.path,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

export async function invokePluginMessage(
  plugin: HelmInstalledPlugin,
  message: Readonly<Record<string, unknown>>,
): Promise<Buffer> {
  if (plugin.runtime === "extism/v1") return invokeExtismPluginMessage(plugin, message);
  if (plugin.runtime !== "subprocess") throw new Error("unsupported plugin runtime type: " + JSON.stringify(plugin.runtime));

  const env = pluginEnvironment(plugin);
  const extraArgs = Array.isArray(message.extraArgs)
    ? message.extraArgs.filter((argument): argument is string => typeof argument === "string")
    : [];
  let selected: {
    readonly os: string;
    readonly arch: string;
    readonly command: string;
    readonly args: readonly string[];
  } | undefined;
  let input: Buffer | undefined;
  let commandSpecificArgs: string[] = [];
  if (plugin.type === "getter/v1") {
    const protocol = typeof message.protocol === "string" ? message.protocol : "";
    const protocolCommand = (Array.isArray(plugin.runtimeConfig.protocolCommands)
      ? plugin.runtimeConfig.protocolCommands
      : []).find((entry) => isRecord(entry) &&
        Array.isArray(entry.protocols) &&
        entry.protocols.some((item) => item === protocol));
    if (!protocolCommand || !isRecord(protocolCommand)) {
      throw new Error("no downloader found for protocol " + JSON.stringify(protocol));
    }
    selected = selectPlatformCommand(platformCommands(protocolCommand.platformCommand));
    if (!selected) throw new Error("plugin " + JSON.stringify(plugin.name) + " has no command for protocol " + JSON.stringify(protocol));
    const options = asRecord(message.options);
    env.HELM_PLUGIN_USERNAME = typeof options.Username === "string" ? options.Username : "";
    env.HELM_PLUGIN_PASSWORD = typeof options.Password === "string" ? options.Password : "";
    env.HELM_PLUGIN_PASS_CREDENTIALS_ALL = options.PassCredentialsAll === true ? "true" : "false";
    commandSpecificArgs = [
      typeof options.CertFile === "string" ? options.CertFile : "",
      typeof options.KeyFile === "string" ? options.KeyFile : "",
      typeof options.CAFile === "string" ? options.CAFile : "",
      typeof message.href === "string" ? message.href : "",
    ];
  } else if (plugin.type === "postrenderer/v1") {
    selected = selectPlatformCommand(platformCommands(plugin.runtimeConfig.platformCommand));
    if (!selected) throw new Error("plugin " + JSON.stringify(plugin.name) + " has no command for the current platform");
    input = Buffer.from(typeof message.manifests === "string" ? message.manifests : "");
  } else {
    throw new Error("plugin type " + JSON.stringify(plugin.type) + " does not support message invocation");
  }

  if (!selected) throw new Error("plugin " + JSON.stringify(plugin.name) + " has no command for the current platform");
  const prepared = preparePlatformCommand(selected, env);
  const main = prepared.command;
  if (!main) throw new Error("plugin " + JSON.stringify(plugin.name) + " has an empty command");
  const commandArgs = [
    ...prepared.args,
    ...commandSpecificArgs,
    ...extraArgs,
  ];
  const result = spawnSync(main, commandArgs, {
    cwd: plugin.path,
    env,
    ...(input === undefined ? {} : { input }),
    stdio: ["pipe", "pipe", "inherit"],
    maxBuffer: 100 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("plugin " + JSON.stringify(plugin.name) + " exited with error");
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
}

export interface HelmPostRenderer {
  run(renderedManifests: Buffer | string): Promise<Buffer>;
}

export interface PostRendererPluginOptions extends PluginDirectoryOptions {
  readonly args?: readonly string[];
}

export async function createPostRendererPlugin(
  pluginName: string,
  options: PostRendererPluginOptions = {},
): Promise<HelmPostRenderer> {
  const plugin = (await listInstalledPlugins(options)).find(
    (candidate) => candidate.name === pluginName && candidate.type === "postrenderer/v1",
  );
  if (!plugin) {
    throw new Error(`invalid argument ${JSON.stringify(pluginName)} for "--post-renderer" flag: plugin: {Name:${pluginName} Type:postrenderer/v1} not found`);
  }
  const args = [...(options.args ?? [])];
  return {
    async run(renderedManifests) {
      const output = await invokePluginMessage(plugin, {
        manifests: Buffer.isBuffer(renderedManifests) ? renderedManifests.toString("utf8") : renderedManifests,
        extraArgs: args,
      });
      const result = plugin.runtime === "extism/v1" ? decodePostRendererOutput(output) : output;
      if (result.toString("utf8").trim() === "") {
        throw new Error("post-renderer " + JSON.stringify(plugin.name) + " produced empty output");
      }
      return result;
    },
  };
}

async function runExtismPluginCommand(plugin: HelmInstalledPlugin, args: readonly string[]): Promise<number> {
  const extraArgs = plugin.config.ignoreFlags === true ? [] : [...args];
  await invokeExtismPluginMessage(plugin, { extraArgs });
  return 0;
}

async function invokeExtismPluginMessage(
  plugin: HelmInstalledPlugin,
  message: Readonly<Record<string, unknown>>,
): Promise<Buffer> {
  const wasmPath = path.join(plugin.path, "plugin.wasm");
  let wasmStats;
  try {
    wasmStats = await stat(wasmPath);
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`wasm binary missing for extism/v1 plugin: ${JSON.stringify(wasmPath)}`);
    throw new Error(`failed to stat extism/v1 plugin wasm binary ${JSON.stringify(wasmPath)}: ${errorMessage(error)}`, { cause: error });
  }
  if (!wasmStats.isFile()) throw new Error(`failed to stat extism/v1 plugin wasm binary ${JSON.stringify(wasmPath)}: not a file`);

  const runtimeConfig = plugin.runtimeConfig;
  const hostFunctions = stringArrayConfig(runtimeConfig.hostFunctions);
  if (hostFunctions.length > 0) throw new Error(`plugin requested host function ${JSON.stringify(hostFunctions[0])} not found`);

  const memoryConfig = asRecord(runtimeConfig.memory);
  const memory = {
    ...(typeof memoryConfig.maxPages === "number" ? { maxPages: memoryConfig.maxPages } : {}),
    ...(typeof memoryConfig.maxHttpResponseBytes === "number" ? { maxHttpResponseBytes: memoryConfig.maxHttpResponseBytes } : {}),
    ...(typeof memoryConfig.maxVarBytes === "number" ? { maxVarBytes: memoryConfig.maxVarBytes } : {}),
  };
  const config = stringMapConfig(runtimeConfig.config);
  const allowedHosts = stringArrayConfig(runtimeConfig.allowedHosts);
  const timeoutMs = typeof runtimeConfig.timeout === "number" && runtimeConfig.timeout > 0
    ? runtimeConfig.timeout
    : undefined;
  const fileSystem = asRecord(runtimeConfig.fileSystem);
  const env = sandboxedPluginEnvironment(plugin);
  let temporaryDirectory: string | undefined;
  if (fileSystem.createTempDir === true) {
    try {
      temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-plugin-"));
    } catch (error) {
      throw new Error(`failed to create temp dir for extism plugin: ${errorMessage(error)}`, { cause: error });
    }
  }

  let extismPlugin: import("@extism/extism").Plugin | undefined;
  try {
    const { createPlugin } = await import("@extism/extism");
    try {
      extismPlugin = await createPlugin(wasmPath, {
        useWasi: true,
        enableWasiOutput: true,
        allowHttpResponseHeaders: true,
        ...(Object.keys(memory).length === 0 ? {} : { memory }),
        ...(Object.keys(config).length === 0 ? {} : { config }),
        ...(allowedHosts.length === 0 ? {} : { allowedHosts }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(temporaryDirectory === undefined ? {} : { allowedPaths: { "/tmp": temporaryDirectory } }),
      runInWorker: true,
      nodeWorkerArgs: {
        env,
        execArgv: ["--disable-warning=ExperimentalWarning", "--import", path.join(path.dirname(fileURLToPath(import.meta.url)), "extism-wasi-preload.js")],
      },
      });
    } catch (error) {
      throw new Error(`failed to create existing plugin: ${errorMessage(error)}`, { cause: error });
    }
    const entryFunction = typeof runtimeConfig.entryFuncName === "string" && runtimeConfig.entryFuncName !== ""
      ? runtimeConfig.entryFuncName
      : "helm_plugin_main";
    try {
      const output = await extismPlugin.call(entryFunction, JSON.stringify(message));
      return output === null ? Buffer.alloc(0) : Buffer.from(output.bytes());
    } catch (error) {
      throw new Error(`plugin error: ${errorMessage(error)}`, { cause: error });
    }
  } finally {
    try {
      await extismPlugin?.close();
    } finally {
      if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

function decodePostRendererOutput(output: Buffer): Buffer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error("failed to decode post-renderer plugin output", { cause: error });
  }
  if (!isRecord(parsed) || typeof parsed.manifests !== "string") {
    throw new Error("invalid post-renderer output message");
  }
  return Buffer.from(parsed.manifests, "utf8");
}

async function installPluginArchive(
  archive: Buffer,
  archiveName: string,
  options: PluginInstallOptions & { readonly provenance?: Buffer },
): Promise<string> {
  const verify = options.verify ?? true;
  let verificationOutput = "";
  if (verify) {
    if (!options.provenance) throw new Error("plugin verification failed: no provenance file (.prov) found");
    const verification = await verifyChartBytes(archive, options.provenance, archiveName, options.keyringPath ?? defaultKeyringPath());
    verificationOutput = [
      "Verifying plugin signature...",
      ...verification.signedBy.map((name) => `Signed by: ${name}`),
      `Using Key With Fingerprint: ${verification.fingerprint}`,
      `Plugin Hash Verified: ${verification.fileHash}`,
      "",
    ].join("\n");
  }
  if (!verify) verificationOutput = "WARNING: Skipping plugin signature verification\n";

  const pluginRoot = pluginDirectories(options)[0] ?? path.join(os.homedir(), ".local", "share", "helm", "plugins");
  await mkdir(pluginRoot, { recursive: true });
  const temporaryDirectory = await mkdtemp(path.join(pluginRoot, ".helm-plugin-install-"));
  let destination: string | undefined;
  let metadata: HelmPluginMetadata | undefined;
  let installed = false;
  try {
    await extractChartArchive(archive, temporaryDirectory, { maxBytes: MAX_PLUGIN_ARCHIVE_BYTES, maxEntries: 10_000 }, (_fileName, archiveMode) => archiveMode);
    let pluginYaml: string;
    try {
      pluginYaml = await readFile(path.join(temporaryDirectory, "plugin.yaml"), "utf8");
    } catch (error) {
      if (isMissingFile(error)) throw new Error("plugin.yaml not found in expected directory");
      throw error;
    }
    metadata = parsePluginMetadata(pluginYaml, archiveName);
    destination = path.join(pluginRoot, metadata.name);
    await ensurePluginDestinationAvailable(destination);
    await rename(temporaryDirectory, destination);
    installed = true;
    const installedPlugin = await loadPluginMetadata(destination);
    invokePluginHook(installedPlugin, "install");
  } catch (error) {
    await rm(installed && destination !== undefined ? destination : temporaryDirectory, { recursive: true, force: true });
    throw error;
  }

  if (metadata === undefined) throw new Error("plugin.yaml not found in expected directory");
  const archivePath = path.join(pluginRoot, `${metadata.name}-${metadata.version}.tgz`);
  await writeFile(archivePath, archive, { mode: 0o644 });
  if (options.provenance) await writeFile(`${archivePath}.prov`, options.provenance, { mode: 0o644 });
  return `${verificationOutput}${verificationOutput !== "" && !verificationOutput.endsWith("\n") ? "\n" : ""}Installed plugin: ${metadata.name}\n`;
}

async function installRemotePlugin(source: string, options: PluginInstallOptions, pluginsDirectory: string): Promise<string> {
  const sourceUrl = new URL(source);
  if (sourceUrl.protocol !== "http:" && sourceUrl.protocol !== "https:") throw new Error(`unsupported plugin URL scheme ${JSON.stringify(sourceUrl.protocol)}`);
  const archiveResponse = await fetchPluginResponse(sourceUrl.toString());
  const archive = await readBoundedResponse(archiveResponse, sourceUrl.toString());
  const provenanceAddress = new URL(sourceUrl);
  provenanceAddress.pathname = `${provenanceAddress.pathname}.prov`;
  const provenanceUrl = provenanceAddress.toString();
  let provenance: Buffer | undefined;
  try {
    const provenanceResponse = await fetchPluginResponse(provenanceUrl, true);
    if (provenanceResponse) provenance = await readBoundedResponse(provenanceResponse, provenanceUrl);
  } catch (error) {
    if (!isNotFoundResponse(error)) throw error;
  }
  const archiveName = path.posix.basename(sourceUrl.pathname);
  return installPluginArchive(archive, archiveName, {
    ...options,
    pluginsDirectory,
    ...(provenance === undefined ? {} : { provenance }),
  });
}

async function installVcsPlugin(source: string, options: PluginInstallOptions, pluginsDirectory: string): Promise<string> {
  if (options.verify !== false) throw new Error("plugin source does not support verification. Use --verify=false to skip verification");
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-plugin-vcs-"));
  const checkoutPath = path.join(temporaryDirectory, "source");
  try {
    runGit(["clone", "--", source, checkoutPath]);
    if (options.version !== undefined && options.version !== "") {
      const requested = options.version;
      let selected = requested;
      try {
        runGit(["rev-parse", "--verify", `${requested}^{commit}`], checkoutPath);
      } catch {
        const tags = runGit(["tag", "--list"], checkoutPath).split(/\r?\n/u).filter(Boolean);
        const version = maxSemVerSatisfying(tags, requested);
        if (version === null) throw new Error(`requested version ${JSON.stringify(requested)} does not exist for plugin ${JSON.stringify(source)}`);
        selected = version;
      }
      runGit(["checkout", selected], checkoutPath);
    }
    const metadata = await loadPluginMetadata(checkoutPath);
    const destination = path.join(pluginsDirectory, metadata.name);
    await ensurePluginDestinationAvailable(destination);
    await mkdir(pluginsDirectory, { recursive: true });
    await cp(checkoutPath, destination, { recursive: true, preserveTimestamps: true });
    try {
      invokePluginHook(await loadPluginMetadata(destination), "install");
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
    return `WARNING: Skipping plugin signature verification\nInstalled plugin: ${metadata.name}\n`;
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function fetchPluginResponse(url: string, optional = false): Promise<Response | undefined> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    if (optional) return undefined;
    throw new Error(`failed to download plugin from ${JSON.stringify(url)}: ${errorMessage(error)}`, { cause: error });
  }
  if (optional && response.status === 404) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel();
    const error = new Error(`failed to download plugin from ${JSON.stringify(url)}: HTTP ${response.status} ${response.statusText}`);
    if (optional && response.status === 404) return undefined;
    throw error;
  }
  return response;
}

export async function readBoundedResponse(
  response: Response | undefined,
  url: string,
  maxBytes = MAX_PLUGIN_ARCHIVE_BYTES,
  memoryThresholdBytes = DEFAULT_RESPONSE_MEMORY_THRESHOLD_BYTES,
): Promise<Buffer> {
  if (!response) throw new Error(`failed to download plugin from ${JSON.stringify(url)}`);
  const contentLengthHeader = response.headers.get("content-length");
  const contentLength = contentLengthHeader === null ? undefined : Number(contentLengthHeader);
  const limitDescription = maxBytes === 1024 * 1024 * 1024 ? "1 GiB" : `${maxBytes} bytes`;
  if (contentLength !== undefined && Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new Error(`plugin archive exceeds the ${limitDescription} download limit`);
  }
  if (!response.body) return Buffer.alloc(0);
  return readBoundedResponseBody(response.body, {
    maxBytes,
    ...(contentLength !== undefined && Number.isSafeInteger(contentLength) ? { declaredSize: contentLength } : {}),
    memoryThresholdBytes,
    temporaryDirectoryPrefix: "helm-plugin-download-",
    createLimitError: () => new Error(`plugin archive exceeds the ${limitDescription} download limit`),
  });
}

function isNotFoundResponse(error: unknown): boolean {
  return error instanceof Error && /HTTP 404\b/u.test(error.message);
}

function runGit(args: readonly string[], cwd?: string): string {
  const result = spawnSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw new Error(`git ${args.join(" ")} failed: ${errorMessage(result.error)}`, { cause: result.error });
  if (result.status !== 0) {
    const reason = result.stderr.trim() || result.stdout.trim() || `exit status ${result.status ?? 1}`;
    throw new Error(`git ${args.join(" ")} failed: ${reason}`);
  }
  return result.stdout.trim();
}

async function updateGitPlugin(pluginPath: string): Promise<boolean> {
  const probe = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: pluginPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (probe.error) throw new Error(`git rev-parse failed: ${errorMessage(probe.error)}`, { cause: probe.error });
  if (probe.status !== 0) return false;
  const root = probe.stdout.trim();
  const status = runGit(["status", "--porcelain"], root);
  if (status !== "") throw new Error("plugin repo was modified");
  let branch = "";
  try {
    branch = runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], root);
  } catch {
    branch = "";
  }
  if (branch === "") {
    runGit(["fetch", "--all", "--tags"], root);
    return true;
  }
  runGit(["pull", "--ff-only"], root);
  return true;
}

function pluginDirectories(options: PluginDirectoryOptions = {}): string[] {
  const value = options.pluginsDirectory ?? getHelmEnvironment().HELM_PLUGINS ?? path.join(os.homedir(), ".local", "share", "helm", "plugins");
  return value.split(path.delimiter).filter(Boolean).map((directory) => path.resolve(directory));
}

function legacyRuntimeConfig(metadata: Record<string, unknown>): Record<string, unknown> {
  const platformCommand = Array.isArray(metadata.platformCommand)
    ? metadata.platformCommand
    : typeof metadata.command === "string" && metadata.command !== ""
      ? [{ command: metadata.command }]
      : [];
  const hasLegacyHooks = !isRecord(metadata.platformHooks) && hasEntries(metadata.hooks);
  const platformHooks = isRecord(metadata.platformHooks)
    ? metadata.platformHooks
    : hasLegacyHooks && isRecord(metadata.hooks)
      ? Object.fromEntries(Object.entries(metadata.hooks).flatMap(([event, command]) =>
          typeof command === "string" ? [[event, [{ command: "sh", args: ["-c", command] }]]] : []))
      : {};
  const expandHookArgs = !hasLegacyHooks;
  const protocolCommands = isArrayOfRecords(metadata.downloaders)
    ? metadata.downloaders.flatMap((downloader) => {
        const protocols = Array.isArray(downloader.protocols) ? downloader.protocols.filter((value): value is string => typeof value === "string") : [];
        if (typeof downloader.command !== "string" || protocols.length === 0) return [];
        return [{ protocols, platformCommand: [{ command: downloader.command }] }];
      })
    : [];
  return { platformCommand, platformHooks, protocolCommands, expandHookArgs };
}

function legacyGetterProtocols(value: unknown): string[] {
  if (!isArrayOfRecords(value)) return [];
  return value.flatMap((downloader) =>
    Array.isArray(downloader.protocols)
      ? downloader.protocols.filter((protocol): protocol is string => typeof protocol === "string")
      : []);
}

function validateGetterConfig(config: Readonly<Record<string, unknown>>): void {
  const protocols = config.protocols;
  if (!Array.isArray(protocols) || protocols.length === 0) throw new Error("getter has no protocols");
  protocols.forEach((protocol, index) => {
    if (typeof protocol !== "string" || protocol === "") {
      throw new Error("getter has empty protocol at index " + index);
    }
  });
}

function platformCommands(value: unknown): Array<{ readonly os: string; readonly arch: string; readonly command: string; readonly args: readonly string[] }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item.command !== "string") return [];
    return [{
      os: typeof item.os === "string" ? item.os : "",
      arch: typeof item.arch === "string" ? item.arch : "",
      command: item.command,
      args: Array.isArray(item.args) ? item.args.filter((arg): arg is string => typeof arg === "string") : [],
    }];
  });
}

function selectPlatformCommand<T extends { readonly os: string; readonly arch: string }>(commands: readonly T[]): T | undefined {
  const operatingSystem = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : process.platform;
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  return commands.find((command) => command.os.toLowerCase() === operatingSystem && command.arch.toLowerCase() === architecture) ??
    commands.find((command) => command.os.toLowerCase() === operatingSystem && command.arch === "") ??
    commands.find((command) => command.os === "" && command.arch === "");
}

function expandEnvironment(value: string, environment: NodeJS.ProcessEnv): string {
  return value.replace(/\$(?:\{([^}]+)\}|([A-Za-z_][A-Za-z0-9_]*))/gu, (_match, braced: string | undefined, plain: string | undefined) => environment[braced ?? plain ?? ""] ?? "");
}

function preparePlatformCommand(
  selected: { readonly command: string; readonly args: readonly string[] },
  environment: NodeJS.ProcessEnv,
  expandArgs = true,
): { readonly command: string; readonly args: readonly string[] } {
  const commandParts = selected.command.split(" ");
  const expand = (argument: string) => expandArgs ? expandEnvironment(argument, environment) : argument;
  return {
    command: expandEnvironment(commandParts[0] ?? "", environment),
    args: [
      ...commandParts.slice(1).map(expand),
      ...selected.args.map(expand),
    ],
  };
}

function invokePluginHook(plugin: HelmInstalledPlugin, event: string): void {
  const hooks = plugin.runtimeConfig.platformHooks;
  const selectedHooks = isRecord(hooks) ? hooks[event] : undefined;
  if (!Array.isArray(selectedHooks) || selectedHooks.length === 0) return;
  const env = { ...process.env, HELM_PLUGIN_NAME: plugin.name, HELM_PLUGIN_DIR: plugin.path };
  const expandArgs = plugin.runtimeConfig.expandHookArgs !== false;
  const selected = selectPlatformCommand(platformCommands(selectedHooks));
  if (!selected) throw new Error("no plugin command is applicable");
  const prepared = preparePlatformCommand(selected, env, expandArgs);
  const main = prepared.command;
  if (!main) throw new Error("no plugin command is applicable");
  const result = spawnSync(main, prepared.args, { cwd: plugin.path, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`plugin ${JSON.stringify(plugin.name)} hook for ${JSON.stringify(event)} exited with error`);
}

async function ensurePluginDestinationAvailable(destination: string): Promise<void> {
  try {
    await lstat(destination);
    throw new Error("plugin already exists");
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
}

function isArrayOfRecords(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord);
}

function hasEntries(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length > 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function validateExtismRuntimeConfig(runtimeConfig: Readonly<Record<string, unknown>>): void {
  const invalid = (field: string): never => {
    throw new Error(`failed to unmarshal runtimeConfig for extism/v1 runtime: ${field} has an invalid value`);
  };
  if (runtimeConfig.memory !== undefined && !isRecord(runtimeConfig.memory)) invalid("memory");
  const memory = asRecord(runtimeConfig.memory);
  for (const key of ["maxPages", "maxHttpResponseBytes", "maxVarBytes"]) {
    const value = memory[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) invalid(`memory.${key}`);
  }
  if (runtimeConfig.config !== undefined && !isRecord(runtimeConfig.config)) invalid("config");
  for (const [key, value] of Object.entries(asRecord(runtimeConfig.config))) {
    if (typeof value !== "string") invalid(`config.${key}`);
  }
  for (const key of ["allowedHosts", "hostFunctions"]) {
    const value = runtimeConfig[key];
    if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== "string"))) invalid(key);
  }
  if (runtimeConfig.fileSystem !== undefined && !isRecord(runtimeConfig.fileSystem)) invalid("fileSystem");
  const createTempDir = asRecord(runtimeConfig.fileSystem).createTempDir;
  if (createTempDir !== undefined && typeof createTempDir !== "boolean") invalid("fileSystem.createTempDir");
  const timeout = runtimeConfig.timeout;
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0)) invalid("timeout");
  if (runtimeConfig.entryFuncName !== undefined && typeof runtimeConfig.entryFuncName !== "string") invalid("entryFuncName");
}

function stringArrayConfig(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringMapConfig(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function pluginEnvironment(plugin: HelmInstalledPlugin): Record<string, string> {
  const inheritedEnvironment = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    ...inheritedEnvironment,
    ...getHelmEnvironment(),
    HELM_PLUGIN_NAME: plugin.name,
    HELM_PLUGIN_DIR: plugin.path,
  };
}

function sandboxedPluginEnvironment(plugin: HelmInstalledPlugin): Record<string, string> {
  const helm = getHelmEnvironment();
  return {
    HELM_PLUGIN_NAME: plugin.name,
    HELM_PLUGIN_DIR: plugin.path,
    HELM_NAMESPACE: helm.HELM_NAMESPACE ?? "default",
    HELM_DEBUG: helm.HELM_DEBUG ?? "false",
  };
}


function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
