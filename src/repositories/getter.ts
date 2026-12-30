import { errorMessage } from "../compat/go-errors.js";
import { formatGoUrl, parseGoUrl, type GoUrl } from "../compat/encoding/go-url.js";
import { helmUserAgent } from "../helm-build-info.js";
import { createDispatcher, sendHttpRequest } from "../network/http-request.js";
import { describeRequestFailure } from "../network/network-errors.js";
import { findPluginGetter, invokePluginGetter } from "../plugins/plugin-getter.js";
import { loadTlsOptions, type TlsFileOptions } from "../network/tls-options.js";

const defaultTimeoutMs = 120_000;
const defaultMaxBytes = 1024 * 1024 * 1024;

export interface GetterOptions extends TlsFileOptions {
  /** The repository that the credentials belong to. Other hosts do not get them. */
  readonly url?: string;
  readonly username?: string;
  readonly password?: string;
  readonly passCredentialsAll?: boolean;
  readonly acceptHeader?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly pluginsDirectory?: string;
}

/** Whether Helm or an installed plugin can download from URLs with this scheme. */
export async function canFetchScheme(scheme: string, options: Pick<GetterOptions, "pluginsDirectory"> = {}): Promise<boolean> {
  return ["http", "https", "oci"].includes(scheme) || await findPluginGetter(scheme, options) !== undefined;
}

/** Downloads a URL over HTTP or with the plugin for its scheme. */
export async function fetchContent(href: string, options: GetterOptions = {}): Promise<Buffer> {
  const url = parseGoUrl(href);
  if (url.scheme === "http" || url.scheme === "https") return fetchHttp(href, url, options);
  const { insecureSkipTlsVerify = false, timeoutMs: _timeoutMs, maxBytes = defaultMaxBytes, ...pluginOptions } = options;
  // Helm does not limit the time that a plugin takes.
  const content = await invokePluginGetter(href, { ...pluginOptions, insecureSkipVerifyTLS: insecureSkipTlsVerify });
  if (content === undefined) throw new Error(`scheme ${JSON.stringify(url.scheme)} not supported`);
  if (content.length > maxBytes) throw new Error(`response body from ${href} exceeds maximum allowed size of ${maxBytes} bytes`);
  return content;
}

async function fetchHttp(href: string, url: GoUrl, options: GetterOptions): Promise<Buffer> {
  if (url.host === "") throw new Error(describeRequestFailure("GET", href, new Error("http: no Host in request URL")));
  const dispatcher = await createDispatcher(await loadTlsOptions(options));
  const authorization = getAuthorization(url, options);
  try {
    const response = await sendHttpRequest({
      url: formatGoUrl(url),
      headers: {
        "User-Agent": helmUserAgent,
        ...(options.acceptHeader ? { Accept: options.acceptHeader } : {}),
        ...(authorization === undefined ? {} : { Authorization: authorization }),
      },
    }, {
      dispatcher,
      mayKeepCredentials,
      maxBytes: options.maxBytes ?? defaultMaxBytes,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    });
    if (response.statusCode !== 200) throw new Error(`failed to fetch ${href} : ${response.statusCode} ${response.statusMessage}`);
    return response.body;
  } finally {
    await dispatcher.close();
  }
}

/** Credentials only go to the scheme, host and port of the repository unless the user allows more. */
function getAuthorization(url: GoUrl, { url: owner = "", username = "", password = "", passCredentialsAll = false }: GetterOptions): string | undefined {
  const encode = (text: string): string => `Basic ${Buffer.from(text).toString("base64")}`;
  let ownerUrl: GoUrl;
  try {
    ownerUrl = parseGoUrl(owner);
  } catch (error) {
    throw new Error(`unable to parse getter URL: ${errorMessage(error)}`, { cause: error });
  }
  if ((passCredentialsAll || ownerUrl.scheme === url.scheme && ownerUrl.host === url.host) && username !== "" && password !== "") {
    return encode(`${username}:${password}`);
  }
  return url.user === undefined ? undefined : encode(`${url.user.name}:${url.user.password ?? ""}`);
}

/** A redirect keeps the credentials on the same host and its subdomains, but not on an unencrypted connection. */
function mayKeepCredentials(from: URL, to: URL): boolean {
  if (from.protocol === "https:" && to.protocol === "http:") return false;
  return to.hostname === from.hostname || !from.hostname.startsWith("[") && to.hostname.endsWith(`.${from.hostname}`);
}
