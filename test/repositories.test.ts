import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  addChartRepository,
  downloadRepositoryContent,
  formatRepositoryList,
  indexChartRepository,
  listChartRepositories,
  loadRepositoryIndexFile,
  removeChartRepositories,
  updateChartRepositories,
} from "../src/repositories.js";
import { packageChart } from "../src/package.js";
import { parseRepositoryYaml } from "../src/repository-yaml.js";
import { parseYamlDocument } from "../src/yaml.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("reads repository YAML with Helm scalar and document rules", () => {
  const sources = [
    "apiVersion: v1\ngenerated: 2026-12-22T10:00:00Z\nentries: {sample: [{name: sample, version: '1.0.0'}]}\n",
    "yes: yes\nmode: 0400\ncreated: 2026-12-22\nrepeat: first\nrepeat: last\n",
    "base: &base {enabled: on}\nitem: {<<: *base, name: sample}\n",
    "clock: 1:30\nvalue: 1e3\n",
    "leading: 08\nother: 09\n",
    "first: value\n---\nsecond: value\n",
  ];
  for (const source of sources) assert.deepEqual(parseRepositoryYaml(source, "index"), parseYamlDocument(source, "index"));
});

test("repository add, list, update, and remove manage Helm-compatible configuration and cache files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-repositories-"));
  const configPath = path.join(root, "config", "repositories.yaml");
  const cachePath = path.join(root, "cache");
  const server = createServer((request, response) => {
    if (request.url === "/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end("apiVersion: v1\ngenerated: \"2026-12-19T00:00:00Z\"\nentries: {}\n");
    } else {
      response.writeHead(404);
      response.end("not found");
    }
  });

  try {
    const repositoryUrl = await listen(server);
    const addMessages: string[] = [];
    await addChartRepository("local", repositoryUrl, {
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      username: "chart-user",
      password: "chart-password",
      passCredentialsAll: true,
      onMessage: (message) => addMessages.push(message),
    });
    assert.equal(addMessages.join(""), '"local" has been added to your repositories\n');
    assert.equal(await readFile(path.join(cachePath, "local-index.yaml"), "utf8"), "apiVersion: v1\ngenerated: \"2026-12-19T00:00:00Z\"\nentries: {}\n");
    assert.equal(await readFile(path.join(cachePath, "local-charts.txt"), "utf8"), "");

    const repositories = await listChartRepositories({ repositoryConfig: configPath });
    assert.equal(repositories.length, 1);
    assert.equal(repositories[0]?.name, "local");
    assert.equal(repositories[0]?.url, repositoryUrl);
    assert.equal(repositories[0]?.username, "chart-user");
    assert.equal(repositories[0]?.password, "chart-password");
    assert.equal(repositories[0]?.pass_credentials_all, true);
    assert.equal(formatRepositoryList(repositories), `NAME \tURL                   \nlocal\t${repositoryUrl.padEnd(19)}\n`);
    assert.equal(formatRepositoryList(repositories, { output: "json" }), `${JSON.stringify([{ name: "local", url: repositoryUrl }])}\n`);

    const updateMessages: string[] = [];
    await updateChartRepositories(["local"], {
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      onMessage: (message) => updateMessages.push(message),
    });
    assert.equal(updateMessages.join(""), `Hang tight while we grab the latest from your chart repositories...\n...Successfully got an update from the "local" chart repository\nUpdate Complete. ⎈Happy Helming!⎈\n`);

    const removeMessages: string[] = [];
    await removeChartRepositories(["local"], {
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      onMessage: (message) => removeMessages.push(message),
    });
    assert.equal(removeMessages.join(""), '"local" has been removed from your repositories\n');
    assert.equal((await listChartRepositories({ repositoryConfig: configPath })).length, 0);
    await assert.rejects(stat(path.join(cachePath, "local-index.yaml")), { code: "ENOENT" });
    await assert.rejects(stat(path.join(cachePath, "local-charts.txt")), { code: "ENOENT" });
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("repository add rejects changed configuration and supports force update", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-repositories-force-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/yaml" });
    response.end("apiVersion: v1\nentries: {}\n");
  });
  try {
    const repositoryUrl = await listen(server);
    await addChartRepository("local", repositoryUrl, { repositoryConfig: configPath, repositoryCache: cachePath });
    const sameMessages: string[] = [];
    await addChartRepository("local", repositoryUrl, {
      repositoryConfig: configPath,
      repositoryCache: cachePath,
      onMessage: (message) => sameMessages.push(message),
    });
    assert.equal(sameMessages.join(""), '"local" already exists with the same configuration, skipping\n');
    await assert.rejects(
      addChartRepository("local", `${repositoryUrl}/other`, { repositoryConfig: configPath, repositoryCache: cachePath }),
      /repository name \(local\) already exists/u,
    );
    await addChartRepository("local", `${repositoryUrl}/other`, { repositoryConfig: configPath, repositoryCache: cachePath, forceUpdate: true });
    assert.equal((await listChartRepositories({ repositoryConfig: configPath }))[0]?.url, `${repositoryUrl}/other`);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("repository index includes packaged chart metadata, URLs, and archive digests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-repository-index-"));
  const chartPath = path.join(root, "chart-source");
  const repositoryPath = path.join(root, "repository");
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await mkdir(repositoryPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndescription: Sample chart\n");
    await writeFile(path.join(chartPath, "values.yaml"), "{}\n");
    await writeFile(path.join(chartPath, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n");
    const archivePath = await packageChart(chartPath, { destination: repositoryPath });
    const archive = await readFile(archivePath);
    await mkdir(path.join(repositoryPath, "nested", "deep"), { recursive: true });
    await copyFile(archivePath, path.join(repositoryPath, "nested", "nested-sample.tgz"));
    await copyFile(archivePath, path.join(repositoryPath, "nested", "deep", "deep-sample.tgz"));
    await symlink(archivePath, path.join(repositoryPath, "root-link.tgz"));
    await symlink(archivePath, path.join(repositoryPath, "nested", "nested-link.tgz"));
    const targetDirectory = path.join(repositoryPath, "target-directory");
    await mkdir(targetDirectory);
    await copyFile(archivePath, path.join(targetDirectory, "target-sample.tgz"));
    await symlink(targetDirectory, path.join(repositoryPath, "alias-directory"));
    await symlink(path.join(root, "missing-directory"), path.join(repositoryPath, "dangling-directory"));

    const indexPath = await indexChartRepository({ directory: repositoryPath, url: "https://charts.example.test/stable" });
    assert.equal(indexPath, path.join(repositoryPath, "index.yaml"));
    const index = parseYamlDocument(await readFile(indexPath, "utf8"), indexPath) as {
      apiVersion: string;
      entries: Record<string, readonly Record<string, unknown>[]>;
    };
    const chart = index.entries.sample?.find((entry) => Array.isArray(entry.urls) && entry.urls[0] === "https://charts.example.test/stable/sample-1.2.3.tgz");
    assert.equal(index.apiVersion, "v1");
    assert.equal(chart?.name, "sample");
    assert.equal(chart?.version, "1.2.3");
    assert.equal(chart?.description, "Sample chart");
    assert.deepEqual(chart?.urls, ["https://charts.example.test/stable/sample-1.2.3.tgz"]);
    assert.equal(chart?.digest, createHash("sha256").update(archive).digest("hex"));
    assert.deepEqual(new Set(index.entries.sample?.map((entry) => Array.isArray(entry.urls) ? entry.urls[0] : undefined)), new Set([
      "https://charts.example.test/stable/sample-1.2.3.tgz",
      "https://charts.example.test/stable/root-link.tgz",
      "https://charts.example.test/stable/nested/nested-sample.tgz",
      "https://charts.example.test/stable/nested/nested-link.tgz",
      "https://charts.example.test/stable/target-directory/target-sample.tgz",
      "https://charts.example.test/stable/alias-directory/target-sample.tgz",
    ]));

    await writeFile(indexPath, "apiVersion: v1\ngenerated: \"2025-01-01T00:00:00Z\"\nentries:\n  sample:\n    - name: sample\n      version: 2.0.0\n      urls: [old.tgz]\n");
    await indexChartRepository({ directory: repositoryPath, merge: indexPath });
    const merged = parseYamlDocument(await readFile(indexPath, "utf8"), indexPath) as {
      entries: Record<string, readonly Record<string, unknown>[]>;
    };
    assert.deepEqual(new Set(merged.entries.sample?.map((entry) => entry.version)), new Set(["2.0.0", "1.2.3"]));
    assert.equal(merged.entries.sample?.length, 7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repository index preserves prototype-named chart entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-repository-prototype-key-"));
  const chartPath = path.join(root, "chart-source");
  const repositoryPath = path.join(root, "repository");
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await mkdir(repositoryPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: __proto__\nversion: 1.0.0\n");
    await writeFile(path.join(chartPath, "values.yaml"), "{}\n");
    const archivePath = await packageChart(chartPath, { destination: repositoryPath });
    const indexPath = await indexChartRepository({ directory: repositoryPath, json: true });
    const index = JSON.parse(await readFile(indexPath, "utf8")) as {
      entries: Record<string, readonly Record<string, unknown>[]>;
    };
    assert.equal(Object.hasOwn(index.entries, "__proto__"), true);
    assert.equal(index.entries["__proto__"]?.[0]?.name, "__proto__");

    const loaded = await loadRepositoryIndexFile(await readFile(indexPath, "utf8"), indexPath);
    assert.equal(Object.hasOwn(loaded.entries, "__proto__"), true);
    assert.equal(loaded.entries["__proto__"]?.[0]?.name, "__proto__");
    assert.equal(path.basename(archivePath), "__proto__-1.0.0.tgz");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repository indexes accept an absent entries mapping and initialize missing merge files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-repository-index-merge-"));
  const repositoryPath = path.join(root, "repository");
  const mergePath = path.join(root, "previous", "index.json");
  try {
    await mkdir(repositoryPath);
    const loaded = await loadRepositoryIndexFile("apiVersion: v1\n", "empty index");
    assert.deepEqual(loaded.entries, {});
    const nullEntries = await loadRepositoryIndexFile("apiVersion: v1\nentries: null\n", "null entries index");
    assert.deepEqual(nullEntries.entries, {});
    const futureIndexApi = await loadRepositoryIndexFile("apiVersion: v2\nentries: {}\n", "future index API");
    assert.equal(futureIndexApi.apiVersion, "v2");
    const inheritedKey = await loadRepositoryIndexFile('{"apiVersion":"v1","entries":{"__proto__":null}}', "prototype key index");
    assert.equal(Object.hasOwn(inheritedKey.entries, "__proto__"), true);
    assert.deepEqual(inheritedKey.entries["__proto__"], []);

    const warnings: string[] = [];
    const validated = await loadRepositoryIndexFile(`apiVersion: v1
entries:
  future-api:
  - apiVersion: v9
    name: future-api
    version: 1.0.0
    icon: https://example.test/future-api.svg
  default-api:
  - name: default-api
    version: 2.0.0
    dependencies:
    - name: shared
      version: 1.0.0
    - name: shared
      version: 2.0.0
  sanitized:
  - name: "sa\\u200B mple"
    version: 1.0.0
    description: "one\\u00A0two\\u0001"
  invalid-type:
  - name: invalid-type
    version: 3.0.0
    type: plugin
  empty:
  - null
`, "validation index", { onWarning: (message) => warnings.push(message) });
    assert.equal(validated.entries["future-api"]?.[0]?.apiVersion, "v9");
    assert.equal(validated.entries["future-api"]?.[0]?.icon, "https://example.test/future-api.svg");
    assert.equal(validated.entries["default-api"]?.[0]?.apiVersion, "v1");
    assert.equal((validated.entries["default-api"]?.[0]?.dependencies as unknown[])?.length, 2);
    assert.equal(validated.entries.sanitized?.[0]?.name, "sa mple");
    assert.equal(validated.entries.sanitized?.[0]?.description, "one two");
    assert.deepEqual(validated.entries["invalid-type"], []);
    assert.deepEqual(validated.entries.empty, []);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] ?? "", /invalid-type.*chart\.metadata\.type must be application or library/u);
    assert.match(warnings[1] ?? "", /empty entry/u);

    await assert.rejects(
      loadRepositoryIndexFile("apiVersion: v1\nentries:\n  sample:\n  - name: sample\n    version: 1.0.0\n    extension: custom\n", "strict index"),
      /unknown field "extension"/u,
    );
    await assert.rejects(
      loadRepositoryIndexFile("apiVersion: v1\nentries:\n  sample:\n  - name: 123\n    version: 1.0.0\n  - name: sample\n    version: 2.0.0\n", "typed index"),
      /field "name" must be a string/u,
    );
    const jsonIndex = await loadRepositoryIndexFile(
      JSON.stringify({ apiVersion: "v1", entries: { sample: [{ name: "sample", version: "1.0.0", extension: "custom" }] } }),
      "json index",
    );
    assert.equal(jsonIndex.entries.sample?.[0]?.extension, "custom");
    const sorted = await loadRepositoryIndexFile(`apiVersion: v1
entries:
  sample:
  - name: sample
    version: 1.1.9
  - name: sample
    version: "1.2"
`, "sorted index");
    assert.deepEqual(sorted.entries.sample?.map((entry) => entry.version), ["1.2", "1.1.9"]);
    const oversizedIndex = JSON.stringify({
      apiVersion: "v1",
      entries: { sample: Array.from({ length: 100_001 }, () => ({ name: "sample", version: "1.0.0" })) },
    });
    await assert.rejects(
      loadRepositoryIndexFile(oversizedIndex, "oversized index"),
      /contains 100001 chart entries, exceeding the maximum of 100000/u,
    );

    const generatedPath = await indexChartRepository({ directory: repositoryPath, merge: mergePath, json: true });
    assert.equal(generatedPath, path.join(repositoryPath, "index.yaml"));
    const previous = JSON.parse(await readFile(mergePath, "utf8")) as { apiVersion: string; entries: Record<string, unknown> };
    assert.equal(previous.apiVersion, "v1");
    assert.deepEqual(previous.entries, {});
    const generated = JSON.parse(await readFile(generatedPath, "utf8")) as { apiVersion: string; entries: Record<string, unknown> };
    assert.equal(generated.apiVersion, "v1");
    assert.deepEqual(generated.entries, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repo CLI accepts repository configuration and output options", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-repository-cli-"));
  const configPath = path.join(root, "repositories.yaml");
  const cachePath = path.join(root, "cache");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/yaml" });
    response.end("apiVersion: v1\nentries: {}\n");
  });
  try {
    const repositoryUrl = await listen(server);
    const env = { ...process.env, HELM_REPOSITORY_CONFIG: configPath, HELM_REPOSITORY_CACHE: cachePath };
    const missingIndexDirectory = await runNode([cliPath, "repo", "index"], env);
    assert.equal(missingIndexDirectory.status, 1);
    assert.match(missingIndexDirectory.stderr, /"helm repo index" requires 1 argument/u);

    const added = await runNode([cliPath, "repo", "add", "local", repositoryUrl, "--username", "u", "--password", "p"], env);
    assert.equal(added.status, 0);
    assert.equal(added.stdout, '"local" has been added to your repositories\n');
    assert.equal(added.stderr, "");

    const listed = await runNode([cliPath, "repo", "list", "--output=json"], env);
    assert.equal(listed.status, 0);
    assert.equal(listed.stdout, `${JSON.stringify([{ name: "local", url: repositoryUrl }])}\n`);

    const removed = await runNode([cliPath, "repo", "rm", "local"], env);
    assert.equal(removed.status, 0);
    assert.equal(removed.stdout, '"local" has been removed from your repositories\n');
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("repository credentials stay on the configured origin unless explicitly passed to all hosts", async () => {
  const receivedAuthorization: Array<string | undefined> = [];
  const repositoryServer = createServer((_request, response) => response.writeHead(200).end("repository"));
  const chartServer = createServer((request, response) => {
    receivedAuthorization.push(request.headers.authorization);
    response.writeHead(200).end("chart");
  });
  try {
    const repositoryUrl = await listen(repositoryServer);
    const chartUrl = `${await listen(chartServer)}/chart.tgz`;
    const repository = {
      url: repositoryUrl,
      username: "repo-user",
      password: "repo-password",
      certFile: "",
      keyFile: "",
      caFile: "",
      insecure_skip_tls_verify: false,
      pass_credentials_all: false,
    };

    await downloadRepositoryContent(chartUrl, repository);
    assert.equal(receivedAuthorization[0], undefined);

    await downloadRepositoryContent(chartUrl, { ...repository, pass_credentials_all: true });
    assert.equal(receivedAuthorization[1], `Basic ${Buffer.from("repo-user:repo-password").toString("base64")}`);
  } finally {
    await close(repositoryServer);
    await close(chartServer);
  }
});

test("repository downloads enforce their configured response size limit", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end("12345");
  });
  const endpoint = await listen(server);
  try {
    await assert.rejects(
      downloadRepositoryContent(endpoint, {
        url: endpoint,
        username: "",
        password: "",
        certFile: "",
        keyFile: "",
        caFile: "",
        insecure_skip_tls_verify: false,
        pass_credentials_all: false,
      }, 5_000, 4),
      /response body exceeds the maximum size of 4 bytes/u,
    );
  } finally {
    await close(server);
  }
});

test("repository downloads use Helm's 1 GiB default response limit", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-length": String(1024 * 1024 * 1024 + 1) });
    response.end();
  });
  const endpoint = await listen(server);
  try {
    await assert.rejects(
      downloadRepositoryContent(endpoint, {
        url: endpoint,
        username: "",
        password: "",
        certFile: "",
        keyFile: "",
        caFile: "",
        insecure_skip_tls_verify: false,
        pass_credentials_all: false,
      }),
      /response body exceeds the maximum size of 1073741824 bytes/u,
    );
  } finally {
    await close(server);
  }
});

test("repository request timeouts reject cleanly", async () => {
  const server = createServer(() => {});
  const endpoint = await listen(server);
  try {
    await assert.rejects(
      downloadRepositoryContent(endpoint, {
        url: endpoint,
        username: "",
        password: "",
        certFile: "",
        keyFile: "",
        caFile: "",
        insecure_skip_tls_verify: false,
        pass_credentials_all: false,
      }, 25, 4),
      /request timed out after 25ms/u,
    );
  } finally {
    await close(server);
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
