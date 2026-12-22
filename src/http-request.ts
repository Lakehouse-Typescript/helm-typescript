import { STATUS_CODES, type IncomingHttpHeaders } from "node:http";
import { EnvHttpProxyAgent, request } from "undici";
import { readBoundedResponseBody } from "./response-body.js";

interface BoundedHttpRequestOptions {
  readonly headers: Record<string, string>;
  readonly method?: string;
  readonly body?: string | Buffer;
  readonly signal?: AbortSignal;
  readonly tls?: { readonly ca?: Buffer; readonly cert?: Buffer; readonly key?: Buffer; readonly rejectUnauthorized?: boolean };
  readonly maxBytes: number;
  readonly temporaryDirectoryPrefix: string;
}

export async function requestBounded(url: string, options: BoundedHttpRequestOptions): Promise<{
  readonly statusCode: number;
  readonly statusMessage: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}> {
  const dispatcher = new EnvHttpProxyAgent(options.tls === undefined ? {} : { requestTls: options.tls });
  try {
    const response = await request(url, {
      method: options.method ?? "GET",
      headers: options.headers,
      dispatcher,
      headersTimeout: 0,
      bodyTimeout: 0,
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const declaredSize = Number(response.headers["content-length"]);
    const hasBody = options.method !== "HEAD" && ![204, 205, 304].includes(response.statusCode);
    const body = await readBoundedResponseBody(response.body, {
      maxBytes: options.maxBytes,
      ...(hasBody && Number.isSafeInteger(declaredSize) ? { declaredSize } : {}),
      temporaryDirectoryPrefix: options.temporaryDirectoryPrefix,
      createLimitError: () => new Error(`response body exceeds the maximum size of ${options.maxBytes} bytes`),
      onLimitExceeded: () => response.body.destroy(),
    });
    return { statusCode: response.statusCode, statusMessage: STATUS_CODES[response.statusCode] ?? "", headers: response.headers, body };
  } finally {
    await dispatcher.close();
  }
}
