import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import test from "node:test";
import "./isolated-home.js";
import { KubernetesApiError } from "../src/error-definitions.js";
import { getKubernetesClient, type KubernetesClientOptions, type KubernetesRequest } from "../src/kubernetes/kubernetes-http.js";
import { loadKubernetesConnection } from "../src/kubernetes/kubernetes-config.js";
import { KubernetesRequestRateLimiter } from "../src/kubernetes/kubernetes-rate-limiter.js";
import { checkKubernetesClusterReachability } from "../src/releases/release-session.js";

const fixtures = new URL("../../test/fixtures/tls/", import.meta.url);
const [ca, serverCert, serverKey, clientCert, clientKey] = await Promise.all(["ca.crt", "server.crt", "server.key", "client.crt", "client.key"].map((name) => readFile(new URL(name, fixtures), "utf8")));
const toBase64 = (text = ""): string => Buffer.from(text).toString("base64");
const authority = { "certificate-authority-data": toBase64(ca) };
const pods: KubernetesRequest = { path: "/api/v1/pods" };

type Handler = (request: IncomingMessage, response: ServerResponse, count: number) => void;

const reply = (response: ServerResponse, code: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void => {
  response.writeHead(code, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
};

/** Runs a test with a server that answers all requests in the same way. The third parameter of the handler counts them. */
async function withServer(handler: Handler, action: (url: string, port: number) => Promise<void>, { usesTls = false, asksForCertificate = false } = {}): Promise<void> {
  let count = 0;
  const listener: RequestListener = (request, response) => handler(request, response, ++count);
  const server = usesTls
    ? createHttpsServer({ cert: serverCert, key: serverKey, ca, requestCert: true, rejectUnauthorized: asksForCertificate }, listener)
    : createHttpServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await action(`${usesTls ? "https" : "http"}://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withDirectory(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-client-"));
  try {
    await action(directory);
  } finally {
    await rm(directory, { recursive: true });
  }
}

/** Writes a kubeconfig file and returns options that select it. */
async function configure(directory: string, server: string, user: object, cluster: object = {}): Promise<KubernetesClientOptions> {
  const kubeConfig = path.join(directory, "config");
  await writeFile(kubeConfig, JSON.stringify({
    apiVersion: "v1", kind: "Config", "current-context": "test", clusters: [{ name: "c", cluster: { server, ...cluster } }], users: [{ name: "u", user }],
    contexts: [{ name: "test", context: { cluster: "c", user: "u" } }],
  }));
  return { kubeConfig };
}

test("merges the files of KUBECONFIG and skips missing ones", async () => {
  await withDirectory(async (directory) => {
    const write = (name: string, server: string, context: string): Promise<void> => writeFile(path.join(directory, name), JSON.stringify({
      "current-context": context, clusters: [{ name: "c", cluster: { server } }, { name, cluster: { server: `https://${name}` } }], contexts: [{ name: context, context: { cluster: "c" } }],
    }));
    await write("first", "https://one", "a");
    await write("second", "https://two", "b");
    const [home, kubeconfig] = [process.env.HOME, process.env.KUBECONFIG];
    try {
      process.env.HOME = directory;
      process.env.KUBECONFIG = ["missing", "first", "second"].map((name) => path.join(directory, name)).join(path.delimiter);
      assert.equal(loadKubernetesConnection().server, "https://one");
      assert.equal(loadKubernetesConnection({ kubeContext: "b" }).server, "https://one");
      process.env.KUBECONFIG = path.join(directory, "missing");
      assert.equal(loadKubernetesConnection().server, "http://localhost:8080");
      delete process.env.KUBECONFIG;
      assert.equal(loadKubernetesConnection().server, "http://localhost:8080");
      await mkdir(path.join(directory, ".kube"));
      await write(".kube/config", "https://home", "a");
      assert.equal(loadKubernetesConnection().server, "https://home");
    } finally {
      process.env.HOME = home;
      process.env.KUBECONFIG = kubeconfig;
    }
    assert.throws(() => loadKubernetesConnection({ kubeConfig: path.join(directory, "missing") }), { message: `stat ${directory}/missing: no such file or directory` });
    assert.throws(() => loadKubernetesConnection({ kubeConfig: path.join(directory, "first"), kubeContext: "nope" }), { message: 'context "nope" does not exist' });
  });
});

test("tells why a cluster can't be reached", async () => {
  let code = 0;
  await withServer((_request, response) => reply(response, code, { kind: "Status", status: "Failure", message: "unknown", reason: "Unknown", code }), async (kubeApiServer) => {
    for (const [status, message] of [
      [401, "the server has asked for the client to provide credentials"], [403, "unknown"], [404, "the server could not find the requested resource"],
      [500, 'an error on the server ("unknown") has prevented the request from succeeding'],
    ] as const) {
      code = status;
      await assert.rejects(checkKubernetesClusterReachability({ kubeApiServer }), { message: `kubernetes cluster unreachable: ${message}` });
    }
  });
  await assert.rejects(checkKubernetesClusterReachability({ kubeApiServer: "https://127.0.0.1:1" }), { message: 'kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": dial tcp 127.0.0.1:1: connect: connection refused' });
  // A proxy can return an HTTP error instead of letting the client observe a DNS failure.
  const previous = process.env.no_proxy;
  try {
    process.env.no_proxy = "no-such-host.invalid";
    await assert.rejects(checkKubernetesClusterReachability({ kubeApiServer: "https://no-such-host.invalid:443" }), /unreachable: Get "https:\/\/no-such-host\.invalid:443\/version": dial tcp: lookup no-such-host\.invalid.*: (?:no such host|temporary failure in name resolution)$/u);
  } finally {
    if (previous === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = previous;
  }
});

test("sends queries, bodies and exact numbers", async () => {
  await withServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => reply(response, 200, `{"url":${JSON.stringify(request.url)},"type":"${request.headers["content-type"]}","body":${Buffer.concat(chunks).toString() || "null"}}`));
  }, async (kubeApiServer) => {
    const client = getKubernetesClient({ kubeApiServer });
    assert.deepEqual((await client.request({ ...pods, query: { limit: 5, all: true, name: "x y", none: undefined } })).body, { url: "/api/v1/pods?all=true&limit=5&name=x+y", type: "undefined", body: null });
    assert.deepEqual((await client.request({ method: "PATCH", path: "/x", contentType: "application/merge-patch+json", body: { large: 9_007_199_254_740_993n, small: 1.5 } })).body, {
      url: "/x", type: "application/merge-patch+json", body: { large: 9_007_199_254_740_993n, small: 1.5 },
    });
  });
});

test("reads refusals", async () => {
  const answers: Readonly<Record<string, Handler>> = {
    "/status": (_request, response) => reply(response, 404, { kind: "Status", status: "Failure", message: 'pods "x" not found', reason: "NotFound", code: 404 }),
    "/text": (_request, response) => reply(response, 500, "boom\n", { "content-type": "text/plain" }),
    "/plain": (_request, response) => reply(response, 404, "404 page not found\n", { "content-type": "text/plain" }),
  };
  await withServer((request, response, count) => answers[request.url ?? ""]?.(request, response, count), async (kubeApiServer) => {
    const client = getKubernetesClient({ kubeApiServer });
    await assert.rejects(client.request({ path: "/status" }), (error) => error instanceof KubernetesApiError && error.code === 404 && error.reason === "NotFound" && error.message === 'pods "x" not found');
    await assert.rejects(client.request({ path: "/text", target: { resource: "pods" } }), { reason: "InternalError", message: 'an error on the server ("boom") has prevented the request from succeeding (get pods)' });
    await assert.rejects(client.request({ path: "/plain", target: { resource: "pods", name: "x" } }), { reason: "NotFound", message: "the server could not find the requested resource (get pods x)" });
  });
});

test("tries again when that can help", async () => {
  const cases: readonly (readonly [string, Handler, KubernetesRequest, number | RegExp])[] = [
    ["the server is busy", (_request, response, count) => count < 3 ? reply(response, 429, {}, { "retry-after": "0" }) : reply(response, 200, {}), pods, 3],
    ["the server never recovers", (_request, response) => reply(response, 503, {}, { "retry-after": "0" }), pods, /currently unable to handle the request/u],
    ["the server doesn't say when", (_request, response) => reply(response, 429, {}), pods, /too many requests/iu],
    ["the database picks a leader", (_request, response, count) => count < 2 ? reply(response, 500, { code: 500, message: "etcdserver: leader changed" }) : reply(response, 200, {}), { ...pods, method: "POST", body: {} }, 2],
    ["the connection breaks", (request, response, count) => count < 2 ? request.socket.destroy() : reply(response, 200, {}), pods, 2],
    ["the connection breaks during a change", (request) => request.socket.destroy(), { ...pods, method: "POST", body: {} }, /^Error: Post "http:\/\/127\.0\.0\.1:\d+\/api\/v1\/pods": (?:EOF|read: connection reset by peer)$/u],
  ];
  await Promise.all(cases.map(async ([name, handler, request, expected]) => {
    let requests = 0;
    await withServer((...parameters) => { requests = parameters[2]; handler(...parameters); }, async (kubeApiServer) => {
      const result = getKubernetesClient({ kubeApiServer }).request(request);
      if (typeof expected !== "number") return assert.rejects(result, expected, name);
      await result;
      assert.equal(requests, expected, name);
    });
  }));
});

test("identifies the user", async () => {
  const describe = (request: IncomingMessage): object => ({
    authorization: request.headers.authorization, user: request.headers["impersonate-user"], groups: request.headersDistinct["impersonate-group"], extra: request.headers["impersonate-extra-some%2fkey"],
    certificate: (request.socket as TLSSocket).getPeerCertificate().subject?.CN,
  });
  await withServer((request, response) => reply(response, 200, describe(request)), async (server) => withDirectory(async (directory) => {
    const send = async (user: object, options: KubernetesClientOptions = {}): Promise<unknown> => (await getKubernetesClient({ ...await configure(directory, server, user, authority), ...options }).request(pods)).body;
    await writeFile(path.join(directory, "token"), " from-file\n");

    assert.deepEqual(await send({}), {});
    assert.deepEqual(await send({ token: "t" }), { authorization: "Bearer t" });
    assert.deepEqual(await send({ tokenFile: path.join(directory, "token") }), { authorization: "Bearer from-file" });
    assert.deepEqual(await send({ username: "u", password: "p" }), { authorization: `Basic ${toBase64("u:p")}` });
    assert.deepEqual(await send({ token: "t" }, { kubeToken: "flag" }), { authorization: "Bearer flag" });
    assert.deepEqual(await send({ "client-certificate-data": toBase64(clientCert), "client-key-data": toBase64(clientKey) }), { certificate: "someone" });
    assert.deepEqual(await send({ as: "bob", "as-groups": ["a", "b"], "as-user-extra": { "Some/Key": ["x"] } }), { user: "bob", groups: ["a", "b"], extra: "x" });
    assert.deepEqual(await send({ as: "bob" }, { kubeAsUser: "al", kubeAsGroups: ["team:blue", "team:green"] }), { user: "al", groups: ["team:blue", "team:green"] });

    await assert.rejects(send({ username: "u", password: "p" }, { kubeToken: "flag" }), /more than one authentication method found for u; found \[token basicAuth\], only one is allowed$/u);
    await writeFile(path.join(directory, "token"), "");
    await assert.rejects(send({ tokenFile: path.join(directory, "token") }), { message: `read empty token from file "${directory}/token"` });
    await assert.rejects(send({ "client-certificate-data": toBase64(clientCert), "client-key-data": toBase64(serverKey) }), { message: "tls: private key does not match public key" });
    await assert.rejects(send({ "auth-provider": { name: "gcp" } }), /^Error: The gcp auth plugin has been removed\./u);
  }), { usesTls: true });
});

test("checks certificates", async () => {
  const answer: Handler = (_request, response) => reply(response, 200, {});
  await withServer(answer, async (server) => withDirectory(async (directory) => {
    const send = async (cluster: object): Promise<number> => (await getKubernetesClient(await configure(directory, server, {}, cluster)).request(pods)).statusCode;
    const prefix = `Get "${server}/api/v1/pods": tls: failed to verify certificate: x509: `;
    assert.equal(await send(authority), 200);
    assert.equal(await send({ "insecure-skip-tls-verify": true }), 200);
    assert.equal(await send({ ...authority, "tls-server-name": "api.example.com" }), 200);
    await assert.rejects(send({}), { message: `${prefix}certificate signed by unknown authority` });
    await assert.rejects(send({ ...authority, "tls-server-name": "b.example.com" }), { message: `${prefix}certificate is valid for api.example.com, not b.example.com` });
    await assert.rejects(send({ "certificate-authority-data": toBase64("x") }), { message: "unable to load root certificates: unable to parse bytes as PEM block" });
  }), { usesTls: true });
  await withServer(answer, async (server) => withDirectory(async (directory) => {
    const options = await configure(directory, server, {}, authority);
    await assert.rejects(getKubernetesClient(options).request(pods), { message: `Get "${server}/api/v1/pods": remote error: tls: certificate required` });
  }), { usesTls: true, asksForCertificate: true });
});

test("asks credential plugins", { skip: process.platform === "win32" }, async () => {
  await withServer((request, response) => {
    const { authorization } = request.headers;
    reply(response, authorization === "Bearer 1" ? 401 : 200, { authorization });
  }, async (server) => withDirectory(async (directory) => {
    const command = path.join(directory, "plugin.sh"), log = path.join(directory, "log");
    const apiVersion = "client.authentication.k8s.io/v1";
    const run = async (script: string, exec: object = {}): Promise<unknown> => {
      await writeFile(log, "");
      await writeFile(command, `#!/bin/sh\nprintf %s "$KUBERNETES_EXEC_INFO" >> ${log}\n${script}\n`);
      await chmod(command, 0o755);
      const options = await configure(directory, server, { exec: { apiVersion, command, interactiveMode: "Never", ...exec } }, authority);
      return (await getKubernetesClient(options).request(pods)).body;
    };
    const say = (status: object): string => `echo '${JSON.stringify({ apiVersion, kind: "ExecCredential", status })}'`;
    const credential = (token: string): string => JSON.stringify({ apiVersion, kind: "ExecCredential", status: { token } });
    const fails = (script: string, problem: string, exec?: object): Promise<void> =>
      assert.rejects(run(script, exec), { message: `Get "${server}/api/v1/pods": getting credentials: ${problem}` });

    assert.deepEqual(await run(`printf '${credential("%s-%s")}' "$1" "$NAME"`, { args: ["a"], env: [{ name: "NAME", value: "b" }] }), { authorization: "Bearer a-b" });
    assert.deepEqual(JSON.parse(await readFile(log, "utf8")), { kind: "ExecCredential", apiVersion, spec: { interactive: false } });
    // The server refuses the first token, so the next request needs another one.
    await assert.rejects(run(`printf '${credential("%s")}' $(($(wc -l < ${log})))`), { code: 401 });
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 2);

    await fails("exit 3", `exec: executable ${command} failed with exit code 3`, { args: ["0"] });
    await fails(say({}), "exec plugin didn't return a token or cert/key pair", { args: ["1"] });
    await fails(say({ clientCertificateData: "x" }), "exec plugin returned only certificate or key, not both", { args: ["2"] });
    await fails("", "exec plugin cannot support interactive mode: standard input is not a terminal", { interactiveMode: "Always" });
    await assert.rejects(run("", { command: "no-such-plugin", installHint: "try harder" }), /getting credentials: exec: executable no-such-plugin not found\n[^]*\n\ntry harder$/u);
  }), { usesTls: true });
});

test("renews OpenID Connect tokens and keeps the new ones", async () => {
  const seconds = Math.floor(Date.now() / 1000);
  const createToken = (expires: number): string => ["{}", JSON.stringify({ exp: expires }), "s"].map((part) => Buffer.from(part).toString("base64url")).join(".");
  const fresh = createToken(seconds + 3600);
  const logins: string[] = [];
  await withServer((request, response) => {
    if (request.url === "/.well-known/openid-configuration") return reply(response, 200, { token_endpoint: `https://${request.headers.host}/token` });
    if (request.url !== "/token") return reply(response, 200, { authorization: request.headers.authorization });
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      const body = Buffer.concat(chunks).toString();
      logins.push(`${request.headers.authorization ?? "none"} ${body}`);
      if (body.includes("used")) reply(response, 400, { error: "invalid_grant", error_description: "too late" });
      else reply(response, 200, { access_token: "a", id_token: fresh, refresh_token: "second" });
    });
  }, async (server) => withDirectory(async (directory) => {
    const send = async (config: object): Promise<unknown> => {
      const settings = { "idp-issuer-url": server, "idp-certificate-authority-data": toBase64(ca), "client-id": "me@x", "client-secret": "s e", ...config };
      const options = await configure(directory, server, { "auth-provider": { name: "oidc", config: settings } }, authority);
      return (await getKubernetesClient(options).request(pods)).body;
    };
    assert.deepEqual(await send({ "id-token": fresh }), { authorization: `Bearer ${fresh}` });
    assert.deepEqual(logins, []);
    assert.deepEqual(await send({ "id-token": createToken(seconds - 1), "refresh-token": "first" }), { authorization: `Bearer ${fresh}` });
    assert.deepEqual(logins, [`Basic ${toBase64("me%40x:s+e")} grant_type=refresh_token&refresh_token=first`]);
    assert.match(await readFile(path.join(directory, "config"), "utf8"), new RegExp(`id-token: ${fresh}\n[^]*refresh-token: second\n`, "u"));

    await assert.rejects(send({ "refresh-token": "used" }), { message: `Get "${server}/api/v1/pods": failed to refresh token: oauth2: "invalid_grant" "too late"` });
    assert.equal(logins.at(-1), "none client_id=me%40x&client_secret=s+e&grant_type=refresh_token&refresh_token=used");
    await assert.rejects(send({}), /No valid id-token, and cannot refresh without refresh-token$/u);
    await assert.rejects(send({ "idp-issuer-url": "" }), { message: "Must provide idp-issuer-url" });
  }), { usesTls: true });
});

test("limits how fast requests start, for every cluster on its own", async () => {
  const limiter = new KubernetesRequestRateLimiter({ qps: 40, burstLimit: 1 });
  const start = performance.now();
  await Promise.all([limiter.wait(), limiter.wait(), limiter.wait()]);
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 45, `the third request started after ${elapsed} ms`);
  await new KubernetesRequestRateLimiter({ qps: -1, burstLimit: 0 }).wait();
  await assert.rejects(new KubernetesRequestRateLimiter({ burstLimit: -1 }).wait(), { message: "rate: Wait(n=1) exceeds limiter's burst -1" });

  const answer: Handler = (_request, response) => reply(response, 200, {});
  await withServer(answer, (first) => withServer(answer, async (second) => {
    const send = (kubeApiServer: string, signal?: AbortSignal): Promise<unknown> => getKubernetesClient({ kubeApiServer, qps: 0.001, burstLimit: 1 }).request({ ...pods, ...(signal && { signal }) });
    await send(first);
    await send(second);
    // Now both would have to wait for minutes.
    const reason = new Error("enough");
    await assert.rejects(send(first, AbortSignal.abort(reason)), (error) => error === reason);
    const controller = new AbortController();
    setTimeout(() => controller.abort(reason), 20);
    await assert.rejects(send(first, controller.signal), (error) => error === reason);
  }));
});
