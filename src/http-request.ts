import { setTimeout as sleep } from "node:timers/promises";
import type { IncomingHttpHeaders } from "node:http";
import type { Dispatcher } from "undici";
import { describeRequestFailure } from "./network-errors.js";
import { readBoundedResponseBody } from "./response-body.js";
import type { TlsOptions } from "./tls-options.js";

export interface HttpRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | Buffer;
}

export interface HttpRequestOptions {
  readonly dispatcher: Dispatcher;
  readonly maxBytes: number;
  /** The most time for the request and its redirects. Without it there is no limit. */
  readonly timeoutMs?: number;
  /** Tries again when the server is busy or broken. */
  readonly retries?: boolean;
  /** Decides whether the Authorization header may follow a redirect. */
  readonly mayKeepCredentials: (from: URL, to: URL) => boolean;
}

export interface HttpResponse {
  readonly statusCode: number;
  readonly statusMessage: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  /** The request that was answered, which differs from the first one after a redirect. */
  readonly request: Required<Pick<HttpRequest, "url" | "method" | "headers">>;
}

const maxRedirects = 10;
const maxRetries = 5;
const longestTimeout = 2_147_483_647;
const contentHeader = /^content-/iu;
const headersTimeout = "context deadline exceeded (Client.Timeout exceeded while awaiting headers)";
const bodyTimeout = "context deadline exceeded (Client.Timeout or context cancellation while reading body)";

/** Creates a connection pool that uses the proxy of the environment. */
export async function createDispatcher(tls: TlsOptions | undefined): Promise<Dispatcher> {
  const { EnvHttpProxyAgent } = await import("undici");
  return new EnvHttpProxyAgent({ connectTimeout: 0, ...(tls === undefined ? {} : { requestTls: tls }) });
}

/** Sends a request and follows redirects like Go's HTTP client, whose texts the errors use. */
export async function sendHttpRequest(firstRequest: HttpRequest, options: HttpRequestOptions): Promise<HttpResponse> {
  const { timeoutMs = 0, mayKeepCredentials } = options;
  const signal = timeoutMs > 0 ? AbortSignal.timeout(Math.min(timeoutMs, longestTimeout)) : undefined;
  const firstMethod = firstRequest.method ?? "GET";
  const fail = (url: string, error: unknown): Error => new Error(describeRequestFailure(firstMethod, url, error), { cause: error });

  let request: HttpRequest & { readonly method: string } = { ...firstRequest, method: firstMethod };
  for (let redirects = 0; ; redirects += 1) {
    const response = await sendWithRetries(request, options, signal, fail);
    const { location } = response.headers;
    if (![301, 302, 303, 307, 308].includes(response.statusCode) || typeof location !== "string" || location === "") return response;

    const from = new URL(request.url);
    const to = new URL(location, from);
    if (redirects + 1 >= maxRedirects) throw fail(location, new Error(`stopped after ${maxRedirects} redirects`));
    if (to.protocol !== "http:" && to.protocol !== "https:") throw fail(to.href, new Error(`unsupported protocol scheme ${JSON.stringify(to.protocol.slice(0, -1))}`));
    const { Authorization, Referer: _referer, ...headers } = request.headers;
    const keepsBody = response.statusCode >= 307;
    request = {
      url: to.href,
      method: keepsBody || request.method === "HEAD" ? request.method : "GET",
      headers: {
        ...(keepsBody ? headers : Object.fromEntries(Object.entries(headers).filter(([name]) => !contentHeader.test(name)))),
        ...(Authorization !== undefined && mayKeepCredentials(from, to) ? { Authorization } : {}),
        ...getReferer(from, to),
      },
      ...(keepsBody && request.body !== undefined ? { body: request.body } : {}),
    };
  }
}

async function sendWithRetries(
  request: HttpRequest & { readonly method: string },
  { dispatcher, maxBytes, retries = false }: HttpRequestOptions,
  signal: AbortSignal | undefined,
  fail: (url: string, error: unknown) => Error,
): Promise<HttpResponse> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await sendOnce(request, dispatcher, maxBytes, signal, fail);
    if (!retries || attempt >= maxRetries || !isTemporary(response.statusCode)) return response;
    try {
      await sleep(getRetryDelay(attempt, response), undefined, signal === undefined ? {} : { signal });
    } catch (error) {
      throw signal?.aborted ? fail(request.url, new Error(headersTimeout)) : error;
    }
  }
}

async function sendOnce(
  { url, method, headers, body }: HttpRequest & { readonly method: string },
  dispatcher: Dispatcher,
  maxBytes: number,
  signal: AbortSignal | undefined,
  fail: (url: string, error: unknown) => Error,
): Promise<HttpResponse> {
  const { request } = await import("undici");
  let response: Dispatcher.ResponseData;
  try {
    response = await request(url, {
      method: method as Dispatcher.HttpMethod,
      headers,
      dispatcher,
      headersTimeout: 0,
      bodyTimeout: 0,
      ...(body === undefined ? {} : { body }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    throw fail(url, signal?.aborted ? new Error(headersTimeout) : error);
  }
  const { statusCode, statusText } = response;
  const declaredSize = method === "HEAD" ? undefined : getContentLength(response);
  let limitError: Error | undefined;
  try {
    const content = await readBoundedResponseBody(response.body, {
      maxBytes,
      ...(declaredSize === undefined ? {} : { declaredSize }),
      temporaryDirectoryPrefix: "helm-download-",
      createLimitError: () => limitError = new Error(`response body from ${url} exceeds maximum allowed size of ${maxBytes} bytes`),
      onLimitExceeded: () => response.body.destroy(),
    });
    return { statusCode, statusMessage: statusText, headers: response.headers, body: content, request: { url, method, headers } };
  } catch (error) {
    if (error === limitError) throw error;
    throw new Error(signal?.aborted ? bodyTimeout : "unexpected EOF", { cause: error });
  }
}

export function getContentLength({ headers }: Pick<HttpResponse, "headers">): number | undefined {
  const text = headers["content-length"];
  return typeof text === "string" && /^\d+$/u.test(text) ? Number(text) : undefined;
}

function isTemporary(statusCode: number): boolean {
  return statusCode >= 500 || statusCode === 408 || statusCode === 429;
}

/** Waits longer after each attempt, for at most three seconds. */
function getRetryDelay(attempt: number, { statusCode, headers }: HttpResponse): number {
  const requestedDelay = statusCode === 429 ? Number(headers["retry-after"]) * 1000 : 0;
  const delay = requestedDelay > 0 ? requestedDelay : 250 * 2 ** attempt * (0.9 + Math.random() * 0.2);
  return Math.min(delay, 3000);
}

function getReferer(from: URL, to: URL): { readonly Referer?: string } {
  if (from.protocol === "https:" && to.protocol === "http:") return {};
  const referer = new URL(from);
  referer.username = "";
  referer.password = "";
  return { Referer: referer.href };
}
