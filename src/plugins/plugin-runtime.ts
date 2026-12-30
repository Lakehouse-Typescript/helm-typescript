import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHelmEnvironment } from "../cli/environment.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { listInstalledPlugins, type HelmInstalledPlugin, type PluginDirectoryOptions } from "./plugin-loader.js";
import { runPluginProcess, type PluginProcessResult } from "./plugin-process.js";
import { loadOptionalDriver } from "../optional-driver.js";
import { isRecord } from "../record.js";

/* Runs installed plugins, either as programs or inside the Extism WebAssembly runtime. */

/** Runs the installed CLI plugin with this name. The result is its exit code, or undefined when there is no such plugin. */
export async function runInstalledPluginCommand(
  name: string,
  args: readonly string[],
  options: PluginDirectoryOptions = {},
): Promise<number | undefined> {
  if (process.env.HELM_NO_PLUGINS === "1") return undefined;
  const plugin = (await listInstalledPlugins(options)).find((candidate) => candidate.name === name && candidate.type === "cli/v1");
  return plugin === undefined ? undefined : runPluginCommand(plugin, args);
}

/** Runs a CLI plugin and returns its exit code. */
export async function runPluginCommand(plugin: HelmInstalledPlugin, args: readonly string[]): Promise<number> {
  const extraArguments = plugin.config.ignoreFlags === true ? [] : args;
  if (plugin.runtime === "extism/v1") {
    await invokeExtismPluginMessage(plugin, { extraArgs: extraArguments });
    return 0;
  }
  if (plugin.runtime !== "subprocess") throw new Error(`unsupported plugin runtime type: ${quoteGoString(plugin.runtime)}`);
  return runPluginProcess(plugin.runtimeConfig.platformCommand, {
    environment: pluginEnvironment(plugin),
    errorPrefix: "failed to prepare plugin command: ",
    extraArguments,
    stdio: "inherit",
  }).exitCode;
}

/** Asks the optional "plugin.complete" program of a plugin for suggestions. The result is undefined when it fails. */
export function runPluginCompletion(plugin: HelmInstalledPlugin, args: readonly string[]): string | undefined {
  const { status, stdout, stderr } = spawnSync(path.join(plugin.path, "plugin.complete"), args, {
    env: pluginEnvironment(plugin),
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  return status === 0 ? `${stderr}${stdout}` : undefined;
}

export async function invokePluginMessage(
  plugin: HelmInstalledPlugin,
  message: Readonly<Record<string, unknown>>,
): Promise<Buffer> {
  if (plugin.runtime === "extism/v1") return invokeExtismPluginMessage(plugin, message);
  if (plugin.runtime !== "subprocess") throw new Error(`unsupported plugin runtime type: ${quoteGoString(plugin.runtime)}`);

  const environment = pluginEnvironment(plugin);
  let result: PluginProcessResult;
  if (plugin.type === "getter/v1") {
    const protocol = typeof message.protocol === "string" ? message.protocol : "";
    const { protocolCommands } = plugin.runtimeConfig;
    const downloader = (Array.isArray(protocolCommands) ? protocolCommands : [])
      .find((entry) => isRecord(entry) && Array.isArray(entry.protocols) && entry.protocols.includes(protocol));
    if (!isRecord(downloader)) throw new Error(`no downloader found for protocol ${quoteGoString(protocol)}`);
    const { Username, Password, PassCredentialsAll, CertFile, KeyFile, CAFile } = asRecord(message.options);
    const readText = (value: unknown): string => typeof value === "string" ? value : "";
    result = runPluginProcess(downloader.platformCommand, {
      environment: {
        ...environment,
        HELM_PLUGIN_USERNAME: readText(Username),
        HELM_PLUGIN_PASSWORD: readText(Password),
        HELM_PLUGIN_PASS_CREDENTIALS_ALL: String(PassCredentialsAll === true),
      },
      errorPrefix: `failed to prepare commands for protocol ${quoteGoString(protocol)}: `,
      expandsArguments: false,
      extraArguments: [CertFile, KeyFile, CAFile, message.href].map(readText),
      resolveCommand: (command) => path.join(plugin.path, command),
      stdio: ["ignore", "pipe", "inherit"],
    });
  } else if (plugin.type === "postrenderer/v1") {
    result = runPluginProcess(plugin.runtimeConfig.platformCommand, {
      environment,
      errorPrefix: "failed to prepare plugin command: ",
      extraArguments: stringArrayConfig(message.extraArgs),
      stdio: ["pipe", "pipe", "inherit"],
      input: Buffer.from(typeof message.manifests === "string" ? message.manifests : ""),
    });
  } else {
    throw new Error(`plugin type ${quoteGoString(plugin.type)} does not support message invocation`);
  }
  if (result.exitCode !== 0) throw new Error(`plugin ${quoteGoString(plugin.name)} exited with error`);
  return result.output;
}

/** Runs the program that a plugin wants to run after it was installed, updated or deleted. */
export function runPluginHook(plugin: HelmInstalledPlugin, event: string): void {
  const commands = asRecord(plugin.runtimeConfig.platformHooks)[event];
  if (!Array.isArray(commands) || commands.length === 0) return;
  const { exitCode } = runPluginProcess(commands, {
    environment: { ...process.env, HELM_PLUGIN_NAME: plugin.name, HELM_PLUGIN_DIR: plugin.path },
    expandsArguments: plugin.runtimeConfig.expandHookArgs !== false,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (exitCode !== 0) throw new Error(`plugin ${event} hook for ${quoteGoString(plugin.name)} exited with error`);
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
    throw new Error(`invalid argument ${quoteGoString(pluginName)} for "--post-renderer" flag: plugin: {Name:${pluginName} Type:postrenderer/v1} not found`);
  }
  const args = [...(options.args ?? [])];
  return {
    async run(renderedManifests) {
      const output = await withErrorPrefix(`failed to invoke post-renderer plugin ${quoteGoString(plugin.name)}`, () => invokePluginMessage(plugin, {
        manifests: Buffer.isBuffer(renderedManifests) ? renderedManifests.toString("utf8") : renderedManifests,
        extraArgs: args,
      }));
      const result = plugin.runtime === "extism/v1" ? decodePostRendererOutput(output) : output;
      if (result.toString("utf8").trim() === "") {
        throw new Error(`post-renderer ${quoteGoString(plugin.name)} produced empty output`);
      }
      return result;
    },
  };
}

async function invokeExtismPluginMessage(
  plugin: HelmInstalledPlugin,
  message: Readonly<Record<string, unknown>>,
): Promise<Buffer> {
  const wasmPath = path.join(plugin.path, "plugin.wasm");
  const runtimeConfig = plugin.runtimeConfig;
  const hostFunctions = stringArrayConfig(runtimeConfig.hostFunctions);
  if (hostFunctions.length > 0) throw new Error(`plugin requested host function ${quoteGoString(hostFunctions[0] ?? "")} not found`);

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
    const { createPlugin } = await loadOptionalDriver("@extism/extism", "extism/v1 plugins", import("@extism/extism"));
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

function stringArrayConfig(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringMapConfig(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
