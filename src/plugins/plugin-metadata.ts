import { goAny, goBool, goString, goStringList, goStringMap, type GoStructType, type GoType } from "../compat/encoding/go-decode.js";
import { errorMessage } from "../compat/go-errors.js";
import { isStrictVersion } from "../compat/go-semver.js";
import { isGoUnicode17Printable, isGoUnicode17Space } from "../compat/go-unicode.js";
import { encodeYamlPretty } from "../compat/yaml/go-yaml-emitter.js";
import { decodeYamlStruct } from "../compat/yaml/go-yaml-struct.js";
import { quoteGoString } from "../compat/go-quote.js";

/* Reads and checks plugin.yaml files, both the current format and the one from before "apiVersion". */

export interface HelmPluginMetadata {
  /** "v1", or "legacy" for a file without an API version. */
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

const platformCommands: GoType = {
  kind: "list",
  name: "[]plugin.PlatformCommand",
  element: struct("PlatformCommand", { os: goString, arch: goString, command: goString, args: goStringList }),
};
const platformHooks: GoType = { kind: "map", name: "plugin.PlatformHooks", element: platformCommands };
const anyMap: GoType = { kind: "map", name: "map[string]interface {}", element: goAny };

const legacyMetadata = struct("MetadataLegacy", {
  name: goString,
  version: goString,
  usage: goString,
  description: goString,
  platformCommand: platformCommands,
  command: goString,
  ignoreFlags: goBool,
  platformHooks,
  hooks: { kind: "map", name: "plugin.Hooks", element: goString },
  downloaders: { kind: "list", name: "[]plugin.Downloaders", element: struct("Downloaders", { protocols: goStringList, command: goString }) },
});
const currentMetadata = struct("MetadataV1", {
  apiVersion: goString,
  name: goString,
  type: goString,
  runtime: goString,
  version: goString,
  sourceURL: goString,
  config: anyMap,
  runtimeConfig: anyMap,
});

const configTypes: ReadonlyMap<unknown, GoStructType> = new Map([
  ["test/v1", struct("ConfigTestV1", {}, "schema")],
  ["cli/v1", struct("ConfigCLIV1", { usage: goString, shortHelp: goString, longHelp: goString, ignoreFlags: goBool }, "schema")],
  ["getter/v1", struct("ConfigGetterV1", { protocols: goStringList }, "schema")],
  ["postrenderer/v1", struct("ConfigPostRendererV1", {}, "schema")],
]);
const runtimeConfigTypes: ReadonlyMap<unknown, GoStructType> = new Map([
  ["subprocess", struct("RuntimeConfigSubprocess", {
    platformCommand: platformCommands,
    platformHooks,
    protocolCommands: {
      kind: "list",
      name: "[]plugin.SubprocessProtocolCommand",
      element: struct("SubprocessProtocolCommand", { protocols: goStringList, platformCommand: platformCommands }),
    },
  })],
  ["extism/v1", struct("RuntimeConfigExtismV1", {
    memory: struct("RuntimeConfigExtismV1Memory", { maxPages: integer("uint32"), maxHttpResponseBytes: integer("int64"), maxVarBytes: integer("int64") }),
    config: goStringMap,
    allowedHosts: goStringList,
    fileSystem: struct("RuntimeConfigExtismV1FileSystem", { createTempDir: goBool }),
    timeout: integer("uint64"),
    hostFunctions: goStringList,
    entryFuncName: goString,
  })],
]);

function struct(name: string, fields: Readonly<Record<string, GoType>>, module = "plugin"): GoStructType {
  return { kind: "struct", name, type: `${module}.${name}`, fields };
}

function integer(name: string): GoType {
  return { kind: "int", name };
}

/** Reads the text of a plugin.yaml file. The error names the source when one is given. */
export function parsePluginMetadata(content: string, source?: string): HelmPluginMetadata {
  try {
    return readMetadata(content);
  } catch (error) {
    if (source === undefined) throw error;
    throw new Error(`failed to load plugin ${quoteGoString(source)}: ${errorMessage(error)}`, { cause: error });
  }
}

function readMetadata(content: string): HelmPluginMetadata {
  let apiVersion: string;
  try {
    apiVersion = readText(decodeYamlStruct(content, struct("apiVersion", { apiVersion: goString })), "apiVersion");
  } catch (error) {
    throw new Error(`failed to peek plugin.yaml API version: ${errorMessage(error)}`, { cause: error });
  }
  if (apiVersion === "") return readLegacyMetadata(content);
  if (apiVersion === "v1") return readCurrentMetadata(content);
  throw new Error(`invalid plugin apiVersion: ${quoteGoString(apiVersion)}`);
}

interface PlatformCommand {
  readonly os?: string;
  readonly arch?: string;
  readonly command?: string;
  readonly args?: readonly string[];
}

interface LegacyMetadata {
  readonly name?: string;
  readonly version?: string;
  readonly usage?: string;
  readonly description?: string;
  readonly platformCommand?: readonly PlatformCommand[];
  readonly command?: string;
  readonly ignoreFlags?: boolean;
  readonly platformHooks?: Readonly<Record<string, readonly PlatformCommand[]>>;
  readonly hooks?: Readonly<Record<string, string>>;
  readonly downloaders?: readonly { readonly protocols?: readonly string[]; readonly command?: string }[];
}

function readLegacyMetadata(content: string): HelmPluginMetadata {
  const metadata: LegacyMetadata = decodeYamlStruct(content, legacyMetadata);
  const { name = "", version = "", platformCommand = [], command = "", platformHooks = {}, hooks = {}, downloaders = [] } = metadata;
  if (!isPluginName(name)) throw new Error(`invalid plugin name ${quoteGoString(name)}: must contain only a-z, A-Z, 0-9, _ and -`);
  if (version !== "" && !isStrictVersion(version)) throw new Error(`invalid plugin version ${quoteGoString(version)}: must be valid semver`);
  if (platformCommand.length > 0 && command !== "") throw new Error("both platformCommand and command are set");
  const hasPlatformHooks = Object.keys(platformHooks).length > 0;
  const usesShellHooks = !hasPlatformHooks && Object.keys(hooks).length > 0;
  if (hasPlatformHooks && Object.keys(hooks).length > 0) throw new Error("both platformHooks and hooks are set");
  downloaders.forEach((downloader, index) => {
    const { protocols = [] } = downloader;
    if (!downloader.command) throw new Error(`downloader ${index} has empty command`);
    if (protocols.length === 0) throw new Error(`downloader ${index} has no protocols`);
    const empty = protocols.indexOf("");
    if (empty >= 0) throw new Error(`downloader ${index} has empty protocol at index ${empty}`);
  });

  const isGetter = downloaders.length > 0;
  return {
    apiVersion: "legacy",
    name,
    version,
    type: isGetter ? "getter/v1" : "cli/v1",
    runtime: "subprocess",
    config: isGetter
      ? { protocols: downloaders.flatMap(({ protocols = [] }) => protocols) }
      : { shortHelp: cleanUsage(metadata.usage ?? ""), longHelp: metadata.description ?? "", ignoreFlags: metadata.ignoreFlags ?? false },
    runtimeConfig: {
      ...(command !== "" ? { platformCommand: [{ command }] } : metadata.platformCommand && { platformCommand }),
      ...(usesShellHooks
        // The shell replaces the variables of these hooks.
        ? { platformHooks: Object.fromEntries(Object.entries(hooks).map(([event, script]) => [event, [{ command: "sh", args: ["-c", script] }]])), expandHookArgs: false }
        : metadata.platformHooks && { platformHooks }),
      ...(isGetter && { protocolCommands: downloaders.map((downloader) => ({ protocols: downloader.protocols, platformCommand: [{ command: downloader.command }] })) }),
    },
    legacy: true,
  };
}

function readCurrentMetadata(content: string): HelmPluginMetadata {
  const fields = decodeYamlStruct(content, currentMetadata, { knownFields: true });
  const version = readText(fields, "version");
  const type = readText(fields, "type");
  const runtime = readText(fields, "runtime");
  const sourceURL = readText(fields, "sourceURL");
  const name = readText(fields, "name");
  if (!isPluginName(name)) throw new Error("invalid plugin `name`");
  if (version === "") throw new Error("plugin `version` is required");
  if (!isStrictVersion(version)) throw new Error(`invalid plugin \`version\` ${quoteGoString(version)}: must be valid semver`);
  if (type === "") throw new Error("`type` missing");
  if (runtime === "") throw new Error("`runtime` missing");

  let config: Record<string, unknown>;
  let runtimeConfig: Record<string, unknown>;
  try {
    const configType = configTypes.get(type);
    if (configType === undefined) throw new Error(`unknown plugin type ${quoteGoString(type)}`);
    config = decodeSection(fields.config, configType, true);
    const runtimeType = runtimeConfigTypes.get(runtime);
    if (runtimeType === undefined) throw new Error(`unsupported plugin runtime type: ${quoteGoString(runtime)}`);
    try {
      runtimeConfig = decodeSection(fields.runtimeConfig, runtimeType, false);
    } catch (error) {
      throw new Error(`failed to unmarshal runtimeConfig for ${runtime} runtime: ${errorMessage(error)}`, { cause: error });
    }
  } catch (error) {
    throw new Error(`failed to convert MetadataV1 to Metadata: ${errorMessage(error)}`, { cause: error });
  }
  if (type === "getter/v1") checkProtocols(config);
  return { apiVersion: "v1", name, version, type, runtime, ...(sourceURL === "" ? {} : { sourceURL }), config, runtimeConfig, legacy: false };
}

/** Decodes a free-form section as a type. Helm writes it out again first, so errors count the lines of that text. */
function decodeSection(section: unknown, type: GoStructType, knownFields: boolean): Record<string, unknown> {
  return decodeYamlStruct(encodeYamlPretty(section ?? {}), type, { knownFields });
}

function checkProtocols({ protocols }: Readonly<Record<string, unknown>>): void {
  if (!Array.isArray(protocols) || protocols.length === 0) throw new Error("config validation failed: getter has no protocols");
  const empty = protocols.indexOf("");
  if (empty >= 0) throw new Error(`config validation failed: getter has empty protocol at index ${empty}`);
}

function readText(fields: Readonly<Record<string, unknown>>, name: string): string {
  const value = fields[name];
  return typeof value === "string" ? value : "";
}

function isPluginName(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/u.test(name);
}

function cleanUsage(usage: string): string {
  return Array.from(usage, (character) => isGoUnicode17Space(character) ? " " : isGoUnicode17Printable(character) ? character : "").join("");
}
