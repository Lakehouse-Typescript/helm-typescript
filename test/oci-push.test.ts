import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { pullChart } from "../src/repositories/pull.js";
import { pushOciChart } from "../src/registry/oci-registry.js";
import { packageChart } from "../src/charts/package.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const fixtureDirectory = fileURLToPath(new URL("../../test/fixtures/provenance/", import.meta.url));
const archiveBytes = await readFile(path.join(fixtureDirectory, "hashtest-1.2.3.tgz"));
const provenanceBytes = await readFile(path.join(fixtureDirectory, "hashtest-1.2.3.tgz.prov"));

test("push uploads OCI chart layers and adjacent provenance, then pulls the same artifacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-push-"));
  const registry = await startRegistry();
  try {
    const chartPath = path.join(root, "hashtest-1.2.3.tgz");
    await writeFile(chartPath, archiveBytes);
    await writeFile(`${chartPath}.prov`, provenanceBytes);
    const configPath = await writeRegistryConfig(root, registry.authority);

    let output = "";
    const result = await pushOciChart(chartPath, registry.remote, {
      registryConfig: configPath,
      plainHttp: true,
      onMessage: (message) => output += message,
    });
    assert.equal(result.reference, `${registry.authority}/charts/hashtest:1.2.3`);
    assert.equal(output, `Pushed: ${result.reference}\nDigest: ${result.manifestDigest}\n`);
    assert.equal(registry.manifestDigest, result.manifestDigest);

    const manifest = JSON.parse(registry.manifests.get("1.2.3")?.toString("utf8") ?? "{}") as {
      readonly config: { readonly digest: string };
      readonly layers: readonly { readonly mediaType: string; readonly digest: string }[];
      readonly annotations: Record<string, string>;
    };
    assert.equal(manifest.annotations["org.opencontainers.image.title"], "hashtest");
    assert.equal(manifest.annotations["org.opencontainers.image.version"], "1.2.3");
    assert.equal(manifest.annotations["org.opencontainers.image.created"], formatHelmTimestamp((await stat(chartPath)).mtime));
    assert.equal(manifest.layers.length, 2);
    const provLayer = manifest.layers.find((layer) => layer.mediaType === "application/vnd.cncf.helm.chart.provenance.v1.prov");
    assert.ok(provLayer);
    assert.deepEqual(registry.blobs.get(provLayer.digest), provenanceBytes);

    const config = JSON.parse(registry.blobs.get(manifest.config.digest)?.toString("utf8") ?? "{}") as Record<string, unknown>;
    assert.deepEqual(config, { name: "hashtest", version: "1.2.3", description: "Test chart versioning", apiVersion: "v1" });

    const destination = path.join(root, "downloads");
    await mkdir(destination);
    const downloaded = await pullChart(`oci://${result.reference}`, {
      destination,
      registryConfig: configPath,
      plainHttp: true,
      provenance: true,
    });
    assert.deepEqual(await readFile(downloaded), archiveBytes);
    assert.deepEqual(await readFile(`${downloaded}.prov`), provenanceBytes);
    assert.ok(registry.requests.some((request) => request.method === "POST" && request.pathname.endsWith("/blobs/uploads/")));
    assert.ok(registry.requests.some((request) => request.method === "PUT" && request.pathname.endsWith("/manifests/1.2.3")));
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("push serializes Helm metadata fields and protects OCI title and version annotations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-push-metadata-"));
  const registry = await startRegistry();
  const unicode17Cjk = String.fromCodePoint(0x323b0);
  try {
    const chartDirectory = path.join(root, "source");
    await mkdir(chartDirectory);
    await writeFile(path.join(chartDirectory, "Chart.yaml"), [
      "apiVersion: v2",
      "name: hashtest",
      "version: 2.4.5",
      "home: https://example.test/project",
      "sources:",
      "  - https://example.test/source",
      `description: Full chart metadata ${unicode17Cjk}`,
      "keywords:",
      "  - alpha",
      "  - beta",
      "maintainers:",
      "  - name: Maintainer One",
      "    email: maintainer@example.test",
      "    url: https://example.test/maintainer",
      "icon: https://example.test/icon.png",
      "condition: child.enabled",
      "tags: platform",
      "appVersion: 3.2.1",
      "deprecated: true",
      "annotations:",
      '  "__proto__": proto-value',
      "  org.opencontainers.image.title: custom-title",
      "  org.opencontainers.image.version: 99.0.0",
      "  com.example.z: z-value",
      "  com.example.a: a-value",
      "kubeVersion: '>=1.27.0'",
      "type: application",
      "",
    ].join("\n"));
    await writeFile(path.join(chartDirectory, "values.yaml"), "{}\n");
    const archivePath = await packageChart(chartDirectory, { destination: root });
    const configPath = await writeRegistryConfig(root, registry.authority);
    await pushOciChart(archivePath, registry.remote, { registryConfig: configPath, plainHttp: true });

    const manifest = JSON.parse(registry.manifests.get("2.4.5")?.toString("utf8") ?? "{}") as {
      readonly config: { readonly digest: string };
      readonly annotations: Record<string, string>;
    };
    const expectedConfig = JSON.stringify({
      name: "hashtest",
      home: "https://example.test/project",
      sources: ["https://example.test/source"],
      version: "2.4.5",
      description: `Full chart metadata ${unicode17Cjk}`,
      keywords: ["alpha", "beta"],
      maintainers: [{ name: "Maintainer One", email: "maintainer@example.test", url: "https://example.test/maintainer" }],
      icon: "https://example.test/icon.png",
      apiVersion: "v2",
      condition: "child.enabled",
      tags: "platform",
      appVersion: "3.2.1",
      deprecated: true,
      annotations: {
        ...Object.fromEntries([
          ["__proto__", "proto-value"],
          ["com.example.a", "a-value"],
          ["com.example.z", "z-value"],
          ["org.opencontainers.image.title", "custom-title"],
          ["org.opencontainers.image.version", "99.0.0"],
        ]),
      } as Record<string, string>,
      kubeVersion: ">=1.27.0",
      type: "application",
    }).replace(/>/gu, "\\u003e");
    assert.equal(registry.blobs.get(manifest.config.digest)?.toString("utf8"), expectedConfig);
    assert.equal(manifest.annotations["org.opencontainers.image.title"], "hashtest");
    assert.equal(manifest.annotations["org.opencontainers.image.version"], "2.4.5");
    assert.equal(manifest.annotations["org.opencontainers.image.source"], "https://example.test/source");
    assert.equal(manifest.annotations["org.opencontainers.image.authors"], "Maintainer One (maintainer@example.test)");
    assert.equal(manifest.annotations["com.example.a"], "a-value");
    assert.equal(Object.hasOwn(manifest.annotations, "__proto__"), true);
    assert.equal(manifest.annotations["__proto__"], "proto-value");
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("OCI push preserves HEAD requests across 301, 302, and 303 redirects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-head-redirect-"));
  const chartPath = path.join(root, "hashtest-1.2.3.tgz");
  try {
    await writeFile(chartPath, archiveBytes);
    for (const redirectStatus of [301, 302, 303]) {
      const statusRoot = path.join(root, String(redirectStatus));
      await mkdir(statusRoot);
      const registry = await startRegistry(false, redirectStatus);
      try {
        const configPath = await writeRegistryConfig(statusRoot, registry.authority);
        await pushOciChart(chartPath, registry.remote, { registryConfig: configPath, plainHttp: true });

        const blobRequests = registry.requests.filter((request) =>
          request.pathname.startsWith("/v2/charts/hashtest/blobs/") && !request.pathname.includes("/uploads/"));
        assert.ok(blobRequests.some((request) => request.statusCode === redirectStatus));
        assert.equal(blobRequests.filter((request) => request.method === "GET").length, 0);
      } finally {
        await close(registry.server);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("push CLI uses bearer registry authentication and skips existing blobs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-push-auth-"));
  const registry = await startRegistry(true);
  try {
    const chartPath = path.join(root, "hashtest-1.2.3.tgz");
    await writeFile(chartPath, archiveBytes);
    const configPath = await writeRegistryConfig(root, registry.authority);
    const environment = { ...process.env, DOCKER_CONFIG: path.join(root, "docker") };
    const cli = await runNode([
      cliPath,
      "push",
      chartPath,
      registry.remote,
      "--registry-config", configPath,
      "--plain-http",
    ], environment);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /^Pushed: .*\/charts\/hashtest:1\.2\.3\nDigest: sha256:/u);
    assert.equal(registry.tokenRequests, 1);
    assert.equal(registry.requests.filter((request) => request.method === "PUT" && request.statusCode === 401).length, 0);

    const uploadsBefore = registry.requests.filter((request) => request.method === "POST").length;
    await pushOciChart(chartPath, registry.remote, { registryConfig: configPath, plainHttp: true });
    const uploadsAfter = registry.requests.filter((request) => request.method === "POST").length;
    assert.equal(uploadsAfter, uploadsBefore);
    assert.ok(registry.requests.some((request) => request.method === "HEAD" && request.statusCode === 200));
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("push normalizes SemVer build metadata in OCI tags", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-push-build-"));
  const registry = await startRegistry();
  try {
    const chartDirectory = path.join(root, "source");
    await mkdir(chartDirectory);
    await writeFile(path.join(chartDirectory, "Chart.yaml"), "apiVersion: v2\nname: hashtest\nversion: 1.2.3+build\ndescription: Hashtest chart\n");
    await writeFile(path.join(chartDirectory, "values.yaml"), "{}\n");
    const archivePath = await packageChart(chartDirectory, { destination: root });
    const configPath = await writeRegistryConfig(root, registry.authority);
    let output = "";
    const result = await pushOciChart(archivePath, registry.remote, {
      registryConfig: configPath,
      plainHttp: true,
      onMessage: (message) => output += message,
    });
    assert.equal(result.reference, `${registry.authority}/charts/hashtest:1.2.3_build`);
    assert.match(output, /contains an underscore\./u);
    assert.ok(registry.manifests.has("1.2.3_build"));
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

interface RequestRecord {
  readonly method: string;
  readonly pathname: string;
  readonly statusCode: number;
}

interface RegistryHarness {
  readonly server: Server;
  readonly authority: string;
  readonly remote: string;
  readonly requests: RequestRecord[];
  readonly blobs: Map<string, Buffer>;
  readonly manifests: Map<string, Buffer>;
  readonly manifestDigest: string;
  readonly tokenRequests: number;
}

async function startRegistry(requireBearer = false, headRedirectStatus?: number): Promise<RegistryHarness> {
  const requests: RequestRecord[] = [];
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, Buffer>();
  const uploads = new Set<string>();
  let registryUrl = "";
  let uploadSequence = 0;
  let tokenRequests = 0;
  let manifestDigest = "";
  const server = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", registryUrl || "http://127.0.0.1");
    const record: { method: string; pathname: string; statusCode: number } = {
      method: request.method ?? "GET",
      pathname: requestUrl.pathname,
      statusCode: 0,
    };
    const finish = (statusCode: number, headers: Record<string, string> = {}, body?: string | Buffer): void => {
      record.statusCode = statusCode;
      requests.push(record);
      response.writeHead(statusCode, headers);
      if (body === undefined) response.end();
      else response.end(body);
    };
    if (requestUrl.pathname === "/token") {
      tokenRequests += 1;
      const expectedBasic = `Basic ${Buffer.from("writer:registry-password").toString("base64")}`;
      if (request.headers.authorization !== expectedBasic ||
        requestUrl.searchParams.get("scope") !== "repository:charts/hashtest:pull,push") {
        finish(401, {}, JSON.stringify({ error: "invalid token credentials" }));
        return;
      }
      finish(200, { "content-type": "application/json" }, JSON.stringify({ token: "registry-token" }));
      return;
    }
    if (requireBearer && request.headers.authorization !== "Bearer registry-token") {
      const actions = request.method === "GET" ? "pull" : "pull,push";
      finish(401, {
        "www-authenticate": `Bearer realm="${registryUrl}/token",service="local-registry",scope="repository:charts/hashtest:${actions}"`,
      });
      return;
    }

    const blobPrefix = "/v2/charts/hashtest/blobs/";
    const manifestPrefix = "/v2/charts/hashtest/manifests/";
    if (request.method === "HEAD" && headRedirectStatus !== undefined &&
      requestUrl.pathname.startsWith(blobPrefix) && requestUrl.searchParams.get("redirected") !== "1") {
      finish(headRedirectStatus, { location: `${requestUrl.pathname}?redirected=1` });
      return;
    }
    if (request.method === "HEAD" && requestUrl.pathname.startsWith(blobPrefix)) {
      const digest = requestUrl.pathname.slice(blobPrefix.length);
      const blob = blobs.get(digest);
      if (!blob) {
        finish(404);
        return;
      }
      finish(200, { "content-length": String(blob.length), "docker-content-digest": digest, "content-type": "application/octet-stream" });
      return;
    }
    if (request.method === "POST" && requestUrl.pathname === `${blobPrefix}uploads/`) {
      const id = String(++uploadSequence);
      uploads.add(id);
      finish(202, { location: `${registryUrl}/v2/charts/hashtest/blobs/uploads/${id}` });
      return;
    }
    if (request.method === "PUT" && requestUrl.pathname.startsWith(`${blobPrefix}uploads/`)) {
      const id = requestUrl.pathname.slice(`${blobPrefix}uploads/`.length);
      if (!uploads.has(id)) {
        finish(404);
        return;
      }
      void collectRequest(request).then((data) => {
        uploads.delete(id);
        const digest = requestUrl.searchParams.get("digest") ?? "";
        if (getDigest(data) !== digest) {
          finish(400, {}, "blob digest mismatch");
          return;
        }
        blobs.set(digest, data);
        finish(201, { "docker-content-digest": digest });
      }).catch((error: unknown) => {
        finish(500, {}, error instanceof Error ? error.message : String(error));
      });
      return;
    }
    if (request.method === "PUT" && requestUrl.pathname.startsWith(manifestPrefix)) {
      void collectRequest(request).then((data) => {
        const parsed = JSON.parse(data.toString("utf8")) as { readonly config: { readonly digest: string }; readonly layers: readonly { readonly digest: string }[] };
        if (![parsed.config.digest, ...parsed.layers.map((layer) => layer.digest)].every((digest) => blobs.has(digest))) {
          finish(400, {}, "manifest references a missing blob");
          return;
        }
        const tag = decodeURIComponent(requestUrl.pathname.slice(manifestPrefix.length));
        manifests.set(tag, data);
        manifestDigest = getDigest(data);
        finish(201, { "docker-content-digest": manifestDigest });
      }).catch((error: unknown) => {
        finish(500, {}, error instanceof Error ? error.message : String(error));
      });
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/v2/charts/hashtest/tags/list") {
      finish(200, { "content-type": "application/json" }, JSON.stringify({ name: "charts/hashtest", tags: [...manifests.keys()] }));
      return;
    }
    if (request.method === "GET" && requestUrl.pathname.startsWith(manifestPrefix)) {
      const tag = decodeURIComponent(requestUrl.pathname.slice(manifestPrefix.length));
      const manifest = manifests.get(tag);
      if (!manifest) {
        finish(404);
        return;
      }
      finish(200, {
        "content-type": "application/vnd.oci.image.manifest.v1+json",
        "content-length": String(manifest.length),
        "docker-content-digest": getDigest(manifest),
      }, manifest);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname.startsWith(blobPrefix)) {
      const digest = requestUrl.pathname.slice(blobPrefix.length);
      const blob = blobs.get(digest);
      if (!blob) {
        finish(404);
        return;
      }
      finish(200, { "content-type": "application/octet-stream", "content-length": String(blob.length) }, blob);
      return;
    }
    finish(404, {}, "not found");
  });
  const baseUrl = await listen(server);
  registryUrl = baseUrl;
  const authority = new URL(baseUrl).host;
  return {
    server,
    authority,
    remote: `oci://${authority}/charts`,
    requests,
    blobs,
    manifests,
    get manifestDigest() { return manifestDigest; },
    get tokenRequests() { return tokenRequests; },
  };
}

async function writeRegistryConfig(root: string, authority: string): Promise<string> {
  const configPath = path.join(root, "helm-registry.json");
  const dockerConfigPath = path.join(root, "docker");
  await mkdir(dockerConfigPath, { recursive: true });
  await writeFile(path.join(dockerConfigPath, "config.json"), "{}\n");
  await writeFile(configPath, JSON.stringify({
    auths: { [authority]: { auth: Buffer.from("writer:registry-password").toString("base64") } },
  }));
  return configPath;
}

function getDigest(data: Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function collectRequest(request: import("node:http").IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("server did not bind to a TCP port"));
      else resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function runNode(arguments_: readonly string[], environment: NodeJS.ProcessEnv): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_, { env: environment });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function formatHelmTimestamp(value: Date): string {
  const offsetMinutes = -value.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = offsetMinutes === 0 ? "Z" : `${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, "0")}:${String(absoluteOffset % 60).padStart(2, "0")}`;
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${String(value.getFullYear()).padStart(4, "0")}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}${offset}`;
}
