import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { pullChart } from "../src/repositories/pull.js";
import { packageChart } from "../src/charts/package.js";
import { buildChartDependencies, updateChartDependencies } from "../src/charts/dependency-management.js";
import { parseYamlDocument } from "../src/yaml.js";
import { resolveOciChartVersion } from "../src/registry/oci-registry.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const fixtureDirectory = fileURLToPath(new URL("../../test/fixtures/provenance/", import.meta.url));
const chartArchive = await readFile(path.join(fixtureDirectory, "hashtest-1.2.3.tgz"));
const chartProvenance = await readFile(path.join(fixtureDirectory, "hashtest-1.2.3.tgz.prov"));
const chartConfig = Buffer.from(JSON.stringify({ apiVersion: "v1", name: "hashtest", version: "1.2.3" }));

test("OCI registry rejects responses above its size limit cleanly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-large-response-"));
  const server = createServer((_request, response) => {
    response.on("error", () => {});
    response.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
    response.write(Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
    response.end();
  });
  try {
    const baseUrl = await listen(server);
    const config = await prepareConfig(root);
    const authority = new URL(baseUrl).host;
    await assert.rejects(
      resolveOciChartVersion(`oci://${authority}/charts/hashtest`, "*", {
        registryConfig: config.registryConfig,
        plainHttp: true,
      }),
      /exceeds maximum allowed size of 4194304 bytes/u,
    );
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("OCI registry request timeouts reject cleanly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-timeout-"));
  const server = createServer(() => {});
  try {
    const baseUrl = await listen(server);
    const config = await prepareConfig(root);
    const authority = new URL(baseUrl).host;
    await assert.rejects(
      resolveOciChartVersion(`oci://${authority}/charts/hashtest`, "*", {
        registryConfig: config.registryConfig,
        plainHttp: true,
        timeoutMs: 25,
      }),
      /context deadline exceeded \(Client\.Timeout exceeded while awaiting headers\)/u,
    );
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull downloads OCI charts, selects SemVer tags, and fetches provenance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-pull-"));
  const registry = await startRegistry(root, { includeProvenance: true, includeIndex: true });
  try {
    const config = await prepareConfig(root);
    await withEnvironment({ DOCKER_CONFIG: config.dockerConfigDirectory }, async () => {
    const destination = path.join(root, "downloads");
    const provenanceOutput = path.join(root, "provenance");
    const developOutput = path.join(root, "develop");
    await Promise.all([mkdir(destination), mkdir(provenanceOutput), mkdir(developOutput)]);

    let output = "";
    const downloaded = await pullChart(`${registry.ociReference}:1.2.3`, {
      destination,
      registryConfig: config.registryConfig,
      plainHttp: true,
      onMessage: (message) => output += message,
    });
    assert.equal(downloaded, path.join(destination, "hashtest-1.2.3.tgz"));
    assert.deepEqual(await readFile(downloaded), chartArchive);
    assert.equal(output, `Pulled: ${registry.reference}\nDigest: ${registry.manifestDigest}\n`);

    const constrained = await pullChart(registry.ociReference, {
      destination,
      registryConfig: config.registryConfig,
      plainHttp: true,
      version: "^1.2.0",
    });
    assert.equal(path.basename(constrained), "hashtest-1.2.3.tgz");

    const developed = await pullChart(registry.ociReference, {
      destination: developOutput,
      registryConfig: config.registryConfig,
      plainHttp: true,
      devel: true,
    });
    assert.equal(path.basename(developed), "hashtest-1.3.0-rc.1.tgz");

    const withProvenance = await pullChart(`${registry.ociReference}:1.2.3`, {
      destination: provenanceOutput,
      registryConfig: config.registryConfig,
      plainHttp: true,
      provenance: true,
    });
    assert.deepEqual(await readFile(`${withProvenance}.prov`), chartProvenance);
    const digestDirectory = path.join(root, "digest");
    await mkdir(digestDirectory);
    const digested = await pullChart(`${registry.ociReference}@${registry.manifestDigest}`, {
      destination: digestDirectory,
      registryConfig: config.registryConfig,
      plainHttp: true,
    });
    assert.equal(path.basename(digested), `hashtest@sha256-${registry.manifestDigest.slice("sha256:".length)}.tgz`);
    assert.deepEqual(await readFile(digested), chartArchive);
    assert.match(registry.requests.join("\n"), /\/blobs\/sha256:/u);
    });
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("template loads and verifies OCI chart references", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-template-"));
  const registry = await startRegistry(root, { includeProvenance: true });
  try {
    const config = await prepareConfig(root);
    const result = await runNode([
      cliPath,
      "template",
      "preview",
      `${registry.ociReference}:1.2.3`,
      "--plain-http",
      "--registry-config",
      config.registryConfig,
      "--verify",
      "--keyring",
      path.join(fixtureDirectory, "helm-test-key.pub"),
    ], config.environment);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "\n");
    assert.ok(registry.requests.some((request) => request.startsWith("/v2/charts/hashtest/blobs/")));
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("show reads and verifies an OCI chart archive", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-show-"));
  const registry = await startRegistry(root, { includeProvenance: true });
  try {
    const config = await prepareConfig(root);
    const result = await runNode([
      cliPath,
      "show",
      "chart",
      `${registry.ociReference}:1.2.3`,
      "--registry-config",
      config.registryConfig,
      "--plain-http",
      "--verify",
      "--keyring",
      path.join(fixtureDirectory, "helm-test-key.pub"),
    ], process.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /name: hashtest/u);
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("dependency update and build resolve OCI chart versions and verify provenance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-dependencies-"));
  const registry = await startRegistry(root, { authMode: "bearer", includeProvenance: true });
  try {
    const config = await prepareConfig(root);
    await writeFile(config.registryConfig, JSON.stringify({
      auths: { [registry.authority]: { auth: Buffer.from("reader:registry-password").toString("base64") } },
    }));
    const chartPath = path.join(root, "parent");
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), [
      "apiVersion: v2",
      "name: parent",
      "version: 1.0.0",
      "dependencies:",
      "  - name: hashtest",
      "    version: ^1.0.0",
      `    repository: oci://${registry.authority}/charts`,
      "",
    ].join("\n"));

    let output = "";
    const keyringPath = path.join(fixtureDirectory, "helm-test-key.pub");
    const expectedOutput = `Saving 1 charts
Downloading hashtest from repo oci://${registry.authority}/charts
Pulled: ${registry.reference}
Digest: ${registry.manifestDigest}
Pulled: ${registry.reference}
Digest: ${registry.manifestDigest}
Signed by: Helm Testing (This key should only be used for testing. DO NOT TRUST.) <helm-testing@helm.sh>
Using Key With Fingerprint: 5E615389B53CA37F0EE60BD3843BBF981FC18762
Chart Hash Verified: sha256:c6841b3a895f1444a6738b5d04564a57e860ce42f8519c3be807fb6d9bee7888
Deleting outdated charts
`;
    await updateChartDependencies(chartPath, {
      registryConfig: config.registryConfig,
      plainHttp: true,
      verify: true,
      keyringPath,
      onMessage: (message) => output += message,
    });
    assert.equal(output, expectedOutput);
    const lock = parseYamlDocument(await readFile(path.join(chartPath, "Chart.lock"), "utf8"), "Chart.lock") as {
      dependencies: readonly { readonly name: string; readonly repository: string; readonly version: string }[];
    };
    assert.deepEqual(lock.dependencies, [{
      name: "hashtest",
      repository: `oci://${registry.authority}/charts`,
      version: "1.2.3",
    }]);
    const archivePath = path.join(chartPath, "charts", "hashtest-1.2.3.tgz");
    assert.deepEqual(await readFile(archivePath), chartArchive);

    await rm(archivePath);
    output = "";
    await buildChartDependencies(chartPath, {
      registryConfig: config.registryConfig,
      plainHttp: true,
      skipRefresh: true,
      verify: true,
      keyringPath,
      onMessage: (message) => output += message,
    });
    assert.equal(output, expectedOutput);
    assert.deepEqual(await readFile(archivePath), chartArchive);

    const cliChartPath = path.join(root, "cli-parent");
    await mkdir(cliChartPath);
    await writeFile(path.join(cliChartPath, "Chart.yaml"), [
      "apiVersion: v2",
      "name: cli-parent",
      "version: 1.0.0",
      "dependencies:",
      "  - name: hashtest",
      "    version: 1.2.3",
      `    repository: oci://${registry.authority}/charts`,
      "",
    ].join("\n"));
    const cli = await runNode([
      cliPath,
      "dependency",
      "update",
      cliChartPath,
      "--registry-config", config.registryConfig,
      "--plain-http",
    ], config.environment);
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(await readFile(path.join(cliChartPath, "charts", "hashtest-1.2.3.tgz")), chartArchive);
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("dependency CLI credentials require pass-credentials-all for OCI dependencies", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-dependency-credentials-"));
  const registry = await startRegistry(root, { authMode: "basic", includeProvenance: false });
  try {
    const config = await prepareConfig(root);
    await writeFile(config.registryConfig, JSON.stringify({ auths: {} }));
    const chartPath = path.join(root, "parent");
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), [
      "apiVersion: v2",
      "name: parent",
      "version: 1.0.0",
      "dependencies:",
      "  - name: hashtest",
      "    version: 1.2.3",
      `    repository: oci://${registry.authority}/charts`,
      "",
    ].join("\n"));

    await assert.rejects(updateChartDependencies(chartPath, {
      registryConfig: config.registryConfig,
      plainHttp: true,
      username: "reader",
      password: "registry-password",
    }));

    await updateChartDependencies(chartPath, {
      registryConfig: config.registryConfig,
      plainHttp: true,
      username: "reader",
      password: "registry-password",
      passCredentialsAll: true,
    });
    assert.deepEqual(await readFile(path.join(chartPath, "charts", "hashtest-1.2.3.tgz")), chartArchive);
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull authenticates OCI bearer challenges with Helm registry credentials", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-bearer-"));
  const registry = await startRegistry(root, { authMode: "bearer", includeProvenance: false });
  try {
    const config = await prepareConfig(root);
    await withEnvironment({ DOCKER_CONFIG: config.dockerConfigDirectory }, async () => {
    await writeFile(config.registryConfig, JSON.stringify({
      auths: { [registry.authority]: { auth: Buffer.from("reader:registry-password").toString("base64") } },
    }));
    const destination = path.join(root, "downloads");
    await mkdir(destination);
    const downloaded = await pullChart(`${registry.ociReference}:1.2.3`, {
      destination,
      registryConfig: config.registryConfig,
      plainHttp: true,
    });
    assert.deepEqual(await readFile(downloaded), chartArchive);
    assert.equal(registry.tokenRequests, 1);
    assert.ok(registry.requests.filter((request) => request !== "/token").length >= 4);

    const cliDestination = path.join(root, "cli");
    await mkdir(cliDestination);
    const cli = await runNode([
      cliPath,
      "pull",
      `${registry.ociReference}:1.2.3`,
      "--destination", cliDestination,
      "--registry-config", config.registryConfig,
      "--plain-http",
    ], config.environment);
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(await readFile(path.join(cliDestination, "hashtest-1.2.3.tgz")), chartArchive);
    assert.match(cli.stdout, /Pulled: .*\/charts\/hashtest:1\.2\.3\nDigest: sha256:/u);
    });
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull uses Docker credential helpers for OCI Basic challenges", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-helper-"));
  const registry = await startRegistry(root, { authMode: "basic", includeProvenance: false });
  try {
    const config = await prepareConfig(root);
    await withEnvironment({ DOCKER_CONFIG: config.dockerConfigDirectory }, async () => {
    const helperDirectory = path.join(root, "bin");
    await mkdir(helperDirectory);
    const helperPath = path.join(helperDirectory, "docker-credential-test");
    await writeFile(helperPath, "#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write(JSON.stringify({ServerURL:'local',Username:'reader',Secret:'registry-password'})));\n");
    await chmod(helperPath, 0o755);
    await writeFile(config.registryConfig, JSON.stringify({ credHelpers: { [registry.authority]: "test" } }));
    const destination = path.join(root, "downloads");
    await mkdir(destination);
    await withEnvironment({ PATH: `${helperDirectory}${path.delimiter}${process.env.PATH ?? ""}` }, async () => {
      const downloaded = await pullChart(`${registry.ociReference}:1.2.3`, {
        destination,
        registryConfig: config.registryConfig,
        plainHttp: true,
      });
      assert.deepEqual(await readFile(downloaded), chartArchive);
    });
    });
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull validates OCI manifests and referenced blob digests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-invalid-"));
  const registry = await startRegistry(root, { includeProvenance: false, tamperChartBlob: true });
  try {
    const config = await prepareConfig(root);
    await withEnvironment({ DOCKER_CONFIG: config.dockerConfigDirectory }, async () => {
    const destination = path.join(root, "downloads");
    await mkdir(destination);
    await assert.rejects(
      pullChart(`${registry.ociReference}:1.2.3`, {
        destination,
        registryConfig: config.registryConfig,
        plainHttp: true,
      }),
      { message: 'failed to perform "Push" on destination: mismatched digest' },
    );
    });
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull reports optional and required OCI provenance with Helm-compatible artifacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-missing-prov-"));
  const registry = await startRegistry(root, { includeProvenance: false });
  try {
    const config = await prepareConfig(root);
    await withEnvironment({ DOCKER_CONFIG: config.dockerConfigDirectory }, async () => {
      const optionalDirectory = path.join(root, "optional");
      const requiredDirectory = path.join(root, "required");
      await Promise.all([mkdir(optionalDirectory), mkdir(requiredDirectory)]);
      let output = "";
      await pullChart(`${registry.ociReference}:1.2.3`, {
        destination: optionalDirectory,
        registryConfig: config.registryConfig,
        plainHttp: true,
        provenance: true,
        onMessage: (message) => output += message,
      });
      assert.equal(output,
        `Pulled: ${registry.reference}\nDigest: ${registry.manifestDigest}\n` +
        `WARNING: Verification not found for ${registry.ociReference}:1.2.3: manifest does not contain a layer with mediatype application/vnd.cncf.helm.chart.provenance.v1.prov\n`);

      await assert.rejects(pullChart(`${registry.ociReference}:1.2.3`, {
        destination: requiredDirectory,
        registryConfig: config.registryConfig,
        plainHttp: true,
        verify: true,
      }), (error: unknown) => error instanceof Error && error.message === `failed to fetch provenance "oci://${registry.authority}/charts/hashtest:1.2.3.prov"`);
      assert.deepEqual((await readdir(requiredDirectory)).sort(), ["hashtest-1.2.3.tgz"]);
    });
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull preserves SemVer build metadata in archive names and normalizes OCI tags", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-oci-build-metadata-"));
  const sourceDirectory = path.join(root, "source");
  await mkdir(sourceDirectory);
  await writeFile(path.join(sourceDirectory, "Chart.yaml"), "apiVersion: v2\nname: hashtest\nversion: 1.2.3+build\ndescription: Build metadata chart\n");
  await writeFile(path.join(sourceDirectory, "values.yaml"), "{}\n");
  const packagedPath = await packageChart(sourceDirectory, { destination: root });
  const archive = await readFile(packagedPath);
  const config = Buffer.from(JSON.stringify({ apiVersion: "v2", name: "hashtest", version: "1.2.3+build", description: "Build metadata chart" }));
  const registry = await startRegistry(root, {
    includeProvenance: false,
    chartArchive: archive,
    chartConfig: config,
    tags: ["1.2.3_build"],
  });
  try {
    const options = await prepareConfig(root);
    await withEnvironment({ DOCKER_CONFIG: options.dockerConfigDirectory }, async () => {
      const destination = path.join(root, "downloads");
      await mkdir(destination);
      let output = "";
      const downloaded = await pullChart(registry.ociReference, {
        destination,
        registryConfig: options.registryConfig,
        plainHttp: true,
        version: "1.2.3+build",
        onMessage: (message) => output += message,
      });
      assert.equal(path.basename(downloaded), "hashtest-1.2.3+build.tgz");
      assert.deepEqual(await readFile(downloaded), archive);
      assert.equal(output,
        `Pulled: ${registry.authority}/charts/hashtest:1.2.3_build\n` +
        `Digest: ${registry.manifestDigest}\n` +
        `${registry.reference.replace(":1.2.3", ":1.2.3_build")} contains an underscore.\n` +
        `\nOCI artifact references (e.g. tags) do not support the plus sign (+). To support\n` +
        `storing semantic versions, Helm adopts the convention of changing plus (+) to\n` +
        `an underscore (_) in chart version tags when pushing to a registry and back to\n` +
        `a plus (+) when pulling from a registry.\n`);
      await assert.rejects(pullChart(`${registry.ociReference}:1.2.3+build`, {
        destination,
        registryConfig: options.registryConfig,
        plainHttp: true,
      }), /invalid reference: invalid tag "1\.2\.3\+build"/u);
    });
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

interface RegistryOptions {
  readonly authMode?: "basic" | "bearer";
  readonly includeProvenance: boolean;
  readonly includeIndex?: boolean;
  readonly tamperChartBlob?: boolean;
  readonly chartArchive?: Buffer;
  readonly chartConfig?: Buffer;
  readonly tags?: readonly string[];
}

interface RegistryHarness {
  readonly server: Server;
  readonly ociReference: string;
  readonly reference: string;
  readonly authority: string;
  readonly manifestDigest: string;
  readonly requests: string[];
  readonly tokenRequests: number;
}

async function startRegistry(_root: string, options: RegistryOptions): Promise<RegistryHarness> {
  const archiveData = options.chartArchive ?? chartArchive;
  const configData = options.chartConfig ?? chartConfig;
  const provenanceData = options.includeProvenance ? chartProvenance : undefined;
  const chartDescriptor = makeDescriptor("application/vnd.cncf.helm.chart.content.v1.tar+gzip", archiveData);
  const configDescriptor = makeDescriptor("application/vnd.cncf.helm.config.v1+json", configData);
  const provenanceDescriptor = makeDescriptor("application/vnd.cncf.helm.chart.provenance.v1.prov", chartProvenance);
  const blobs = new Map<string, Buffer>([
    [chartDescriptor.digest, archiveData],
    [configDescriptor.digest, configData],
    ...(provenanceData === undefined ? [] : [[provenanceDescriptor.digest, provenanceData] as const]),
  ]);
  const chartManifest = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: configDescriptor,
    layers: options.includeProvenance ? [chartDescriptor, provenanceDescriptor] : [chartDescriptor],
  }));
  const chartManifestDescriptor = makeDescriptor("application/vnd.oci.image.manifest.v1+json", chartManifest);
  const manifest = options.includeIndex
    ? Buffer.from(JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [chartManifestDescriptor],
    }))
    : chartManifest;
  const manifestDigest = digest(manifest);
  const requests: string[] = [];
  let tokenRequests = 0;
  let registryUrl = "";
  const server = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", registryUrl || "http://127.0.0.1");
    requests.push(requestUrl.pathname);
    if (requestUrl.pathname === "/token") {
      tokenRequests += 1;
      const expected = `Basic ${Buffer.from("reader:registry-password").toString("base64")}`;
      if (request.headers.authorization !== expected || requestUrl.searchParams.get("scope") !== "repository:charts/hashtest:pull") {
        response.writeHead(401).end(JSON.stringify({ error: "invalid token credentials" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "registry-token" }));
      return;
    }
    if (options.authMode === "basic") {
      const expected = `Basic ${Buffer.from("reader:registry-password").toString("base64")}`;
      if (request.headers.authorization !== expected) {
        response.writeHead(401, { "www-authenticate": 'Basic realm="local-registry"' }).end();
        return;
      }
    } else if (options.authMode === "bearer" && request.headers.authorization !== "Bearer registry-token") {
      response.writeHead(401, {
        "www-authenticate": `Bearer realm="${registryUrl}/token",service="local-registry",scope="repository:charts/hashtest:pull"`,
      }).end();
      return;
    }
    if (requestUrl.pathname === "/v2/charts/hashtest/tags/list") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "charts/hashtest", tags: options.tags ?? ["0.9.0", "1.3.0-rc.1", "1.2.3"] }));
      return;
    }
    if (requestUrl.pathname.startsWith("/v2/charts/hashtest/manifests/")) {
      const reference = decodeURIComponent(requestUrl.pathname.slice("/v2/charts/hashtest/manifests/".length));
      const requestedManifest = options.includeIndex && reference === chartManifestDescriptor.digest ? chartManifest : manifest;
      const requestedDigest = digest(requestedManifest);
      response.writeHead(200, {
        "content-type": options.includeIndex && requestedManifest === manifest
          ? "application/vnd.oci.image.index.v1+json"
          : "application/vnd.oci.image.manifest.v1+json",
        "docker-content-digest": requestedDigest,
      }).end(requestedManifest);
      return;
    }
    if (requestUrl.pathname.startsWith("/v2/charts/hashtest/blobs/")) {
      const key = decodeURIComponent(requestUrl.pathname.slice("/v2/charts/hashtest/blobs/".length));
      const data = blobs.get(key);
      if (!data) {
        response.writeHead(404).end(JSON.stringify({ errors: [{ code: "BLOB_UNKNOWN" }] }));
        return;
      }
      const body = options.tamperChartBlob && key === chartDescriptor.digest
        ? Buffer.from(data.map((value, index) => index === 0 ? value ^ 0xff : value))
        : data;
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
      return;
    }
    response.writeHead(404).end(JSON.stringify({ errors: [{ code: "UNKNOWN" }] }));
  });
  const baseUrl = await listen(server);
  registryUrl = baseUrl;
  const authority = new URL(baseUrl).host;
  const ociReference = `oci://${authority}/charts/hashtest`;
  return {
    server,
    ociReference,
    reference: `${authority}/charts/hashtest:1.2.3`,
    authority,
    manifestDigest,
    requests,
    get tokenRequests() { return tokenRequests; },
  };
}

function makeDescriptor(mediaType: string, data: Buffer): { mediaType: string; digest: string; size: number } {
  return { mediaType, digest: digest(data), size: data.length };
}

function digest(data: Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

async function prepareConfig(root: string): Promise<{ registryConfig: string; dockerConfigDirectory: string; environment: NodeJS.ProcessEnv }> {
  const registryConfig = path.join(root, "helm-registry.json");
  const dockerConfigDirectory = path.join(root, "docker");
  await mkdir(dockerConfigDirectory);
  await writeFile(registryConfig, "{}");
  await writeFile(path.join(dockerConfigDirectory, "config.json"), "{}");
  return {
    registryConfig,
    dockerConfigDirectory,
    environment: { ...process.env, DOCKER_CONFIG: dockerConfigDirectory },
  };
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

async function withEnvironment(values: Record<string, string>, action: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
