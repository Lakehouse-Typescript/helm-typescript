import { withErrorPrefix } from "../compat/go-errors.js";
import { parseGoUrl } from "../compat/encoding/go-url.js";
import { listInstalledPlugins, type HelmInstalledPlugin, type PluginDirectoryOptions } from "./plugin-loader.js";
import { invokePluginMessage } from "./plugin-runtime.js";

export interface PluginGetterOptions extends PluginDirectoryOptions {
  readonly url?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly untar?: boolean;
  readonly insecureSkipVerifyTLS?: boolean;
  readonly plainHTTP?: boolean;
  readonly acceptHeader?: string;
  readonly username?: string;
  readonly password?: string;
  readonly passCredentialsAll?: boolean;
  readonly userAgent?: string;
  readonly version?: string;
  readonly timeoutMs?: number;
}

/** Finds the installed plugin that downloads from URLs with this scheme. */
export async function findPluginGetter(scheme: string, options: PluginDirectoryOptions = {}): Promise<HelmInstalledPlugin | undefined> {
  return (await listInstalledPlugins(options)).find(({ type, config }) =>
    type === "getter/v1" && Array.isArray(config.protocols) && config.protocols.includes(scheme));
}

export async function invokePluginGetter(
  href: string,
  options: PluginGetterOptions = {},
): Promise<Buffer | undefined> {
  const protocol = parseGoUrl(href).scheme;
  const plugin = await findPluginGetter(protocol, options);
  if (!plugin) return undefined;

  const timeout = Math.round((options.timeoutMs ?? 0) * 1_000_000);
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw new Error("getter timeout is outside the supported range");
  const output = await withErrorPrefix(`plugin ${JSON.stringify(plugin.name)} failed to invoke`, () => invokePluginMessage(plugin, {
    href,
    protocol,
    options: {
      URL: options.url ?? href,
      CertFile: options.certFile ?? "",
      KeyFile: options.keyFile ?? "",
      CAFile: options.caFile ?? "",
      UNTar: options.untar ?? false,
      InsecureSkipVerifyTLS: options.insecureSkipVerifyTLS ?? false,
      PlainHTTP: options.plainHTTP ?? false,
      AcceptHeader: options.acceptHeader ?? "",
      Username: options.username ?? "",
      Password: options.password ?? "",
      PassCredentialsAll: options.passCredentialsAll ?? false,
      UserAgent: options.userAgent ?? "",
      Version: options.version ?? "",
      Timeout: timeout,
    },
  }));
  return plugin.runtime === "extism/v1" ? decodeGetterOutput(output) : output;
}

function decodeGetterOutput(output: Buffer): Buffer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error("failed to decode getter plugin output", { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ||
      !("data" in parsed) || typeof parsed.data !== "string") {
    throw new Error("invalid getter output message");
  }
  const data = parsed.data;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(data)) {
    throw new Error("invalid base64 data in getter output message");
  }
  return Buffer.from(data, "base64");
}
