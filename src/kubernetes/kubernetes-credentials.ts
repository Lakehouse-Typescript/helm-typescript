import { spawn } from "node:child_process";
import type { Dispatcher } from "undici";
import { decodeJsonValue, goAny, goBool, goString, goTime, type GoStructType } from "../compat/encoding/go-decode.js";
import { decodeGoBase64 } from "../compat/encoding/go-encoding.js";
import { errorMessage, hasErrorCode, readFile, withErrorPrefix } from "../compat/go-errors.js";
import { encodeGoJson, parseGoJson } from "../compat/encoding/go-json.js";
import { cleanGoPath } from "../compat/go-path.js";
import { quoteGoString } from "../compat/go-quote.js";
import { escapeGoQuery } from "../compat/encoding/go-url.js";
import { decodeYaml, yamlToJsonValue } from "../compat/yaml/go-yaml.js";
import type { KubernetesConnection, KubernetesExecPlugin } from "./kubernetes-config.js";
import { checkKeyPair } from "../network/tls-options.js";

/** Proof of who sends a request. */
export interface KubernetesCredentials {
  readonly token?: string;
  readonly certificate?: { readonly cert: string; readonly key: string };
}

/** Hands out the credentials for requests and renews them. */
export interface KubernetesCredentialSource {
  get(): Promise<KubernetesCredentials>;
  /** Fetches new credentials after the server refused these ones. */
  renew?(refused: KubernetesCredentials): Promise<void>;
}

const noCredentials: KubernetesCredentials = {};
const execApiVersions = ["client.authentication.k8s.io/v1", "client.authentication.k8s.io/v1beta1"];

/** Finds out where the credentials for a cluster come from. Client certificates from files are part of the TLS settings. */
export async function createCredentialSource(connection: KubernetesConnection, caData: Buffer): Promise<KubernetesCredentialSource> {
  const { token, tokenFile, username, password, tls, exec, authProvider } = connection;
  const hasCertificate = tls.certFile !== "" || tls.certData.length > 0;
  const hasPassword = username !== "" || password !== "";
  const hasToken = token !== "" || tokenFile !== "";
  if (exec !== undefined && !execApiVersions.includes(exec.apiVersion)) throw new Error(`exec plugin: invalid apiVersion ${quoteGoString(exec.apiVersion)}`);
  if (hasPassword && hasToken) throw new Error("username/password or bearer token may be set, but not both");
  if (hasToken) {
    if (tokenFile === "") return { get: async () => ({ token }) };
    if (token.trim() === "") throw new Error(`read empty token from file ${quoteGoString(tokenFile)}`);
    return new TokenFile(token, tokenFile);
  }
  if (hasPassword) return { get: async () => noCredentials };
  if (exec !== undefined && !hasCertificate) return new ExecPlugin(exec, connection, caData);
  if (authProvider !== undefined) return createLoginProvider(connection);
  return { get: async () => noCredentials };
}

/** Service account tokens change while a pod runs, so the file is read again every minute. */
class TokenFile implements KubernetesCredentialSource {
  private nextRead = 0;

  constructor(private token: string, private readonly file: string) {}

  async get(): Promise<KubernetesCredentials> {
    if (Date.now() >= this.nextRead) {
      try {
        this.token = (await readFile(this.file)).toString("utf8").trim() || this.token;
        this.nextRead = Date.now() + 60_000;
      } catch {
        // The last token may still be good.
      }
    }
    return { token: this.token };
  }
}

/** Remembers credentials until they expire, and lets requests that run at the same time share one login. */
abstract class RenewedCredentials implements KubernetesCredentialSource {
  private current: { readonly credentials: KubernetesCredentials; readonly expires: number } | undefined;
  private pending: Promise<KubernetesCredentials> | undefined;

  protected abstract fetch(): Promise<{ readonly credentials: KubernetesCredentials; readonly expires: number }>;

  async get(): Promise<KubernetesCredentials> {
    if (this.current !== undefined && Date.now() <= this.current.expires) return this.current.credentials;
    return this.pending ??= this.fetch().then((next) => {
      this.current = next;
      return next.credentials;
    }).finally(() => this.pending = undefined);
  }

  async renew(refused: KubernetesCredentials): Promise<void> {
    if (this.current?.credentials === refused) this.current = undefined;
    await this.get();
  }
}

// Credential plugins

const installHelp = `

It looks like you are trying to use a client-go credential plugin that is not installed.

To learn more about this feature, consult the documentation available at:
      https://kubernetes.io/docs/reference/access-authn-authz/authentication/#client-go-credential-plugins`;

class ExecPlugin extends RenewedCredentials {
  constructor(private readonly plugin: KubernetesExecPlugin, private readonly connection: KubernetesConnection, private readonly caData: Buffer) {
    super();
  }

  protected async fetch(): Promise<{ credentials: KubernetesCredentials; expires: number }> {
    const { apiVersion } = this.plugin;
    const isInteractive = this.checkInteractive();
    const request = {
      kind: "ExecCredential",
      apiVersion,
      spec: { ...(this.plugin.provideClusterInfo ? { cluster: this.describeCluster() } : {}), interactive: isInteractive },
    };
    const output = await this.run(`${encodeGoJson(request)}\n`, isInteractive);
    const status = readExecCredential(output, apiVersion);
    const { token = "", clientCertificateData: cert = "", clientKeyData: key = "", expirationTimestamp } = status;
    if (token === "" && cert === "" && key === "") throw new Error("exec plugin didn't return a token or cert/key pair");
    if ((cert === "") !== (key === "")) throw new Error("exec plugin returned only certificate or key, not both");
    if (cert !== "") {
      try {
        checkKeyPair(cert, key);
      } catch (error) {
        throw new Error(`failed parsing client key/certificate: ${errorMessage(error)}`, { cause: error });
      }
    }
    return {
      credentials: { ...(token === "" ? {} : { token }), ...(cert === "" ? {} : { certificate: { cert, key } }) },
      expires: expirationTimestamp === undefined ? Infinity : Date.parse(expirationTimestamp),
    };
  }

  private checkInteractive(): boolean {
    const { interactiveMode } = this.plugin;
    if (interactiveMode === "Never") return false;
    const isTerminal = process.stdin.isTTY === true;
    if (interactiveMode === "Always" && !isTerminal) throw new Error("exec plugin cannot support interactive mode: standard input is not a terminal");
    return isTerminal;
  }

  private describeCluster(): unknown {
    const { server, tls, proxyUrl, disableCompression, execClusterConfig } = this.connection;
    return {
      server,
      ...(tls.serverName === "" ? {} : { "tls-server-name": tls.serverName }),
      ...(tls.insecure ? { "insecure-skip-tls-verify": true } : {}),
      ...(this.caData.length === 0 ? {} : { "certificate-authority-data": this.caData.toString("base64") }),
      ...(proxyUrl === "" ? {} : { "proxy-url": proxyUrl }),
      ...(disableCompression ? { "disable-compression": true } : {}),
      config: execClusterConfig ?? null,
    };
  }

  private async run(request: string, isInteractive: boolean): Promise<string> {
    const command = cleanGoPath(this.plugin.command);
    const environment = { ...process.env, ...Object.fromEntries(this.plugin.env.map(({ name, value }) => [name, value])), KUBERNETES_EXEC_INFO: request };
    const child = spawn(command, this.plugin.args, { env: environment, stdio: [isInteractive ? "inherit" : "ignore", "pipe", "inherit"] });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.on("error", (error) => reject(this.describeStartFailure(command, error)));
      child.on("close", (code) => resolve(code ?? -1));
    });
    if (exitCode !== 0) throw new Error(`exec: executable ${command} failed with exit code ${exitCode}`);
    return Buffer.concat(chunks).toString("utf8");
  }

  private describeStartFailure(command: string, error: Error): Error {
    const isMissing = hasErrorCode(error, "ENOENT");
    if (!command.includes("/")) {
      const { installHint } = this.plugin;
      return new Error(`exec: executable ${command} not found${installHelp}${installHint === "" ? "" : `\n\n${installHint}`}`, { cause: error });
    }
    const reason = isMissing ? "no such file or directory" : hasErrorCode(error, "EACCES") ? "permission denied" : errorMessage(error);
    return new Error(`exec: fork/exec ${command}: ${reason}`, { cause: error });
  }
}

interface ExecCredentialStatus {
  readonly token?: string;
  readonly clientCertificateData?: string;
  readonly clientKeyData?: string;
  readonly expirationTimestamp?: string;
}

function readExecCredential(output: string, expected: string): ExecCredentialStatus {
  let content: unknown;
  let head: { readonly apiVersion?: string; readonly kind?: string };
  let status: ExecCredentialStatus | undefined;
  const checkVersion = (returned: string): void => {
    if (returned !== expected) throw new Error(`exec plugin is configured to use API version ${expected}, plugin returned version ${returned}`);
  };
  try {
    content = output.trimStart().startsWith("{") ? readField(() => parseGoJson(output)) : yamlToJsonValue(decodeYaml(output));
    head = readField(() => decodeJsonValue(content, headType, { caseSensitive: true }) ?? {}) as typeof head;
    const { apiVersion = "", kind = "ExecCredential" } = head;
    if (apiVersion !== "" && (!execApiVersions.includes(apiVersion) || kind !== "ExecCredential")) {
      throw new Error(`no kind ${quoteGoString(kind)} is registered for version ${quoteGoString(apiVersion)} in scheme "pkg/runtime/scheme.go:111"`);
    }
    ({ status } = (decodeJsonValue(content, credentialType(apiVersion.split("/")[1] ?? "v1"), { caseSensitive: true }) ?? {}) as { readonly status?: ExecCredentialStatus });
  } catch (error) {
    throw new Error(`decoding stdout: ${errorMessage(error)}`, { cause: error });
  }
  checkVersion(head.apiVersion || "client.authentication.k8s.io/__internal");
  if (status === undefined) throw new Error("exec plugin didn't return a status field");
  return status;
}

function readField<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(`couldn't get version/kind; json parse error: ${errorMessage(error)}`, { cause: error });
  }
}

const headType: GoStructType = {
  kind: "struct",
  name: "",
  type: 'struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }',
  fields: { apiVersion: goString, kind: goString },
};
const credentialType = (version: string): GoStructType => ({
  kind: "struct",
  name: "ExecCredential",
  type: `${version}.ExecCredential`,
  fields: {
    kind: goString,
    apiVersion: goString,
    spec: { kind: "struct", name: "ExecCredentialSpec", type: `${version}.ExecCredentialSpec`, fields: { cluster: goAny, interactive: goBool } },
    status: {
      kind: "struct",
      name: "ExecCredentialStatus",
      type: `${version}.ExecCredentialStatus`,
      fields: { expirationTimestamp: goTime, token: goString, clientCertificateData: goString, clientKeyData: goString },
    },
  },
});

// OpenID Connect

async function createLoginProvider({ authProvider, userEntry }: KubernetesConnection): Promise<KubernetesCredentialSource> {
  const { name, config } = authProvider ?? { name: "", config: {} };
  if (name === "gcp") {
    throw new Error("The gcp auth plugin has been removed.\nPlease use the \"gke-gcloud-auth-plugin\" kubectl/client-go credential plugin instead.\nSee https://cloud.google.com/blog/products/containers-kubernetes/kubectl-auth-changes-in-gke for further details");
  }
  if (name === "azure") {
    throw new Error("The azure auth plugin has been removed.\nPlease use the https://github.com/Azure/kubelogin kubectl/client-go credential plugin instead.\nSee https://kubernetes.io/docs/reference/access-authn-authz/authentication/#client-go-credential-plugins for further details");
  }
  if (name !== "oidc") throw new Error(`no Auth Provider found for name ${quoteGoString(name)}`);
  for (const setting of ["idp-issuer-url", "client-id"]) if (!config[setting]) throw new Error(`Must provide ${setting}`);
  const { "idp-certificate-authority": caFile = "", "idp-certificate-authority-data": caData = "" } = config;
  const ca = caData !== "" ? decodeGoBase64(Buffer.from(caData)) : caFile !== "" ? await readFile(caFile) : undefined;
  return new OidcLogin(config, userEntry, ca);
}

class OidcLogin extends RenewedCredentials {
  constructor(private config: Readonly<Record<string, string>>, private readonly userEntry: KubernetesConnection["userEntry"], private readonly ca: Buffer | undefined) {
    super();
  }

  protected async fetch(): Promise<{ credentials: KubernetesCredentials; expires: number }> {
    const { "id-token": idToken = "", "refresh-token": refreshToken = "" } = this.config;
    if (idToken !== "") {
      const expires = readTokenExpiry(idToken) - 10_000;
      if (Date.now() < expires) return { credentials: { token: idToken }, expires };
    }
    if (refreshToken === "") throw new Error("No valid id-token, and cannot refresh without refresh-token");
    const answer = await this.refresh(refreshToken);
    const token = answer.id_token;
    if (typeof token !== "string") {
      throw new Error("token response did not contain an id_token, either the scope \"openid\" wasn't requested upon login, or the provider doesn't support id_tokens as part of the refresh response");
    }
    const newRefreshToken = typeof answer.refresh_token === "string" && answer.refresh_token !== "" ? answer.refresh_token : refreshToken;
    this.config = { ...this.config, "id-token": token, "refresh-token": newRefreshToken };
    try {
      await this.store();
    } catch (error) {
      throw new Error(`could not persist new tokens: ${errorMessage(error)}`, { cause: error });
    }
    return { credentials: { token }, expires: readTokenExpiry(token) - 10_000 };
  }

  private async refresh(refreshToken: string): Promise<Readonly<Record<string, unknown>>> {
    const { "idp-issuer-url": issuer = "", "client-id": clientId = "", "client-secret": clientSecret = "" } = this.config;
    const { createDispatcher } = await import("../network/http-request.js");
    const dispatcher = await createDispatcher(this.ca === undefined ? undefined : { ca: this.ca, rejectUnauthorized: true });
    try {
      const tokenUrl = await findTokenEndpoint(issuer, dispatcher);
      const body = { grant_type: "refresh_token", refresh_token: refreshToken };
      try {
        const authorization = `Basic ${Buffer.from(`${escapeGoQuery(clientId)}:${escapeGoQuery(clientSecret)}`).toString("base64")}`;
        return await requestToken(tokenUrl, body, { authorization }, dispatcher);
      } catch {
        // Some providers want the client's name and secret in the body.
        const identity = { client_id: clientId, ...(clientSecret === "" ? {} : { client_secret: clientSecret }) };
        return await withErrorPrefix("failed to refresh token", () => requestToken(tokenUrl, { ...identity, ...body }, {}, dispatcher));
      }
    } finally {
      await dispatcher.close();
    }
  }

  /** Providers accept a refresh token only once, so the new one has to be kept for the next command. */
  private async store(): Promise<void> {
    if (this.userEntry === undefined || this.userEntry.file === "") return;
    const { name, file } = this.userEntry;
    const [{ realpath, stat }, { encodeYaml }, { writeFileAtomically }] = await Promise.all([
      import("node:fs/promises"), import("../compat/yaml/go-yaml-emitter.js"), import("../atomic-write.js"),
    ]);
    const target = await realpath(file);
    const content = yamlToJsonValue(decodeYaml((await readFile(target)).toString("utf8"))) as { users?: { name?: string; user?: { "auth-provider"?: { config?: unknown } } }[] };
    const provider = content.users?.find((entry) => entry.name === name)?.user?.["auth-provider"];
    if (provider === undefined) return;
    provider.config = this.config;
    await writeFileAtomically(target, encodeYaml(content), (await stat(target)).mode & 0o777);
  }
}

async function findTokenEndpoint(issuer: string, dispatcher: Dispatcher): Promise<string> {
  const { statusCode, statusMessage, body } = await sendLoginRequest({ url: `${issuer.replace(/\/$/u, "")}/.well-known/openid-configuration`, headers: {} }, dispatcher);
  if (statusCode !== 200) {
    const text = body.toString("utf8");
    throw new Error(`oidc: failed to query metadata endpoint ${statusCode} ${statusMessage}: ${quoteGoString(text.length > 80 ? `${text.slice(0, 80)}...` : text)}`);
  }
  let endpoint: unknown;
  try {
    endpoint = (parseGoJson(body.toString("utf8")) as { readonly token_endpoint?: unknown } | null)?.token_endpoint;
  } catch (error) {
    throw new Error(`oidc: failed to decode provider discovery object: ${errorMessage(error)}`, { cause: error });
  }
  if (typeof endpoint !== "string" || endpoint === "") throw new Error("oidc: discovery object doesn't contain a token_endpoint");
  return endpoint;
}

async function requestToken(
  url: string,
  fields: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>>,
  dispatcher: Dispatcher,
): Promise<Readonly<Record<string, unknown>>> {
  const { statusCode, statusMessage, body } = await sendLoginRequest({
    url,
    method: "POST",
    headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  }, dispatcher);
  let answer: Readonly<Record<string, unknown>> = {};
  try {
    answer = parseGoJson(body.toString("utf8")) as typeof answer;
  } catch (error) {
    if (statusCode >= 200 && statusCode <= 299) throw new Error(`oauth2: cannot parse json: ${errorMessage(error)}`, { cause: error });
  }
  const { error: code, error_description: description, error_uri: page, access_token: accessToken } = answer;
  if (typeof code === "string" && code !== "") {
    const details = [code, description, page].filter((detail): detail is string => typeof detail === "string" && detail !== "");
    throw new Error(`oauth2: ${details.map((detail) => quoteGoString(detail)).join(" ")}`);
  }
  if (statusCode < 200 || statusCode > 299) throw new Error(`oauth2: cannot fetch token: ${statusCode} ${statusMessage}\nResponse: ${body.toString("utf8")}`);
  if (typeof accessToken !== "string" || accessToken === "") throw new Error("oauth2: server response missing access_token");
  return answer;
}

async function sendLoginRequest(request: import("../network/http-request.js").HttpRequest, dispatcher: Dispatcher): Promise<import("../network/http-request.js").HttpResponse> {
  const { sendHttpRequest } = await import("../network/http-request.js");
  return sendHttpRequest(request, { dispatcher, maxBytes: 1024 * 1024, mayKeepCredentials: (from, to) => from.origin === to.origin });
}

/** The time in milliseconds at which a JSON web token stops being valid. */
function readTokenExpiry(token: string): number {
  const parts = token.split(".");
  const [, payload = ""] = parts;
  if (parts.length !== 3) throw new Error("ID Token is not a valid JWT");
  const position = /[^\w-]/u.exec(payload)?.index ?? (payload.length % 4 === 1 ? payload.length - 1 : -1);
  if (position !== -1) throw new Error(`illegal base64 data at input byte ${position}`);
  try {
    const { exp = 0 } = (parseGoJson(Buffer.from(payload, "base64url").toString("utf8")) ?? {}) as { readonly exp?: unknown };
    return Math.trunc(Number(exp)) * 1000;
  } catch (error) {
    throw new Error(`parsing claims: ${errorMessage(error)}`, { cause: error });
  }
}
