import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { formatChartRepositorySearchResults, searchChartRepositories } from "../src/repositories/search.js";
import { pullChart } from "../src/repositories/pull.js";
import { packageChart } from "../src/charts/package.js";
import { parseYamlDocument } from "../src/yaml.js";
import { updateChartRepositories } from "../src/repositories/repositories.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("search repo follows Helm scoring, version filters, and output formats", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-search-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  try {
    await mkdir(cachePath);
    await writeFile(configPath, "repositories:\n- name: local\n  url: https://charts.example.test\n");
    await writeFile(path.join(cachePath, "local-index.yaml"), `apiVersion: v1
generated: "2026-12-19T00:00:00Z"
entries:
  nginx:
  - apiVersion: v2
    name: nginx
    version: 2.0.0-alpha.1
    appVersion: beta
    description: Pre-release web server
    keywords: [server]
    urls: [nginx-2.0.0-alpha.1.tgz]
  - apiVersion: v2
    name: nginx
    version: 1.2.3
    appVersion: "1.24.0"
    description: A web server
    keywords: [server, proxy]
    urls: [nginx-1.2.3.tgz]
  redis:
  - apiVersion: v2
    name: redis
    version: 7.0.0
    appVersion: "7.0"
    description: In-memory data store
    keywords: [database]
    urls: [redis-7.0.0.tgz]
`);

    const all = await searchChartRepositories([], { repositoryConfig: configPath, repositoryCache: cachePath });
    assert.deepEqual(all.map((result) => [result.name, result.chart.version]), [["local/nginx", "1.2.3"], ["local/redis", "7.0.0"]]);
    const byDescription = await searchChartRepositories(["server"], { repositoryConfig: configPath, repositoryCache: cachePath });
    assert.deepEqual(byDescription.map((result) => [result.name, result.score]), [["local/nginx", 2]]);
    const byKeyword = await searchChartRepositories(["proxy"], { repositoryConfig: configPath, repositoryCache: cachePath });
    assert.deepEqual(byKeyword.map((result) => [result.name, result.score]), [["local/nginx", 3]]);
    const prereleases = await searchChartRepositories(["nginx"], {
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      versions: true,
      devel: true,
    });
    assert.deepEqual(prereleases.map((result) => result.chart.version), ["2.0.0-alpha.1", "1.2.3"]);
    const constrained = await searchChartRepositories(["nginx"], {
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      version: "^1.0.0",
    });
    assert.deepEqual(constrained.map((result) => result.chart.version), ["1.2.3"]);

    const json = formatChartRepositorySearchResults(byDescription, { output: "json" });
    assert.equal(json, '[{"name":"local/nginx","version":"1.2.3","app_version":"1.24.0","description":"A web server"}]\n');
    const yaml = formatChartRepositorySearchResults(byDescription, { output: "yaml" });
    assert.equal((parseYamlDocument(yaml, "search result") as unknown[]).length, 1);

    const cli = await runNode([cliPath, "search", "repo", "nginx", "--output=json", "--repository-config", configPath, "--repository-cache", cachePath], process.env);
    assert.equal(cli.status, 0);
    assert.equal(cli.stdout, '[{"name":"local/nginx","version":"1.2.3","app_version":"1.24.0","description":"A web server"}]\n');
    const failedSearch = await runNode([cliPath, "search", "repo", "absent", "--fail-on-no-result", "--repository-config", configPath, "--repository-cache", cachePath], process.env);
    assert.equal(failedSearch.status, 1);
    assert.match(failedSearch.stderr, /Error: no results found/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("search repo uses Go RE2 syntax and diagnostics", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-search-regexp-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  const options = { repositoryConfig: configPath, repositoryCache: cachePath, regexp: true };
  try {
    await mkdir(cachePath);
    await writeFile(configPath, "repositories:\n- name: local\n  url: https://charts.example.test\n");
    await writeFile(path.join(cachePath, "local-index.yaml"), `apiVersion: v1
entries:
  sample:
  - name: sample
    version: 1.0.0
    urls: [sample-1.0.0.tgz]
`);

    const exactName = await searchChartRepositories(["^sample"], options);
    assert.deepEqual(exactName.map((result) => result.name), ["local/sample"]);
    await assert.rejects(
      searchChartRepositories(["["], options),
      (error: unknown) => error instanceof Error && error.message === "error parsing regexp: missing closing ]: `[`",
    );
    await assert.rejects(
      searchChartRepositories(["(?=sample)"], options),
      (error: unknown) => error instanceof Error && error.message === "error parsing regexp: invalid or unsupported Perl syntax: `(?=`",
    );

    const cli = await runNode([
      cliPath,
      "search",
      "repo",
      "[",
      "--regexp",
      "--repository-config",
      configPath,
      "--repository-cache",
      cachePath,
    ], process.env);
    assert.equal(cli.status, 1);
    assert.equal(cli.stderr, "Error: error parsing regexp: missing closing ]: `[`\n");

    await writeFile(path.join(cachePath, "local-index.yaml"), "apiVersion: v1\nentries: {}\n");
    await assert.rejects(
      searchChartRepositories(["["], options),
      (error: unknown) => error instanceof Error && error.message === "error parsing regexp: missing closing ]: `[`",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("search repo uses Go simple Unicode lowercase matching", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-search-unicode-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  const options = { repositoryConfig: configPath, repositoryCache: cachePath };
  const unicode17Upper = String.fromCodePoint(0xa7ce, 0xa7d2, 0xa7d4, 0x16ea0, 0x16eb8);
  const unicode17Lower = String.fromCodePoint(0xa7cf, 0xa7d3, 0xa7d5, 0x16ebb, 0x16ed3);
  const unicode17Printable = String.fromCodePoint(0x323b0);
  try {
    await mkdir(cachePath);
    await writeFile(configPath, "repositories:\n- name: local\n  url: https://charts.example.test\n");
    await writeFile(path.join(cachePath, "local-index.yaml"), `apiVersion: v1
entries:
  sample:
  - name: sample
    version: 1.0.0
    description: İstanbul Σίσυφος ẞeta ${unicode17Upper} ${unicode17Printable}
    urls: [sample-1.0.0.tgz]
`);

    const dottedCapitalI = await searchChartRepositories(["istanbul"], options);
    assert.deepEqual(dottedCapitalI.map((result) => result.name), ["local/sample"]);
    const capitalSigma = await searchChartRepositories(["ΣΊΣΥΦΟΣ"], options);
    assert.deepEqual(capitalSigma, []);
    const decomposedDottedI = await searchChartRepositories(["i\u0307stanbul"], options);
    assert.deepEqual(decomposedDottedI, []);
    const sharpS = await searchChartRepositories(["sseta"], options);
    assert.deepEqual(sharpS, []);
    const capitalSharpS = await searchChartRepositories(["ßeta"], options);
    assert.deepEqual(capitalSharpS.map((result) => result.name), ["local/sample"]);
    const unicode17Letters = await searchChartRepositories([unicode17Lower], options);
    assert.deepEqual(unicode17Letters.map((result) => result.name), ["local/sample"]);
    const unicode17Cjk = await searchChartRepositories([unicode17Printable], options);
    assert.deepEqual(unicode17Cjk.map((result) => result.name), ["local/sample"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("search repo skips invalid chart entries and reports them on stderr", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-search-invalid-index-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  try {
    await mkdir(cachePath);
    await writeFile(configPath, "repositories:\n- name: local\n  url: https://charts.example.test\n");
    await writeFile(path.join(cachePath, "local-index.yaml"), `apiVersion: v1
entries:
  sample:
  - apiVersion: v2
    name: sample
    version: 9.9.9
    type: plugin
    urls: [sample-9.9.9.tgz]
  - apiVersion: v2
    name: sample
    version: 1.0.0
    type: application
    urls: [sample-1.0.0.tgz]
`);

    const cli = await runNode([
      cliPath,
      "search",
      "repo",
      "sample",
      "--output=json",
      "--repository-config",
      configPath,
      "--repository-cache",
      cachePath,
    ], process.env);
    assert.equal(cli.status, 0);
    assert.equal(cli.stdout, '[{"name":"local/sample","version":"1.0.0","app_version":"","description":""}]\n');
    assert.match(cli.stderr, /skipping loading invalid entry.*chart\.metadata\.type must be application or library/u);

    await writeFile(path.join(cachePath, "local-index.yaml"), `apiVersion: v1
entries:
  sample:
  - name: sample
    version: 1.0.0
    extension: custom
`);
    const corrupt = await runNode([
      cliPath,
      "search",
      "repo",
      "sample",
      "--output=json",
      "--repository-config",
      configPath,
      "--repository-cache",
      cachePath,
    ], process.env);
    assert.equal(corrupt.status, 0);
    assert.equal(corrupt.stdout, "[]\n");
    assert.match(corrupt.stderr, /repo is corrupt or missing.*unknown field \\"extension\\"/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("search repo orders and constrains Helm-compatible partial chart versions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-search-partial-version-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  try {
    await mkdir(cachePath);
    await writeFile(configPath, "repositories:\n- name: local\n  url: https://charts.example.test\n");
    await writeFile(path.join(cachePath, "local-index.yaml"), `apiVersion: v1
entries:
  sample:
  - name: sample
    version: "1.2"
    urls: [sample-1.2.tgz]
  - name: sample
    version: 1.1.9
    urls: [sample-1.1.9.tgz]
`);

    const options = { repositoryConfig: configPath, repositoryCache: cachePath };
    const latest = await searchChartRepositories(["sample"], options);
    assert.deepEqual(latest.map((result) => result.chart.version), ["1.2"]);
    const allVersions = await searchChartRepositories(["sample"], { ...options, versions: true });
    assert.deepEqual(allVersions.map((result) => result.chart.version), ["1.2", "1.1.9"]);
    const constrained = await searchChartRepositories(["sample"], { ...options, version: "^1.2.0" });
    assert.deepEqual(constrained.map((result) => result.chart.version), ["1.2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pull selects a Helm-compatible partial chart version from a repository index", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-pull-partial-version-"));
  const chartPath = path.join(root, "chart");
  const destination = path.join(root, "downloads");
  let archive = Buffer.alloc(0);
  const server = createServer((request, response) => {
    if (request.url === "/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end(`apiVersion: v1
entries:
  sample:
  - name: sample
    version: "1.2"
    urls: [sample-1.2.tgz]
  - name: sample
    version: 1.1.9
    urls: [sample-1.1.9.tgz]
`);
    } else if (request.url === "/sample-1.2.tgz") {
      response.writeHead(200, { "content-type": "application/gzip" });
      response.end(archive);
    } else {
      response.writeHead(404).end("not found");
    }
  });
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), 'apiVersion: v2\nname: sample\nversion: "1.2"\n');
    const packaged = await packageChart(chartPath, { destination: root });
    archive = await readFile(packaged);
    const repositoryUrl = await listen(server);
    await mkdir(destination);

    const downloadedPath = await pullChart("sample", { repositoryUrl, destination });
    assert.equal(downloadedPath, path.join(destination, "sample-1.2.tgz"));
    assert.deepEqual(await readFile(downloadedPath), archive);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull saves the selected archive without validating its chart metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-pull-metadata-parity-"));
  const chartPath = path.join(root, "chart");
  const destination = path.join(root, "downloads");
  const untarDestination = path.join(root, "untar");
  let archive = Buffer.alloc(0);
  const server = createServer((request, response) => {
    if (request.url === "/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end(`apiVersion: v1
entries:
  sample:
  - name: sample
    version: "1.2"
    urls: [sample-1.2.tgz]
`);
    } else if (request.url === "/sample-1.2.tgz") {
      response.writeHead(200, { "content-type": "application/gzip" });
      response.end(archive);
    } else {
      response.writeHead(404).end("not found");
    }
  });
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), 'apiVersion: v2\nname: other\nversion: "9.0"\n');
    const packaged = await packageChart(chartPath, { destination: root });
    archive = await readFile(packaged);
    const repositoryUrl = await listen(server);
    await mkdir(destination);
    await mkdir(untarDestination);

    const downloadedPath = await pullChart("sample", { repositoryUrl, destination });
    assert.equal(downloadedPath, path.join(destination, "sample-1.2.tgz"));
    assert.deepEqual(await readFile(downloadedPath), archive);

    const extractedPath = await pullChart("sample", {
      repositoryUrl,
      destination: untarDestination,
      untar: true,
    });
    assert.equal(extractedPath, path.join(untarDestination, "other"));
    assert.equal(await readFile(path.join(extractedPath, "Chart.yaml"), "utf8"), 'apiVersion: v2\nname: other\nversion: "9.0"\n');
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("pull downloads repository and direct HTTP(S) charts, verifies digests, and safely extracts archives", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-pull-"));
  const chartPath = path.join(root, "source-chart");
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  const archivePath = path.join(root, "sample-1.2.3.tgz");
  let chartArchiveRequests = 0;
  let provenanceRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end(indexContents);
    } else if (request.url === "/charts/sample-1.2.3.tgz") {
      chartArchiveRequests += 1;
      response.writeHead(200, { "content-type": "application/gzip" });
      response.end(archive);
    } else if (request.url === "/charts/sample-1.2.3.tgz.prov") {
      provenanceRequests += 1;
      response.writeHead(404).end("not found");
    } else {
      response.writeHead(404);
      response.end("not found");
    }
  });
  let archive = Buffer.alloc(0);
  let indexContents = "";
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndescription: Sample\n");
    await writeFile(path.join(chartPath, "values.yaml"), "replicaCount: 2\n");
    await writeFile(path.join(chartPath, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n");
    const packaged = await packageChart(chartPath, { destination: root });
    archive = await readFile(packaged);
    const digest = createHash("sha256").update(archive).digest("hex");
    indexContents = `apiVersion: v1
entries:
  sample:
  - apiVersion: v2
    name: sample
    version: 1.2.3
    description: Sample
    digest: ${digest}
    urls: [charts/sample-1.2.3.tgz]
`;
    const repositoryUrl = await listen(server);
    await writeFile(configPath, `repositories:\n- name: local\n  url: ${repositoryUrl}\n  username: pull-user\n  password: pull-password\n`);
    await updateChartRepositories([], { repositoryConfig: configPath, repositoryCache: cachePath });

    const outputDirectory = path.join(root, "downloads");
    await mkdir(outputDirectory);
    const downloadedPath = await pullChart("local/sample", {
      destination: outputDirectory,
      repositoryConfig: configPath,
      repositoryCache: cachePath,
    });
    assert.equal(downloadedPath, path.join(outputDirectory, "sample-1.2.3.tgz"));
    assert.deepEqual(await readFile(downloadedPath), archive);

    const directDirectory = path.join(root, "direct");
    await mkdir(directDirectory);
    const directPath = await pullChart(`${repositoryUrl}/charts/sample-1.2.3.tgz`, { destination: directDirectory });
    assert.deepEqual(await readFile(directPath), archive);

    const contentCache = path.join(root, "content-cache");
    const cachedDirectory = path.join(root, "cached-downloads");
    await mkdir(cachedDirectory);
    const archiveRequestsBeforeCache = chartArchiveRequests;
    const cacheMissPath = await pullChart("local/sample", {
      destination: cachedDirectory,
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      contentCache,
      contentCacheMode: "read-write",
    });
    assert.deepEqual(await readFile(cacheMissPath), archive);
    assert.equal(chartArchiveRequests, archiveRequestsBeforeCache + 1);

    const cacheHitDirectory = path.join(root, "cache-hit-downloads");
    await mkdir(cacheHitDirectory);
    const cacheHitPath = await pullChart("local/sample", {
      destination: cacheHitDirectory,
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      contentCache,
      contentCacheMode: "read",
    });
    assert.deepEqual(await readFile(cacheHitPath), archive);
    assert.equal(chartArchiveRequests, archiveRequestsBeforeCache + 1);

    const directReadOnlyCache = path.join(root, "direct-read-only-cache");
    const directReadOnlyDirectory = path.join(root, "direct-read-only-downloads");
    await mkdir(directReadOnlyDirectory);
    const cacheDirectory = path.join(directReadOnlyCache, digest.slice(0, 2));
    await mkdir(cacheDirectory, { recursive: true });
    await writeFile(path.join(cacheDirectory, `${digest}.prov`), Buffer.from("cached provenance"));
    const messages: string[] = [];
    await pullChart(`${repositoryUrl}/charts/sample-1.2.3.tgz`, {
      destination: directReadOnlyDirectory,
      contentCache: directReadOnlyCache,
      contentCacheMode: "read",
      provenance: true,
      onMessage: (message) => messages.push(message),
    });
    assert.equal(chartArchiveRequests, archiveRequestsBeforeCache + 2);
    assert.equal(provenanceRequests, 1);
    assert.match(messages.join(""), /Verification not found/u);
    await assert.rejects(access(path.join(directReadOnlyCache, digest.slice(0, 2), `${digest}.chart`)), { code: "ENOENT" });

    const damagedCache = path.join(root, "damaged-cache");
    await mkdir(damagedCache);
    await writeFile(path.join(damagedCache, digest.slice(0, 2)), "not a directory");
    const requestsBeforeDamagedCache = chartArchiveRequests;
    await pullChart("local/sample", {
      destination: cacheHitDirectory,
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      contentCache: damagedCache,
      contentCacheMode: "read",
    });
    assert.equal(chartArchiveRequests, requestsBeforeDamagedCache + 1);
    await assert.rejects(pullChart("local/sample", {
      destination: cacheHitDirectory,
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      contentCache: damagedCache,
      contentCacheMode: "read-write",
    }), /ENOTDIR/u);
    assert.equal(chartArchiveRequests, requestsBeforeDamagedCache + 1);

    const pluginDirectory = path.join(root, "getter-plugins");
    const pluginPath = path.join(pluginDirectory, "fixture-getter");
    await mkdir(pluginPath, { recursive: true });
    await writeFile(path.join(pluginPath, "plugin.yaml"), [
      "apiVersion: v1",
      "name: fixture-getter",
      "version: 1.0.0",
      "type: getter/v1",
      "runtime: subprocess",
      "config:",
      "  protocols: [fixture]",
      "runtimeConfig:",
      "  protocolCommands:",
      "  - protocols: [fixture]",
      "    platformCommand:",
      "    - command: getter.mjs",
      "      args: [\"" + archivePath + "\"]",
      "",
    ].join("\n"));
    await writeFile(path.join(pluginPath, "getter.mjs"), `#!${process.execPath}\nimport { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(process.argv[2]));\n`, { mode: 0o755 });
    const pluginPullDirectory = path.join(root, "plugin-pull");
    await mkdir(pluginPullDirectory);
    const pluginPullPath = await pullChart("fixture://bucket/sample-1.2.3.tgz", {
      destination: pluginPullDirectory,
      pluginsDirectory: pluginDirectory,
    });
    assert.deepEqual(await readFile(pluginPullPath), archive);
    const missingDestination = path.join(root, "missing-download-directory");
    await assert.rejects(
      pullChart(`${repositoryUrl}/charts/sample-1.2.3.tgz`, { destination: missingDestination }),
      /ENOENT/u,
    );
    await assert.rejects(access(missingDestination), { code: "ENOENT" });

    const repositoryUrlDirectory = path.join(root, "repo-url");
    await mkdir(repositoryUrlDirectory);
    const repositoryPullPath = await pullChart("sample", {
      repositoryUrl,
      destination: repositoryUrlDirectory,
      version: "^1.0.0",
    });
    assert.deepEqual(await readFile(repositoryPullPath), archive);

    const extracted = await pullChart("local/sample", {
      destination: root,
      untar: true,
      untarDirectory: "extracted",
      repositoryConfig: configPath,
      repositoryCache: cachePath,
    });
    assert.equal(extracted, path.join(root, "extracted", "sample"));
    assert.equal(await readFile(path.join(extracted, "values.yaml"), "utf8"), "replicaCount: 2\n");
    const extractedToNewDestination = await pullChart("local/sample", {
      destination: path.join(root, "new-extraction-directory"),
      untar: true,
      repositoryConfig: configPath,
      repositoryCache: cachePath,
    });
    assert.equal(extractedToNewDestination, path.join(root, "new-extraction-directory", "sample"));
    await assert.rejects(
      pullChart("local/sample", {
        destination: root,
        untar: true,
        untarDirectory: "extracted",
        repositoryConfig: configPath,
        repositoryCache: cachePath,
      }),
      /already exists/u,
    );

    const cliDirectory = path.join(root, "cli");
    await mkdir(cliDirectory);
    const cli = await runNode([cliPath, "pull", "local/sample", "--destination", cliDirectory, "--repository-config", configPath, "--repository-cache", cachePath], process.env);
    assert.equal(cli.status, 0);
    assert.deepEqual(await readFile(path.join(cliDirectory, "sample-1.2.3.tgz")), archive);

    indexContents = indexContents.replace(digest, "f".repeat(64));
    await writeFile(path.join(cachePath, "local-index.yaml"), indexContents);
    await assert.rejects(
      pullChart("local/sample", { destination: outputDirectory, repositoryConfig: configPath, repositoryCache: cachePath }),
      /downloaded content digest mismatched: expected sha256:f{64}, got sha256:/u,
    );
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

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

function runNode(arguments_: readonly string[], env: NodeJS.ProcessEnv): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}
