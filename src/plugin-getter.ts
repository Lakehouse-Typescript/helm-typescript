import {
  invokePluginMessage,
  listInstalledPlugins,
  type PluginDirectoryOptions,
} from "./plugins.js";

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

export async function invokePluginGetter(
  href: string,
  options: PluginGetterOptions = {},
): Promise<Buffer | undefined> {
  const url = new URL(href);
  const protocol = url.protocol.slice(0, -1);
  const plugin = (await listInstalledPlugins(options)).find((candidate) =>
    candidate.type === "getter/v1" &&
    Array.isArray(candidate.config.protocols) &&
    candidate.config.protocols.some((item) => item === protocol));
  if (!plugin) return undefined;

  const timeout = Math.round((options.timeoutMs ?? 0) * 1_000_000);
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw new Error("getter timeout is outside the supported range");
  const output = await invokePluginMessage(plugin, {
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
  });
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
