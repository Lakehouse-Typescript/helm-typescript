import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import "./isolated-home.js";
import { buildChartDependencies, updateChartDependencies } from "../src/charts/dependency-management.js";
import { loadChart } from "../src/charts/chart.js";
import { packageChart } from "../src/charts/package.js";
import { parseYamlDocument } from "../src/yaml.js";
import { writeCachedContent } from "../src/repositories/content-cache.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const provenanceFixtureDirectory = fileURLToPath(new URL("../../test/fixtures/provenance/", import.meta.url));

test("dependency update resolves local charts, writes a Helm lock digest, and packages the chart", async () => {
  const parent = await createLocalDependencyChart();
  try {
    const messages: string[] = [];
    await updateChartDependencies(parent.chartPath, { onMessage: (message) => messages.push(message) });
    assert.equal(messages.join(""), "Saving 1 charts\nDeleting outdated charts\n");

    const lock = parseYamlDocument(await readFile(path.join(parent.chartPath, "Chart.lock"), "utf8"), "Chart.lock") as {
      dependencies: readonly { readonly name: string; readonly repository: string; readonly version: string }[];
      digest: string;
      generated: string;
    };
    assert.deepEqual(lock.dependencies, [{ name: "child", repository: "file://../dependency", version: "1.2.3" }]);
    assert.equal(lock.digest, "sha256:620c819f4592f00511ac66bab964ededc7eb4ea3badc0f532f487d269bf0cf35");
    assert.match(lock.generated, /^\d{4}-\d{2}-\d{2}T/u);

    const child = await loadChart(path.join(parent.chartPath, "charts", "child-1.2.3.tgz"));
    assert.equal(child.metadata.name, "child");
    assert.equal(child.metadata.version, "1.2.3");
  } finally {
    await rm(parent.root, { recursive: true, force: true });
  }
});

test("dependency build recreates locked packages without changing the lock file", async () => {
  const parent = await createLocalDependencyChart();
  try {
    await updateChartDependencies(parent.chartPath);
    const archivePath = path.join(parent.chartPath, "charts", "child-1.2.3.tgz");
    const archive = await readFile(archivePath);
    const lock = await readFile(path.join(parent.chartPath, "Chart.lock"));
    await rm(archivePath);

    const messages: string[] = [];
    await buildChartDependencies(parent.chartPath, { onMessage: (message) => messages.push(message) });
    assert.equal(messages.join(""), "Saving 1 charts\nDeleting outdated charts\n");
    assert.deepEqual(await readFile(archivePath), archive);
    assert.deepEqual(await readFile(path.join(parent.chartPath, "Chart.lock")), lock);
  } finally {
    await rm(parent.root, { recursive: true, force: true });
  }
});

test("dependency build falls back to update without a lock and detects out-of-sync metadata", async () => {
  const parent = await createLocalDependencyChart();
  try {
    await buildChartDependencies(parent.chartPath);
    assert.equal(await readFile(path.join(parent.chartPath, "charts", "child-1.2.3.tgz")).then((data) => data.length > 0), true);

    await writeFile(path.join(parent.chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: ^2.0.0\n    repository: file://../dependency\n");
    await assert.rejects(buildChartDependencies(parent.chartPath), /out of sync with the dependencies file \(Chart.yaml\)/u);
  } finally {
    await rm(parent.root, { recursive: true, force: true });
  }
});

test("dependency commands accept aliases and local refresh flags", async () => {
  const parent = await createLocalDependencyChart();
  try {
    const update = spawnSync(process.execPath, [cliPath, "dep", "up", parent.chartPath], { encoding: "utf8" });
    assert.equal(update.status, 0);
    assert.equal(update.stdout, "Saving 1 charts\nDeleting outdated charts\n");
    assert.equal(update.stderr, "");

    const build = spawnSync(process.execPath, [cliPath, "dependencies", "build", parent.chartPath, "--skip-refresh"], { encoding: "utf8" });
    assert.equal(build.status, 0);
    assert.equal(build.stdout, "Saving 1 charts\nDeleting outdated charts\n");

    const ignoredCredentials = spawnSync(process.execPath, [cliPath, "dependency", "build", parent.chartPath, "--username", "user", "--password", "pass"], { encoding: "utf8" });
    assert.equal(ignoredCredentials.status, 0);
    assert.match(ignoredCredentials.stderr, /are ignored for chart dependencies/u);

    const forwardedCredentials = spawnSync(process.execPath, [cliPath, "dependency", "build", parent.chartPath, "--username", "user", "--password", "pass", "--pass-credentials-all"], { encoding: "utf8" });
    assert.equal(forwardedCredentials.status, 0);
    assert.match(forwardedCredentials.stderr, /sends --username\/--password credentials to every registry/u);
  } finally {
    await rm(parent.root, { recursive: true, force: true });
  }
});

test("dependency update resolves HTTP chart repositories and repository aliases", async () => {
  const parent = await createLocalDependencyChart();
  const cache = path.join(parent.root, "repository-cache");
  const configPath = path.join(parent.root, "repositories.yaml");
  const archivePath = await packageChart(parent.dependencyPath, { destination: parent.root });
  const archive = await readFile(archivePath);
  const server = createServer((request, response) => {
    if (request.url === "/charts/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end("apiVersion: v1\nentries:\n  child:\n    - name: child\n      version: 1.2.3\n      urls:\n        - child-1.2.3.tgz\n");
    } else if (request.url === "/charts/child-1.2.3.tgz") {
      response.writeHead(200, { "content-type": "application/gzip" });
      response.end(archive);
    } else {
      response.writeHead(404);
      response.end("not found");
    }
  });

  try {
    const repositoryUrl = await listen(server);
    await writeFile(configPath, `repositories:\n  - name: local\n    url: ${repositoryUrl}\n`);
    const directChart = path.join(parent.root, "direct");
    const aliasChart = path.join(parent.root, "alias");
    await mkdir(directChart);
    await mkdir(aliasChart);
    await writeFile(path.join(directChart, "Chart.yaml"), dependencyChartYaml("direct", repositoryUrl));
    await writeFile(path.join(aliasChart, "Chart.yaml"), dependencyChartYaml("alias", "@local"));

    const directMessages: string[] = [];
    await updateChartDependencies(directChart, {
      repositoryCache: cache,
      repositoryConfig: configPath,
      onMessage: (message) => directMessages.push(message),
    });
    assert.equal(directMessages.join(""), `Hang tight while we grab the latest from your chart repositories...\n...Successfully got an update from the "local" chart repository\nUpdate Complete. ⎈Happy Helming!⎈\nSaving 1 charts\nDownloading child from repo ${repositoryUrl}\nDeleting outdated charts\n`);
    assert.deepEqual(await readFile(path.join(directChart, "charts", "child-1.2.3.tgz")), archive);

    await updateChartDependencies(aliasChart, { repositoryCache: cache, repositoryConfig: configPath });
    const aliasLock = parseYamlDocument(await readFile(path.join(aliasChart, "Chart.lock"), "utf8"), "Chart.lock") as {
      dependencies: readonly { readonly repository: string; readonly version: string }[];
    };
    assert.equal(aliasLock.dependencies[0]?.repository, repositoryUrl);
    assert.equal(aliasLock.dependencies[0]?.version, "1.2.3");

    await rm(path.join(aliasChart, "charts", "child-1.2.3.tgz"));
    await buildChartDependencies(aliasChart, { repositoryCache: cache, repositoryConfig: configPath, skipRefresh: true });
    assert.deepEqual(await readFile(path.join(aliasChart, "charts", "child-1.2.3.tgz")), archive);
  } finally {
    await close(server);
    await rm(parent.root, { recursive: true, force: true });
  }
});

test("dependency update and build reuse digest-addressed chart content", async () => {
  const parent = await createLocalDependencyChart();
  const contentCache = path.join(parent.root, "content-cache");
  const repositoryCache = path.join(parent.root, "repository-cache");
  const repositoryConfig = path.join(parent.root, "repositories.yaml");
  const archivePath = await packageChart(parent.dependencyPath, { destination: parent.root });
  const archive = await readFile(archivePath);
  const digest = createHash("sha256").update(archive).digest("hex");
  let archiveRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/charts/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end(`apiVersion: v1\nentries:\n  child:\n    - name: child\n      version: 1.2.3\n      digest: sha256:${digest}\n      urls: [child-1.2.3.tgz]\n`);
    } else if (request.url === "/charts/child-1.2.3.tgz") {
      archiveRequests += 1;
      response.writeHead(200, { "content-type": "application/gzip" }).end(archive);
    } else response.writeHead(404).end("not found");
  });

  try {
    const repositoryUrl = await listen(server);
    await writeFile(repositoryConfig, `repositories:\n  - name: local\n    url: ${repositoryUrl}\n`);
    const parentChart = path.join(parent.root, "cached-parent");
    await mkdir(parentChart);
    await writeFile(path.join(parentChart, "Chart.yaml"), dependencyChartYaml("cached-parent", "@local"));
    await writeCachedContent(contentCache, digest, archive, "chart");

    await updateChartDependencies(parentChart, { repositoryConfig, repositoryCache, contentCache });
    assert.equal(archiveRequests, 0);
    assert.deepEqual(await readFile(path.join(parentChart, "charts", "child-1.2.3.tgz")), archive);

    await rm(path.join(parentChart, "charts", "child-1.2.3.tgz"));
    await buildChartDependencies(parentChart, { repositoryConfig, repositoryCache, contentCache });
    assert.equal(archiveRequests, 0);
    assert.deepEqual(await readFile(path.join(parentChart, "charts", "child-1.2.3.tgz")), archive);
  } finally {
    await close(server);
    await rm(parent.root, { recursive: true, force: true });
  }
});

test("dependency update verifies HTTP chart provenance with the selected keyring", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-dependency-verify-"));
  const chartArchive = await readFile(path.join(provenanceFixtureDirectory, "hashtest-1.2.3.tgz"));
  const provenance = await readFile(path.join(provenanceFixtureDirectory, "hashtest-1.2.3.tgz.prov"));
  const keyringPath = path.join(provenanceFixtureDirectory, "helm-test-key.pub");
  const server = createServer((request, response) => {
    if (request.url === "/charts/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end("apiVersion: v1\nentries:\n  hashtest:\n    - name: hashtest\n      version: 1.2.3\n      urls:\n        - hashtest-1.2.3.tgz\n");
    } else if (request.url === "/charts/hashtest-1.2.3.tgz") response.writeHead(200).end(chartArchive);
    else if (request.url === "/charts/hashtest-1.2.3.tgz.prov") response.writeHead(200).end(provenance);
    else response.writeHead(404).end("not found");
  });

  try {
    const repositoryUrl = await listen(server);
    const chartPath = path.join(root, "parent");
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), [
      "apiVersion: v2",
      "name: parent",
      "version: 1.0.0",
      "dependencies:",
      "  - name: hashtest",
      "    version: 1.2.3",
      `    repository: ${repositoryUrl}`,
      "",
    ].join("\n"));

    await updateChartDependencies(chartPath, {
      repositoryCache: path.join(root, "repository-cache"),
      repositoryConfig: path.join(root, "repositories.yaml"),
      verify: true,
      keyringPath,
    });
    assert.deepEqual(await readFile(path.join(chartPath, "charts", "hashtest-1.2.3.tgz")), chartArchive);

    await rm(path.join(chartPath, "charts", "hashtest-1.2.3.tgz"));
    // Unlike an update, a build needs to know the repository.
    await assert.rejects(buildChartDependencies(chartPath, { repositoryConfig: path.join(root, "repositories.yaml") }), /no repository definition for http/u);
    await writeFile(path.join(root, "repositories.yaml"), `repositories: [{ name: signed, url: "${repositoryUrl}" }]\n`);
    await assert.rejects(buildChartDependencies(chartPath, {
      repositoryCache: path.join(root, "repository-cache"),
      repositoryConfig: path.join(root, "repositories.yaml"),
      verify: true,
      keyringPath: path.join(root, "missing-keyring"),
    }), /failed to load keyring/u);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

async function createLocalDependencyChart(): Promise<{ readonly root: string; readonly chartPath: string; readonly dependencyPath: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-dependency-"));
  const chartPath = path.join(root, "parent");
  const dependencyPath = path.join(root, "dependency");
  await mkdir(chartPath);
  await mkdir(path.join(dependencyPath, "templates"), { recursive: true });
  await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: ^1.0.0\n    repository: file://../dependency\n");
  await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.2.3\n");
  await writeFile(path.join(dependencyPath, "values.yaml"), "value: child\n");
  return { root, chartPath, dependencyPath };
}

function dependencyChartYaml(name: string, repository: string): string {
  return `apiVersion: v2\nname: ${name}\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: ^1.0.0\n    repository: ${JSON.stringify(repository)}\n`;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("local chart repository did not open a TCP port");
  return `http://127.0.0.1:${address.port}/charts`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
