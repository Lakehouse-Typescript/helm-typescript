import { STATUS_CODES } from "node:http";
import { BlockList, isIP } from "node:net";
import { formatGoValue } from "../compat/go-format.js";
import { decodeJsonValue, goAny, goString, type GoStructType } from "../compat/encoding/go-decode.js";
import { errorMessage } from "../compat/go-errors.js";
import { parseGoJsonPrefix } from "../compat/encoding/go-json.js";
import { parseGoUrl } from "../compat/encoding/go-url.js";
import { helmUserAgent } from "../helm-build-info.js";
import { quoteGoString } from "../compat/go-quote.js";
import { createDispatcher, sendHttpRequest, type HttpRequest, type HttpResponse } from "../network/http-request.js";
import { isEmptyCredential, type RegistryCredential } from "./registry-credentials.js";
import type { TlsOptions } from "../network/tls-options.js";

export interface RegistryRequest extends Omit<HttpRequest, "headers"> {
  readonly headers?: Readonly<Record<string, string>>;
  /** What a token must allow, such as "repository:charts/web:pull". */
  readonly scopes?: readonly string[];
  readonly maxBytes?: number;
}

export interface RegistryHttpOptions {
  readonly tls: TlsOptions | undefined;
  readonly timeoutMs?: number | undefined;
  readonly findCredential: (host: string) => Promise<RegistryCredential>;
}

type Scheme = "Basic" | "Bearer";

interface Challenge {
  readonly scheme: Scheme;
  readonly parameters: Readonly<Record<string, string>>;
}

interface Login {
  readonly scheme: Scheme;
  /** Tokens by the scopes that they are for. */
  readonly tokens: Map<string, string>;
}

const maxMetadataBytes = 4 * 1024 * 1024;
const maxErrorBytes = 8 * 1024;
const clientId = "oras-go";
/** Statuses for which Go has other words than Node. */
const statusTexts: Readonly<Record<number, string>> = {
  413: "Request Entity Too Large",
  414: "Request URI Too Long",
  416: "Requested Range Not Satisfiable",
  418: "I'm a teapot",
};

/** Sends requests to registries, and logs in when a registry asks for that. */
export class RegistryHttpClient {
  /** Trades a password for a token with OAuth 2 instead of the older token API. */
  prefersOAuth2 = false;
  readonly #options: RegistryHttpOptions;
  readonly #logins = new Map<string, Login>();
  #dispatcher: ReturnType<typeof createDispatcher> | undefined;

  constructor(options: RegistryHttpOptions) {
    this.#options = options;
  }

  async send(request: RegistryRequest): Promise<HttpResponse> {
    if (request.headers?.Authorization !== undefined) return this.#sendOnce(request);
    const { host } = new URL(request.url);
    const scopes = cleanScopes(request.scopes ?? []);
    const authorization = this.#getAuthorization(host, scopes);
    const response = await this.#sendOnce(request, authorization);
    if (response.statusCode !== 401 || !isSameOrigin(new URL(request.url), new URL(response.request.url))) return response;

    const challenge = parseChallenge(String(response.headers["www-authenticate"] ?? ""));
    if (challenge === undefined) return response;
    const { scheme, parameters } = challenge;
    const tokenScopes = scheme === "Basic" ? [] : parameters.scope ? cleanScopes([...scopes, ...parameters.scope.split(" ")]) : scopes;
    const knownAuthorization = scheme === "Bearer" ? this.#getAuthorization(host, tokenScopes, scheme) : undefined;
    if (knownAuthorization !== undefined && knownAuthorization !== authorization) {
      const retried = await this.#sendOnce(request, knownAuthorization);
      if (retried.statusCode !== 401) return retried;
    }

    let token: string;
    try {
      const credential = await this.#findCredential(host, scheme);
      token = scheme === "Basic" ? createBasicToken(credential) : await this.#createBearerToken(new URL(request.url), parameters, tokenScopes, credential);
    } catch (error) {
      throw new Error(`${describeRequest(response)}: ${errorMessage(error)}`, { cause: error });
    }
    const login = this.#logins.get(host);
    const tokens = login?.scheme === scheme ? login.tokens : new Map<string, string>();
    this.#logins.set(host, { scheme, tokens: tokens.set(tokenScopes.join(" "), token) });
    return this.#sendOnce(request, `${scheme} ${token}`);
  }

  #getAuthorization(host: string, scopes: readonly string[], scheme = this.#logins.get(host)?.scheme): string | undefined {
    const login = this.#logins.get(host);
    const token = login?.scheme === scheme ? login?.tokens.get(scheme === "Basic" ? "" : scopes.join(" ")) : undefined;
    return token === undefined ? undefined : `${scheme} ${token}`;
  }

  async #sendOnce({ maxBytes = maxMetadataBytes, scopes: _scopes, ...request }: RegistryRequest, authorization?: string): Promise<HttpResponse> {
    this.#dispatcher ??= createDispatcher(this.#options.tls);
    const { timeoutMs } = this.#options;
    return sendHttpRequest({
      ...request,
      headers: { ...request.headers, ...(authorization === undefined ? {} : { Authorization: authorization }), "User-Agent": helmUserAgent },
    }, {
      dispatcher: await this.#dispatcher,
      maxBytes,
      retries: true,
      mayKeepCredentials: isSameOrigin,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  async #findCredential(host: string, scheme: Scheme): Promise<RegistryCredential> {
    try {
      return await this.#options.findCredential(host);
    } catch (error) {
      throw scheme === "Basic" ? new Error(`failed to resolve credential: ${errorMessage(error)}`, { cause: error }) : error;
    }
  }

  async #createBearerToken(
    registryUrl: URL,
    { realm = "", service = "" }: Readonly<Record<string, string>>,
    scopes: readonly string[],
    credential: RegistryCredential,
  ): Promise<string> {
    checkRealm(realm, registryUrl);
    if (credential.accessToken !== "") return credential.accessToken;
    const usesOAuth2 = credential.refreshToken !== "" || this.prefersOAuth2 && !isEmptyCredential(credential);
    const response = await this.#sendOnce(usesOAuth2
      ? createOAuth2Request(realm, service, scopes, credential)
      : createTokenRequest(realm, service, scopes, credential));
    if (response.statusCode !== 200) throw createResponseError(response);
    const { token = "", access_token: accessToken = "" } = decodeResponse(response, tokenType) as Partial<Record<string, string>>;
    const result = accessToken || (usesOAuth2 ? "" : token);
    if (result === "") throw new Error(`${describeRequest(response)}: empty token returned`);
    return result;
  }
}

const tokenType: GoStructType = { kind: "struct", name: "", type: String.raw`struct { Token string "json:\"token\""; AccessToken string "json:\"access_token\"" }`, fields: { token: goString, access_token: goString } };

function createBasicToken(credential: RegistryCredential): string {
  const { username, password } = credential;
  if (isEmptyCredential(credential)) throw new Error("basic credential not found");
  if (username === "" || password === "") throw new Error("missing username or password for basic auth");
  return Buffer.from(`${username}:${password}`).toString("base64");
}

function createTokenRequest(realm: string, service: string, scopes: readonly string[], { username, password }: RegistryCredential): RegistryRequest {
  const url = new URL(realm);
  for (const scope of scopes) url.searchParams.append("scope", scope);
  if (service !== "") url.searchParams.set("service", service);
  const hasLogin = username !== "" || password !== "";
  return { url: url.href, headers: hasLogin ? { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` } : {} };
}

function createOAuth2Request(realm: string, service: string, scopes: readonly string[], credential: RegistryCredential): RegistryRequest {
  const { username, password, refreshToken } = credential;
  if (refreshToken === "" && (username === "" || password === "")) throw new Error("missing username or password for bearer auth");
  const form = new URLSearchParams({
    client_id: clientId,
    ...(refreshToken === "" ? { grant_type: "password", password } : { grant_type: "refresh_token", refresh_token: refreshToken }),
    ...(scopes.length === 0 ? {} : { scope: scopes.join(" ") }),
    service,
    ...(refreshToken === "" ? { username } : {}),
  });
  return { url: realm, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() };
}

const privateAddresses = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 32], ["10.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 24]] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff02::", 16], ["ff12::", 16]] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv6");
}

/** A registry must not make Helm send credentials unencrypted or call servers in the user's network. */
function checkRealm(realm: string, registryUrl: URL): void {
  let scheme: string;
  try {
    ({ scheme } = parseGoUrl(realm));
  } catch (error) {
    throw new Error(`failed to parse bearer realm ${quoteGoString(realm)}: ${errorMessage(error)}`, { cause: error });
  }
  if (scheme === "http" && registryUrl.protocol === "https:") throw new Error(`bearer realm ${quoteGoString(realm)} uses http but registry was contacted over https`);
  if (scheme !== "http" && scheme !== "https" || !URL.canParse(realm)) throw new Error(`bearer realm ${quoteGoString(realm)} uses unsupported scheme ${quoteGoString(scheme)}`);
  const { hostname } = new URL(realm);
  const address = hostname.replace(/^\[|\]$/gu, "");
  const family = isIP(address);
  if (family !== 0 && hostname !== registryUrl.hostname && privateAddresses.check(address, family === 4 ? "ipv4" : "ipv6")) {
    throw new Error(`bearer realm host ${quoteGoString(address)} is a loopback, link-local, private, or unspecified address`);
  }
}

/** Reads a WWW-Authenticate header. Returns undefined for a scheme that Helm does not know. */
export function parseChallenge(header: string): Challenge | undefined {
  const [name = ""] = /^[\w!#$%&'*+.^`|~-]*/u.exec(header) ?? [];
  if (/^basic$/iu.test(name)) return { scheme: "Basic", parameters: {} };
  if (!/^bearer$/iu.test(name)) return undefined;
  const parameters: Record<string, string> = {};
  const parameter = /[ \t]*([\w!#$%&'*+.^`|~-]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([\w!#$%&'*+.^`|~-]+))[ \t]*(,|)/uy;
  parameter.lastIndex = name.length;
  for (let match = parameter.exec(header); match; match = parameter.exec(header)) {
    parameters[match[1] ?? ""] = match[3] ?? (match[2] ?? "").replaceAll(/\\(.)/gu, "$1");
    if (match[4] === "") break;
  }
  return { scheme: "Bearer", parameters };
}

/** Joins scopes for the same resource, and sorts scopes and actions. */
export function cleanScopes(scopes: readonly string[]): readonly string[] {
  const others: string[] = [];
  const resources = new Map<string, Set<string>>();
  for (const scope of scopes) {
    const end = scope.lastIndexOf(":");
    if (end < 0 || scopes.length > 1 && end === scope.indexOf(":")) {
      others.push(scope);
      continue;
    }
    const resource = scope.slice(0, end);
    const actions = resources.get(resource) ?? new Set();
    for (const action of scope.slice(end + 1).split(",")) if (action !== "") actions.add(action);
    resources.set(resource, actions);
  }
  const joined = [...resources].filter(([, actions]) => actions.size > 0)
    .map(([resource, actions]) => `${resource}:${actions.has("*") ? "*" : [...actions].sort().join(",")}`);
  return [...others, ...joined].sort();
}

export function isSameOrigin(left: URL, right: URL): boolean {
  return left.origin === right.origin;
}

/** Decodes the JSON at the start of a response. */
export function decodeResponse(response: HttpResponse, type: GoStructType): unknown {
  try {
    return decodeJsonValue(parseGoJsonPrefix(response.body), type) ?? {};
  } catch (error) {
    throw new Error(`${describeRequest(response)}: failed to decode response: ${errorMessage(error)}`, { cause: error });
  }
}

export function describeRequest({ request }: Pick<HttpResponse, "request">): string {
  return `${request.method} ${quoteGoString(request.url)}`;
}

const errorsType: GoStructType = {
  kind: "struct",
  name: "",
  type: String.raw`struct { Errors errcode.Errors "json:\"errors\"" }`,
  fields: {
    errors: {
      kind: "list",
      name: "errcode.Errors",
      element: { kind: "struct", name: "Error", type: "errcode.Error", fields: { code: goString, message: goString, detail: goAny } },
    },
  },
};

interface RegistryErrorDetail {
  readonly code?: string;
  readonly message?: string;
  readonly detail?: unknown;
}

/** Describes a response that is not the wanted one, with the reasons that the registry gives. */
export function createResponseError(response: HttpResponse): Error {
  let errors: readonly (RegistryErrorDetail | null)[] = [];
  try {
    ({ errors = [] } = decodeResponse({ ...response, body: response.body.subarray(0, maxErrorBytes) }, errorsType) as { errors?: typeof errors });
  } catch {
    // Not every server answers with JSON.
  }
  const reasons = errors.map((error) => {
    const { code = "", message = "", detail } = error ?? {};
    const reason = code.replaceAll("_", " ").toLowerCase();
    if (message === "") return reason;
    return `${reason}: ${message}${detail === undefined || detail === null ? "" : `: ${formatGoValue(detail)}`}`;
  });
  const reason = reasons.length === 0 ? statusTexts[response.statusCode] ?? STATUS_CODES[response.statusCode] ?? "" : reasons.join("; ");
  return new Error(`${describeRequest(response)}: response status code ${response.statusCode}: ${reason}`);
}
