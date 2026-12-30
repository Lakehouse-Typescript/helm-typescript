import { getServers } from "node:dns";
import { STATUS_CODES } from "node:http";
import { isIP, isIPv6 } from "node:net";
import type { PeerCertificate } from "node:tls";
import { errorMessage } from "../compat/go-errors.js";

const certificateProblems: Readonly<Record<string, string>> = {
  CERT_HAS_EXPIRED: "certificate has expired or is not yet valid",
  CERT_NOT_YET_VALID: "certificate has expired or is not yet valid",
  DEPTH_ZERO_SELF_SIGNED_CERT: "certificate signed by unknown authority",
  SELF_SIGNED_CERT_IN_CHAIN: "certificate signed by unknown authority",
  UNABLE_TO_GET_ISSUER_CERT: "certificate signed by unknown authority",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "certificate signed by unknown authority",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "certificate signed by unknown authority",
};

/** Go's texts for the messages with which a server ends a TLS connection. */
const tlsAlerts: Readonly<Record<string, string>> = {
  10: "unexpected message", 20: "bad record MAC", 22: "record overflow", 40: "handshake failure", 42: "bad certificate", 43: "unsupported certificate",
  44: "revoked certificate", 45: "expired certificate", 46: "unknown certificate", 47: "illegal parameter", 48: "unknown certificate authority", 49: "access denied",
  50: "error decoding message", 51: "error decrypting message", 70: "protocol version not supported", 71: "insufficient security level", 80: "internal error",
  86: "inappropriate fallback", 90: "user canceled", 100: "no renegotiation", 109: "missing extension", 110: "unsupported extension", 112: "unrecognized name",
  116: "certificate required", 120: "no application protocol",
};

/** The text that Go's HTTP client gives for a request without a response. */
export function describeRequestFailure(method: string, url: string, error: unknown): string {
  return formatRequestFailure(method, url, describeNetworkError(url, error));
}

export function formatRequestFailure(method: string, url: string, problem: string): string {
  return `${method.charAt(0)}${method.slice(1).toLowerCase()} "${hidePassword(url)}": ${problem}`;
}

function describeNetworkError(url: string, error: unknown): string {
  const scheme = /^([a-z][a-z\d+.-]*):/iu.exec(url)?.[1]?.toLowerCase() ?? "";
  if (scheme !== "" && scheme !== "http" && scheme !== "https") return `unsupported protocol scheme "${scheme}"`;
  const failure = findNetworkError(error);
  const text = describeConnectionProblem(failure);
  if (text === undefined) return errorMessage(error);
  return text.startsWith("dial ") && isAboutProxy(url, failure) ? `proxyconnect tcp: ${text}` : text;
}

/** A connection that fails goes to the proxy if it has another address than the request. */
function isAboutProxy(url: string, { address, port, hostname }: NetworkError): boolean {
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/gu, "");
  if (hostname !== undefined) return hostname !== host;
  return port !== undefined && port !== Number(target.port || (target.protocol === "https:" ? 443 : 80)) || address !== undefined && isIP(host) !== 0 && address !== host;
}

function describeConnectionProblem(failure: NetworkError): string | undefined {
  const { code, address, port, hostname, cert, host, message = "" } = failure;
  const target = hostname ?? address;
  if (code !== undefined && Object.hasOwn(certificateProblems, code)) return `tls: failed to verify certificate: x509: ${certificateProblems[code]}`;
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" && cert !== undefined && host !== undefined) return `tls: failed to verify certificate: x509: ${describeWrongName(cert, host)}`;
  const [, alert = ""] = /SSL alert number (\d+)/u.exec(message) ?? [];
  if (Object.hasOwn(tlsAlerts, alert)) return `remote error: tls: ${tlsAlerts[alert]}`;
  const [, proxyStatus = ""] = /^Proxy response \((\d+)\) !== 200/u.exec(message) ?? [];
  if (proxyStatus !== "") return STATUS_CODES[proxyStatus] ?? "unknown status code";
  if (address !== undefined && port !== undefined) {
    const dial = `dial tcp ${formatHostPort(address, port)}: `;
    if (code === "ECONNREFUSED") return `${dial}connect: connection refused`;
    if (code === "EHOSTUNREACH") return `${dial}connect: no route to host`;
    if (code === "ENETUNREACH") return `${dial}connect: network is unreachable`;
    if (code === "ETIMEDOUT") return `${dial}i/o timeout`;
  }
  if (target !== undefined && (code === "ENOTFOUND" || code === "EAI_AGAIN")) {
    const server = getServers()[0];
    const problem = code === "ENOTFOUND" ? "no such host" : "temporary failure in name resolution";
    return `dial tcp: lookup ${target}${server === undefined ? "" : ` on ${formatServer(server)}`}: ${problem}`;
  }
  if (code === "ECONNRESET") return "read: connection reset by peer";
  if (code === "UND_ERR_SOCKET") return "EOF";
  if (code === "ERR_SSL_WRONG_VERSION_NUMBER" || code === "ERR_SSL_PACKET_LENGTH_TOO_LONG") return "http: server gave HTTP response to HTTPS client";
  return undefined;
}

/** Says for which names a certificate is valid when the name of the server is not among them. */
function describeWrongName({ subject, subjectaltname = "" }: PeerCertificate, host: string): string {
  const list = (kind: string): string[] => [...subjectaltname.matchAll(new RegExp(`(?:^|, )${kind}:([^,]*)`, "gu"))].map(([, name = ""]) => name);
  if (subjectaltname === "" && String(subject.CN).toLowerCase() === host.toLowerCase()) return "certificate relies on legacy Common Name field, use SANs instead";
  const isAddress = isIP(host) !== 0;
  const names = list(isAddress ? "IP Address" : "DNS");
  if (isAddress && names.length === 0) return `cannot validate certificate for ${host} because it doesn't contain any IP SANs`;
  if (names.length === 0) return `certificate is not valid for any names, but wanted to match ${host}`;
  return `certificate is valid for ${names.join(", ")}, not ${host}`;
}

interface NetworkError {
  readonly code?: string;
  readonly address?: string;
  readonly port?: number;
  readonly hostname?: string;
  readonly message?: string;
  /** What the server showed, and the name that was expected. */
  readonly cert?: PeerCertificate;
  readonly host?: string;
}

/** Node reports a failure for several addresses as one error that holds the others. */
function findNetworkError(error: unknown): NetworkError {
  if (error instanceof AggregateError && error.errors.length > 0) return findNetworkError(error.errors[0]);
  if (error instanceof Error && !("code" in error) && error.cause !== undefined) return findNetworkError(error.cause);
  return typeof error === "object" && error !== null ? error as NetworkError : {};
}

export function formatHostPort(host: string, port: number): string {
  return isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

function formatServer(server: string): string {
  return isIPv6(server) || !server.includes(":") ? formatHostPort(server, 53) : server;
}

function hidePassword(url: string): string {
  return url.replace(/^([a-z][a-z\d+.-]*:\/\/[^/?#@:]*):[^/?#@]*@/iu, "$1:***@");
}
