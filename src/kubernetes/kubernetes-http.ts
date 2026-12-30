import { X509Certificate } from "node:crypto";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { Dispatcher } from "undici";
import { KubernetesApiError, type KubernetesStatus } from "../error-definitions.js";
import { errorMessage, readFile } from "../compat/go-errors.js";
import { parseGoFloat } from "../compat/go-float.js";
import { joinGoPath } from "../compat/go-path.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatGoUrl, parseGoUrl, type GoUrl } from "../compat/encoding/go-url.js";
import { helmUserAgent } from "../helm-build-info.js";
import { loadKubernetesConnection, type KubernetesConnection, type KubernetesConnectionOptions } from "./kubernetes-config.js";
import { createCredentialSource, type KubernetesCredentials, type KubernetesCredentialSource } from "./kubernetes-credentials.js";
import { parseKubernetesJson } from "./kubernetes-json.js";
import { KubernetesRequestRateLimiter, type KubernetesRateLimiterOptions } from "./kubernetes-rate-limiter.js";
import { describeRequestFailure, formatRequestFailure } from "../network/network-errors.js";
import { isRecord } from "../record.js";
import { checkKeyPair } from "../network/tls-options.js";

/*
 * Sends requests to a Kubernetes API server like client-go does: with its retries, its handling of
 * credentials and its error texts.
 */

/** Settings for the connection to a cluster and the pace of requests. */
export interface KubernetesClientOptions extends KubernetesConnectionOptions, KubernetesRateLimiterOptions {
  readonly signal?: AbortSignal;
}

export interface KubernetesRequest {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: unknown;
  readonly contentType?: string;
  readonly accept?: string;
  /** The object of the request, which error texts mention when the server's answer has no text of its own. */
  readonly target?: { readonly resource: string; readonly name?: string };
  /** Describes a refusal by its status code alone, like Kubernetes clients do for some requests. */
  readonly ignoresErrorText?: boolean;
  readonly signal?: AbortSignal;
}

export interface KubernetesResponse {
  readonly statusCode: number;
  readonly contentType: string;
  readonly body: unknown;
}

export const isNotFound = (error: unknown): boolean => hasReason(error, "NotFound", 404);
export const isConflict = (error: unknown): boolean => hasReason(error, "Conflict", 409);
export const isAlreadyExists = (error: unknown): boolean => findApiError(error)?.reason === "AlreadyExists";
export const isForbidden = (error: unknown): boolean => hasReason(error, "Forbidden", 403);

const knownReasons = new Set([
  "Unauthorized", "Forbidden", "NotFound", "AlreadyExists", "Conflict", "Gone", "Invalid", "ServerTimeout", "StoreReadError", "Timeout", "TooManyRequests",
  "BadRequest", "MethodNotAllowed", "NotAcceptable", "RequestEntityTooLarge", "UnsupportedMediaType", "InternalError", "Expired", "ServiceUnavailable",
]);

/** The status code only counts when the server gave no reason that Kubernetes knows. */
function hasReason(error: unknown, reason: string, code: number): boolean {
  const answer = findApiError(error);
  return answer !== undefined && (answer.reason === reason || answer.code === code && !knownReasons.has(answer.reason));
}

/** Finds the answer of the server that caused an error. */
export function findApiError(error: unknown): KubernetesApiError | undefined {
  for (let current = error; current instanceof Error; current = current.cause) if (current instanceof KubernetesApiError) return current;
  return undefined;
}

const maxRetries = 10;
const maxErrorTextBytes = 2048;
const unpack = promisify(gunzip);

const clients = new Map<string, KubernetesClient>();
const maxClients = 16;

/** Returns a client for the selected cluster. Calls with the same settings share its connections and its login. */
export function getKubernetesClient(options: KubernetesClientOptions = {}): KubernetesClient {
  const connection = loadKubernetesConnection(options);
  const qps = options.qps ?? readNumber(process.env.HELM_QPS, parseGoFloat, 0);
  const burstLimit = options.burstLimit ?? readNumber(process.env.HELM_BURST_LIMIT, (text) => /^[+-]?\d+$/u.test(text) ? Number(text) : undefined, 100);
  const key = JSON.stringify([connection, process.env.HTTP_PROXY, process.env.HTTPS_PROXY, process.env.NO_PROXY, qps, burstLimit]);
  const known = clients.get(key);
  if (known !== undefined) return known;
  const client = new KubernetesClient(connection, new KubernetesRequestRateLimiter({ qps, burstLimit }));
  clients.set(key, client);
  const [oldest] = clients;
  if (clients.size > maxClients && oldest !== undefined) {
    clients.delete(oldest[0]);
    void oldest[1].close();
  }
  return client;
}

function readNumber(text: string | undefined, parse: (text: string) => number | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  try {
    return parse(text) ?? fallback;
  } catch {
    return fallback;
  }
}

export class KubernetesClient {
  private readonly base: GoUrl;
  private readonly dispatchers = new Map<string, Promise<Dispatcher>>();
  private access: Promise<Access> | undefined;

  constructor(readonly connection: KubernetesConnection, private readonly rateLimiter: KubernetesRequestRateLimiter) {
    this.base = parseServerUrl(connection);
  }

  /** Sends a request and reads the JSON answer. Throws a KubernetesApiError when the server refuses it. */
  async request(request: KubernetesRequest): Promise<KubernetesResponse> {
    const response = await this.send(request);
    const body = await readBody(response);
    const contentType = getHeader(response, "content-type");
    const isJson = contentType === "" || /^application\/(?:[\w.-]+\+)?json\b/iu.test(contentType);
    printWarnings(response);
    if (response.statusCode < 200 || response.statusCode > 206) throw createApiError(request, response.statusCode, contentType, body, isJson);
    if (!isJson) return { statusCode: response.statusCode, contentType, body: body.toString("utf8") };
    const content = body.length === 0 ? undefined : parseKubernetesJson(body.toString("utf8"));
    if (isRecord(content) && content.kind === "Status" && content.status === "Failure") throw new KubernetesApiError(readStatus(content));
    return { statusCode: response.statusCode, contentType, body: content };
  }

  /** Sends a request whose answer arrives in parts, such as a watch or the logs of a pod. */
  async stream(request: KubernetesRequest): Promise<Readable> {
    const response = await this.send(request);
    printWarnings(response);
    if (response.statusCode >= 200 && response.statusCode <= 299) return response.body;
    const contentType = getHeader(response, "content-type");
    throw createApiError(request, response.statusCode, contentType, await readBody(response), /json/iu.test(contentType));
  }

  async close(): Promise<void> {
    await Promise.all([...this.dispatchers.values()].map(async (dispatcher) => (await dispatcher).close()));
  }

  private async send(request: KubernetesRequest): Promise<Dispatcher.ResponseData> {
    const { method = "GET", signal } = request;
    const url = this.getUrl(request);
    const access = await this.getAccess();
    let earlierError: Error | undefined;
    for (let attempt = 0; ; attempt += 1) {
      await this.rateLimiter.wait(signal);
      let response: Dispatcher.ResponseData;
      try {
        response = await this.sendOnce(request, method, url, access);
      } catch (error) {
        signal?.throwIfAborted();
        const failure = new Error(error instanceof LoginError ? formatRequestFailure(method, url, error.message) : describeRequestFailure(method, url, error), { cause: error });
        if (method !== "GET" || attempt >= maxRetries || !isBrokenConnection(error)) throw addEarlierError(failure, earlierError);
        earlierError = failure;
        await sleep(1000, undefined, signal === undefined ? {} : { signal });
        continue;
      }
      const delay = /^[+-]?\d+$/u.exec(getHeader(response, "retry-after"));
      if (delay === null || attempt >= maxRetries || (response.statusCode !== 429 && response.statusCode < 500)) return response;
      await response.body.dump();
      await sleep(Math.max(0, Number(delay[0])) * 1000, undefined, signal === undefined ? {} : { signal });
    }
  }

  private async sendOnce(request: KubernetesRequest, method: string, url: string, { tls, login }: Access): Promise<Dispatcher.ResponseData> {
    const { body, contentType = "application/json", accept = "application/json", signal } = request;
    let credentials: KubernetesCredentials;
    try {
      credentials = await login.get();
    } catch (error) {
      throw new LoginError(this.connection.exec === undefined ? errorMessage(error) : `getting credentials: ${errorMessage(error)}`, { cause: error });
    }
    const content = body === undefined ? undefined : typeof body === "string" ? body : encodeBody(body);
    const [dispatcher, { request: send }] = await Promise.all([this.getDispatcher(tls, credentials), import("undici")]);
    for (let attempt = 0; ; attempt += 1) {
      const response = await send(url, {
        method: method as Dispatcher.HttpMethod,
        headers: {
          accept,
          "user-agent": helmUserAgent,
          ...(this.connection.disableCompression ? {} : { "accept-encoding": "gzip" }),
          ...(content === undefined ? {} : { "content-type": contentType }),
          ...this.getAuthorization(credentials),
          ...this.getImpersonation(),
        },
        dispatcher,
        headersTimeout: 0,
        bodyTimeout: 0,
        ...(content === undefined ? {} : { body: content }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (response.statusCode === 401) await login.renew?.(credentials).catch(() => undefined);
      if (response.statusCode < 500 || getHeader(response, "content-type") !== "application/json") return response;
      const text = await readBody(response);
      const answer = { ...response, body: createBody(text) };
      if (attempt > 0 || !isElectionProblem(text)) return answer;
    }
  }

  private getUrl({ path, query = {} }: KubernetesRequest): string {
    const parameters = Object.entries(query).filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined);
    parameters.sort(([left], [right]) => left < right ? -1 : 1);
    return formatGoUrl({
      ...this.base,
      path: joinGoPath("/", this.base.path, path),
      rawPath: "",
      rawQuery: new URLSearchParams(parameters.map(([name, value]) => [name, String(value)])).toString(),
    });
  }

  private getAuthorization({ token }: KubernetesCredentials): Readonly<Record<string, string>> {
    const { username, password } = this.connection;
    if (token !== undefined) return { authorization: `Bearer ${token}` };
    if (username === "" && password === "") return {};
    return { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
  }

  private getImpersonation(): Readonly<Record<string, string | string[]>> {
    const { user, uid, groups, extra } = this.connection.impersonation;
    if (user === "") return {};
    return {
      "Impersonate-User": user,
      ...(uid === "" ? {} : { "Impersonate-Uid": uid }),
      ...(groups.length === 0 ? {} : { "Impersonate-Group": [...groups] }),
      ...Object.fromEntries(Object.entries(extra).map(([name, values]) => [`Impersonate-Extra-${escapeHeaderName(name)}`, [...values]])),
    };
  }

  private getDispatcher(tls: LoadedTls, { certificate }: KubernetesCredentials): Promise<Dispatcher> {
    const key = certificate?.cert ?? "";
    let dispatcher = this.dispatchers.get(key);
    if (dispatcher === undefined) {
      dispatcher = this.createDispatcher({ ...tls, ...certificate });
      this.dispatchers.set(key, dispatcher);
    }
    return dispatcher;
  }

  private async createDispatcher(tls: object): Promise<Dispatcher> {
    const { proxyUrl } = this.connection;
    const { EnvHttpProxyAgent, ProxyAgent } = await import("undici");
    const options = { connectTimeout: 30_000, requestTls: { timeout: 30_000, ...tls } };
    return proxyUrl === "" ? new EnvHttpProxyAgent(options) : new ProxyAgent({ ...options, uri: proxyUrl });
  }

  /** Loads the certificates and finds out how to log in, once for all requests. Settings that can't work fail here. */
  private getAccess(): Promise<Access> {
    return this.access ??= this.loadAccess().catch((error: unknown) => {
      this.access = undefined;
      throw error;
    });
  }

  private async loadAccess(): Promise<Access> {
    const tls = await loadTlsSettings(this.connection);
    return { tls, login: await createCredentialSource(this.connection, tls.ca ?? Buffer.alloc(0)) };
  }
}

interface Access {
  readonly tls: LoadedTls;
  readonly login: KubernetesCredentialSource;
}

/** No credentials could be fetched for a request. */
class LoginError extends Error {}

interface LoadedTls {
  readonly ca?: Buffer;
  readonly cert?: Buffer;
  readonly key?: Buffer;
  readonly servername?: string;
  readonly rejectUnauthorized: boolean;
}

async function loadTlsSettings({ tls }: KubernetesConnection): Promise<LoadedTls> {
  const { caFile, caData, certFile, certData, keyFile, keyData, serverName, insecure } = tls;
  if (insecure && (caFile !== "" || caData.length > 0)) throw new Error("specifying a root certificates file with the insecure flag is not allowed");
  const load = async (data: Buffer, file: string): Promise<Buffer | undefined> => {
    if (data.length > 0) return data;
    try {
      return file === "" ? undefined : await readFile(file);
    } catch (error) {
      throw new Error(errorMessage(error), { cause: error });
    }
  };
  const ca = await load(caData, caFile);
  const cert = await load(certData, certFile);
  const key = await load(keyData, keyFile);
  if (ca !== undefined && ca.length > 0) checkCertificateAuthority(ca);
  if (cert !== undefined) checkKeyPair(cert, key ?? Buffer.alloc(0));
  return {
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined || key === undefined ? {} : { cert, key }),
    ...(serverName === "" ? {} : { servername: serverName }),
    rejectUnauthorized: !insecure,
  };
}

function checkCertificateAuthority(ca: Buffer): void {
  const blocks = ca.toString("latin1").match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu);
  if (blocks === null) throw new Error("unable to load root certificates: unable to parse bytes as PEM block");
  let problem: unknown;
  for (const block of blocks) {
    try {
      new X509Certificate(block);
      return;
    } catch (error) {
      problem ??= error;
    }
  }
  throw new Error(`unable to load root certificates: failed to parse certificate: ${errorMessage(problem)}`, { cause: problem });
}

function parseServerUrl({ server, tls }: KubernetesConnection): GoUrl {
  const host = server || "localhost";
  try {
    const url = parseGoUrl(host);
    if (url.scheme !== "" && url.host !== "") return url;
  } catch {
    // The address may still be a host with a port.
  }
  const usesTls = tls.insecure || [tls.caFile, tls.certFile].some((file) => file !== "") || [tls.caData, tls.certData].some((data) => data.length > 0);
  const url = parseGoUrl(`${usesTls ? "https" : "http"}://${host}`);
  if (url.path !== "" && url.path !== "/") throw new Error(`host must be a URL or a host:port pair: ${quoteGoString(host)}`);
  return url;
}

function encodeBody(body: unknown): string {
  const { rawJSON } = JSON as unknown as { readonly rawJSON: (text: string) => unknown };
  return JSON.stringify(body, (_key, value: unknown) => typeof value === "bigint" ? rawJSON(value.toString()) : value);
}

async function readBody(response: Dispatcher.ResponseData): Promise<Buffer> {
  const bytes = Buffer.from(await response.body.arrayBuffer());
  return getHeader(response, "content-encoding") === "gzip" && bytes.length > 0 ? unpack(bytes) : bytes;
}

/** Stands in for the body of a response that has been read already. */
function createBody(bytes: Buffer): Dispatcher.ResponseData["body"] {
  const { buffer, byteOffset, length } = bytes;
  return { arrayBuffer: async () => buffer.slice(byteOffset, byteOffset + length), dump: async () => undefined } as unknown as Dispatcher.ResponseData["body"];
}

function getHeader({ headers }: Pick<Dispatcher.ResponseData, "headers">, name: string): string {
  const value = headers[name];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function escapeHeaderName(name: string): string {
  return [...Buffer.from(name)].map((byte) => {
    const character = String.fromCharCode(byte);
    return /[\w!#$&'*+.^`|~-]/u.test(character) ? character : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

function isBrokenConnection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as NodeJS.ErrnoException;
  return code === "ECONNRESET" || code === "UND_ERR_SOCKET" || code === "EPIPE";
}

function addEarlierError(error: Error, earlier: Error | undefined): Error {
  if (earlier === undefined || earlier.message === error.message) return error;
  const detail = /^\w+ "[^"]*": (.*)$/su.exec(earlier.message)?.[1] ?? earlier.message;
  return new Error(`${error.message} - error from a previous attempt: ${detail}`, { cause: error });
}

/** The database of a cluster refuses requests for a moment while it picks a new leader. */
function isElectionProblem(body: Buffer): boolean {
  try {
    const { code, message } = JSON.parse(body.toString("utf8")) as { readonly code?: number; readonly message?: string };
    return (code ?? 0) >= 500 && /(?:etcdserver: leader changed|raft proposal dropped)$/u.test(message ?? "");
  } catch {
    return false;
  }
}

// Errors

function createApiError(request: KubernetesRequest, statusCode: number, contentType: string, body: Buffer, isJson: boolean): KubernetesApiError {
  if (isJson && body.length > 0 && !request.ignoresErrorText) {
    try {
      const content = parseKubernetesJson(body.toString("utf8"));
      if (isRecord(content) && content.kind === "Status" && content.status === "Failure") return new KubernetesApiError(readStatus(content));
    } catch {
      // The status code has to do.
    }
  }
  const isText = contentType === "" || /^text\//iu.test(contentType);
  const text = isText ? body.subarray(0, maxErrorTextBytes).toString("utf8").trim() : "unknown";
  return new KubernetesApiError(describeStatusCode(request, statusCode, text));
}

function readStatus(content: Readonly<Record<string, unknown>>): KubernetesStatus {
  const { message, reason, code, details } = content;
  return {
    message: typeof message === "string" ? message : "",
    reason: typeof reason === "string" ? reason : "",
    code: typeof code === "number" ? code : 0,
    ...(details === undefined ? {} : { details }),
  };
}

function describeStatusCode({ method = "GET", target }: KubernetesRequest, code: number, text: string): KubernetesStatus {
  const [reason, message] = ((): readonly [string, string] => {
    switch (code) {
      case 400: return ["BadRequest", "the server rejected our request for an unknown reason"];
      case 401: return ["Unauthorized", "the server has asked for the client to provide credentials"];
      case 403: return ["Forbidden", text];
      case 404: return ["NotFound", "the server could not find the requested resource"];
      case 405: return ["MethodNotAllowed", "the server does not allow this method on the requested resource"];
      case 406: return ["NotAcceptable", text === "" || text === "unknown" ? "the server was unable to respond with a content type that the client supports" : text];
      case 409: return [method === "POST" ? "AlreadyExists" : "Conflict", "the server reported a conflict"];
      case 415: return ["UnsupportedMediaType", text];
      case 422: return ["Invalid", "the server rejected our request due to an error in our request"];
      case 429: return ["TooManyRequests", "the server has received too many requests and has asked us to try again later"];
      case 503: return ["ServiceUnavailable", "the server is currently unable to handle the request"];
      case 504: return ["Timeout", "the server was unable to return a response in the time allotted, but may still be processing the request"];
      default:
        if (code >= 500) return ["InternalError", `an error on the server (${quoteGoString(text)}) has prevented the request from succeeding`];
        return ["", `the server responded with the status code ${code} but did not return more information`];
    }
  })();
  const suffix = target === undefined ? "" : ` (${method.toLowerCase()} ${target.resource}${target.name ? ` ${target.name}` : ""})`;
  return { code, reason, message: message + suffix };
}

// Warnings

/** Prints the warnings that a server sends with its answer, for example about deprecated API versions. */
function printWarnings(response: Dispatcher.ResponseData): void {
  const { warning } = response.headers;
  for (const header of warning === undefined ? [] : [warning].flat()) {
    for (const [, code, quoted = ""] of header.matchAll(/(?:^|,)\s*([12]\d\d) \S+ "((?:[^"\\]|\\.)*)"(?: "[^"]*")?/gu)) {
      const text = quoted.replace(/\\(.)/gu, "$1");
      if (code === "299" && text !== "" && !/\p{Cc}/u.test(text)) process.stderr.write(`${formatLogHead(new Date())} warnings.go:107] ${quoteGoString(`Warning: ${text}`)}\n`);
    }
  }
}

/** The start of a line in the log format of Kubernetes: level, date, time and process. */
function formatLogHead(time: Date): string {
  const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
  const clock = [time.getHours(), time.getMinutes(), time.getSeconds()].map((value) => pad(value)).join(":");
  return `W${pad(time.getMonth() + 1)}${pad(time.getDate())} ${clock}.${pad(time.getMilliseconds() * 1000, 6)} ${String(process.pid).padStart(7)}`;
}
