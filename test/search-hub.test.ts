import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { formatChartHubSearchResults, searchChartHub } from "../src/repositories/search-hub.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

const hubResponse = {
  data: [
    {
      id: "stable/phpmyadmin",
      artifactHub: { packageUrl: "https://artifacthub.io/packages/helm/stable/phpmyadmin" },
      attributes: {
        name: "phpmyadmin",
        repo: { name: "stable", url: "https://charts.helm.sh/stable" },
        description: "phpMyAdmin is an mysql administration frontend",
      },
      relationships: { latestChartVersion: { data: { version: "3.0.0", app_version: "4.9.0-1" } } },
    },
    {
      id: "bitnami/phpmyadmin",
      attributes: {
        name: "phpmyadmin",
        repo: { name: "bitnami", url: "https://charts.bitnami.com" },
        description: "phpMyAdmin is an mysql administration frontend",
      },
      relationships: { latestChartVersion: { data: { version: "3.0.0", app_version: "4.9.0-1" } } },
    },
  ],
};

test("search hub sends Helm-compatible queries and maps chart results", async () => {
  let requestUrl = "";
  let userAgent = "";
  const server = createServer((request, response) => {
    requestUrl = request.url ?? "";
    userAgent = request.headers["user-agent"] ?? "";
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(hubResponse));
  });
  const endpoint = await listen(server);
  try {
    const searchEndpoint = `${endpoint}/prefix/`;
    const results = await searchChartHub(["maria", "db"], { endpoint: searchEndpoint });

    assert.equal(requestUrl, "/prefix/api/chartsvc/v1/charts/search?q=maria+db");
    assert.equal(userAgent, "Helm/4.3.3");
    assert.deepEqual(results, [
      {
        url: "https://artifacthub.io/packages/helm/stable/phpmyadmin",
        version: "3.0.0",
        appVersion: "4.9.0-1",
        description: "phpMyAdmin is an mysql administration frontend",
        repository: { url: "https://charts.helm.sh/stable", name: "stable" },
      },
      {
        url: `${searchEndpoint}/charts/bitnami/phpmyadmin`,
        version: "3.0.0",
        appVersion: "4.9.0-1",
        description: "phpMyAdmin is an mysql administration frontend",
        repository: { url: "https://charts.bitnami.com", name: "bitnami" },
      },
    ]);
  } finally {
    await close(server);
  }
});

test("formats hub results as table, JSON, and YAML with empty-result handling", () => {
  const results = [
    {
      url: "https://artifacthub.io/packages/helm/stable/phpmyadmin",
      version: "3.0.0",
      appVersion: "4.9.0-1",
      description: "phpMyAdmin is an mysql administration frontend",
      repository: { url: "https://charts.helm.sh/stable", name: "stable" },
    },
  ];

  const table = formatChartHubSearchResults(results, { listRepoUrl: true });
  assert.match(table, /URL\s+CHART VERSION\s+APP VERSION\s+DESCRIPTION\s+REPO URL/u);
  assert.match(table, /https:\/\/charts\.helm\.sh\/stable/u);
  assert.equal(
    formatChartHubSearchResults(results, { output: "json" }),
    '[{"url":"https://artifacthub.io/packages/helm/stable/phpmyadmin","version":"3.0.0","app_version":"4.9.0-1","description":"phpMyAdmin is an mysql administration frontend","repository":{"url":"https://charts.helm.sh/stable","name":"stable"}}]\n',
  );
  const escapedJson = formatChartHubSearchResults([{ ...results[0]!, description: "<>&\u2028\u2029" }], { output: "json" });
  assert.match(escapedJson, /\\u003c\\u003e\\u0026\\u2028\\u2029/u);
  assert.match(formatChartHubSearchResults(results, { output: "yaml" }), /app_version: 4\.9\.0-1/u);

  assert.equal(formatChartHubSearchResults([]), "No results found\n");
  assert.equal(formatChartHubSearchResults([], { output: "json" }), "[]\n");
  assert.equal(formatChartHubSearchResults([], { output: "yaml" }), "[]\n");
  assert.throws(() => formatChartHubSearchResults([], { failOnNoResult: true }), /no results found/u);
});

test("search hub CLI supports endpoint, output flags, help, and no-result failure", async () => {
  let responseBody: unknown = hubResponse;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(responseBody));
  });
  const endpoint = await listen(server);
  try {
    const json = await runNode([cliPath, "search", "hub", "maria", "--endpoint", endpoint, "--output=json"]);
    assert.equal(json.status, 0);
    assert.equal(JSON.parse(json.stdout).length, 2);
    assert.equal(json.stderr, "");

    const help = spawnSync(process.execPath, [cliPath, "search", "hub", "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /https:\/\/hub\.helm\.sh/u);
    assert.match(help.stdout, /--list-repo-url/u);

    const nestedHelp = spawnSync(process.execPath, [cliPath, "help", "search", "hub"], { encoding: "utf8" });
    assert.equal(nestedHelp.status, 0);
    assert.equal(nestedHelp.stdout, help.stdout);

    responseBody = { data: [] };
    const noResults = await runNode([cliPath, "search", "hub", "missing", "--endpoint", endpoint, "--fail-on-no-result"]);
    assert.equal(noResults.status, 1);
    assert.equal(noResults.stderr, "Error: no results found\n");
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

function runNode(arguments_: readonly string[]): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}
