import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseDocument } from "yaml";
import { formatReleaseStatus } from "../src/release-status.js";
import type { HelmStoredRelease } from "../src/release-storage.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("formats release status as Helm-style table, JSON, and YAML", () => {
  const stored: HelmStoredRelease = {
    name: "flummoxed-chickadee",
    namespace: "default",
    revision: 0,
    status: "deployed",
    lastDeployed: "2016-01-16T00:00:00Z",
    notes: "release notes",
    labels: {},
  };

  assert.equal(formatReleaseStatus(stored), [
    "NAME: flummoxed-chickadee",
    "LAST DEPLOYED: Sat Jan 16 00:00:00 2016",
    "NAMESPACE: default",
    "STATUS: deployed",
    "REVISION: 0",
    "DESCRIPTION: ",
    "TEST SUITE: None",
    "NOTES:",
    "release notes",
    "",
  ].join("\n"));
  assert.equal(formatReleaseStatus(stored, {}, "json"), "{\"name\":\"flummoxed-chickadee\",\"info\":{\"last_deployed\":\"2016-01-16T00:00:00Z\",\"status\":\"deployed\",\"notes\":\"release notes\"},\"namespace\":\"default\"}\n");
  assert.equal(formatReleaseStatus(stored, {}, "yaml"), [
    "info:",
    '  last_deployed: "2016-01-16T00:00:00Z"',
    "  notes: release notes",
    "  status: deployed",
    "name: flummoxed-chickadee",
    "namespace: default",
    "",
  ].join("\n"));

  const table = {
    apiVersion: "meta.k8s.io/v1",
    kind: "Table",
    columnDefinitions: [
      { name: "Name", type: "string", format: "name", priority: 0 },
      { name: "Data", type: "string", format: "", priority: 0 },
    ],
    rows: [{ cells: ["sample", "1"] }],
  };
  const withoutNotes: HelmStoredRelease = { ...stored };
  delete (withoutNotes as { notes?: string }).notes;
  assert.match(formatReleaseStatus(withoutNotes, { "v1/ConfigMap": [table] }), /RESOURCES:\n==> v1\/ConfigMap\nNAME     DATA\nsample   1\n\n\nTEST SUITE: None\n/u);
  assert.match(formatReleaseStatus(withoutNotes, {
    "v1/ConfigMap": [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample", creationTimestamp: "2024-01-01T00:00:00Z" }, data: { one: "a", two: "b" } }],
  }), /RESOURCES:\n==> v1\/ConfigMap\nNAME     AGE\nsample   \d+[a-z]+(?:\d+[a-z]+)?\n/u);
  assert.match(formatReleaseStatus(stored, {}, "table", "always"), /NAMESPACE: \u001b\[36mdefault\u001b\[0m\nSTATUS: \u001b\[32mdeployed\u001b\[0m/u);
});

test("status fetches stored revisions and current resources using output-specific Kubernetes responses", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-status-"));
  const requests: Array<{ path: string; accept: string }> = [];
  let returnTable = true;
  const releaseJson = JSON.stringify({
    name: "sample",
    namespace: "demo",
    version: 3,
    info: {
      first_deployed: "2024-05-01T12:00:00Z",
      last_deployed: "2024-05-06T07:08:09Z",
      deleted: "2024-05-07T00:00:00Z",
      status: "deployed",
      description: "Release ready",
      notes: "Ship it\n",
      rollback_revision: 2,
    },
    chart: { metadata: { name: "sample", version: "1.2.3" }, values: {}, dependencies: [] },
    config: { replicas: 2 },
    manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n  namespace: demo\n",
  });
  const helmReleaseData = gzipSync(Buffer.from(releaseJson)).toString("base64");
  const secret = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "sh.helm.release.v1.sample.v3", namespace: "demo", labels: { owner: "helm", name: "sample", version: "3" } },
    data: { release: Buffer.from(helmReleaseData).toString("base64") },
    type: "helm.sh/release.v1",
  };
  const priorRelease = JSON.parse(releaseJson) as Record<string, unknown>;
  priorRelease.version = 2;
  priorRelease.info = { ...(priorRelease.info as Record<string, unknown>), status: "superseded", description: "Previous revision" };
  const priorHelmData = gzipSync(Buffer.from(JSON.stringify(priorRelease))).toString("base64");
  const priorSecret = {
    ...secret,
    metadata: { ...secret.metadata, name: "sh.helm.release.v1.sample.v2", labels: { ...secret.metadata.labels, version: "2" } },
    data: { release: Buffer.from(priorHelmData).toString("base64") },
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://localhost");
    requests.push({ path: url.pathname, accept: request.headers.accept ?? "" });
    response.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/version") {
      response.end(JSON.stringify({ major: "1", minor: "30", gitVersion: "v1.30.0" }));
      return;
    }
    if (url.pathname === "/api/v1/namespaces/demo/secrets") {
      response.end(JSON.stringify({ apiVersion: "v1", kind: "SecretList", metadata: { resourceVersion: "1" }, items: [priorSecret, secret] }));
      return;
    }
    if (url.pathname === "/api/v1") {
      response.end(JSON.stringify({
        apiVersion: "v1",
        kind: "APIResourceList",
        resources: [{ name: "configmaps", singularName: "", namespaced: true, kind: "ConfigMap", verbs: ["get", "list"] }],
      }));
      return;
    }
    if (url.pathname === "/api/v1/namespaces/demo/configmaps/sample") {
      if (returnTable && request.headers.accept?.includes("as=Table")) {
        response.end(JSON.stringify({
          apiVersion: "meta.k8s.io/v1",
          kind: "Table",
          columnDefinitions: [
            { name: "Name", type: "string", format: "name", description: "", priority: 0 },
            { name: "Data", type: "string", format: "", description: "", priority: 0 },
          ],
          rows: [{ cells: ["sample", "1"] }],
        }));
      } else {
        response.end(JSON.stringify({
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: { name: "sample", namespace: "demo", creationTimestamp: "2024-01-01T00:00:00Z" },
          data: { foo: "bar" },
        }));
      }
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 }));
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: demo\ncurrent-context: test\n`);

    const table = await runCli(["status", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo"]);
    assert.equal(table.status, 0);
    assert.equal(table.stderr, "");
    assert.match(table.stdout, /NAME: sample\nLAST DEPLOYED: Mon May  6 07:08:09 2024\nNAMESPACE: demo\nSTATUS: deployed\nREVISION: 3\nDESCRIPTION: Release ready\nRESOURCES:\n==> v1\/ConfigMap\nNAME     DATA\nsample   1\n\n\nTEST SUITE: None\nNOTES:\nShip it\n/u);
    const tableRead = requests.find((request) => request.path.endsWith("/configmaps/sample"));
    assert.ok(tableRead?.accept.includes("as=Table"));

    returnTable = false;
    const fallback = await runCli(["status", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo"]);
    assert.equal(fallback.status, 0);
    assert.match(fallback.stdout, /RESOURCES:\n==> v1\/ConfigMap\nNAME     AGE\nsample   \d+[a-z]+(?:\d+[a-z]+)?\n/u);

    const json = await runCli(["status", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--output", "json"]);
    assert.equal(json.status, 0);
    assert.equal(json.stdout, "{\"name\":\"sample\",\"info\":{\"first_deployed\":\"2024-05-01T12:00:00Z\",\"last_deployed\":\"2024-05-06T07:08:09Z\",\"deleted\":\"2024-05-07T00:00:00Z\",\"description\":\"Release ready\",\"status\":\"deployed\",\"rollback_revision\":2,\"notes\":\"Ship it\\n\",\"resources\":{\"v1/ConfigMap\":[{\"apiVersion\":\"v1\",\"data\":{\"foo\":\"bar\"},\"kind\":\"ConfigMap\",\"metadata\":{\"creationTimestamp\":\"2024-01-01T00:00:00Z\",\"name\":\"sample\",\"namespace\":\"demo\"}}]}},\"config\":{\"replicas\":2},\"manifest\":\"apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: sample\\n  namespace: demo\\n\",\"version\":3,\"namespace\":\"demo\"}\n");
    const jsonStatus = JSON.parse(json.stdout) as {
      info: { first_deployed: string; last_deployed: string; deleted: string; resources: Record<string, Array<{ data: { foo: string } }>> };
      config: { replicas: number };
      version: number;
    };
    assert.equal(jsonStatus.info.first_deployed, "2024-05-01T12:00:00Z");
    assert.equal(jsonStatus.info.last_deployed, "2024-05-06T07:08:09Z");
    assert.equal(jsonStatus.info.deleted, "2024-05-07T00:00:00Z");
    assert.equal(jsonStatus.info.resources["v1/ConfigMap"]?.[0]?.data.foo, "bar");
    assert.deepEqual(jsonStatus.config, { replicas: 2 });
    assert.equal(jsonStatus.version, 3);
    const jsonRead = requests.filter((request) => request.path.endsWith("/configmaps/sample")).at(-1);
    assert.ok(jsonRead && !jsonRead.accept.includes("as=Table"));

    const prior = await runCli(["status", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--revision", "2", "--output", "json"]);
    assert.equal(prior.status, 0);
    assert.equal((JSON.parse(prior.stdout) as { version: number }).version, 2);

    const yaml = await runCli(["status", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--output", "yaml"]);
    assert.equal(yaml.status, 0);
    assert.equal(yaml.stdout, [
      "config:",
      "  replicas: 2",
      "info:",
      '  deleted: "2024-05-07T00:00:00Z"',
      "  description: Release ready",
      '  first_deployed: "2024-05-01T12:00:00Z"',
      '  last_deployed: "2024-05-06T07:08:09Z"',
      "  notes: |",
      "    Ship it",
      "  resources:",
      "    v1/ConfigMap:",
      "    - apiVersion: v1",
      "      data:",
      "        foo: bar",
      "      kind: ConfigMap",
      "      metadata:",
      '        creationTimestamp: "2024-01-01T00:00:00Z"',
      "        name: sample",
      "        namespace: demo",
      "  rollback_revision: 2",
      "  status: deployed",
      "manifest: |",
      "  apiVersion: v1",
      "  kind: ConfigMap",
      "  metadata:",
      "    name: sample",
      "    namespace: demo",
      "name: sample",
      "namespace: demo",
      "version: 3",
      "",
    ].join("\n"));
    const yamlStatus = parseDocument(yaml.stdout).toJS() as { info: { resources: Record<string, Array<{ data: { foo: string } }>> } };
    assert.equal(yamlStatus.info.resources["v1/ConfigMap"]?.[0]?.data.foo, "bar");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

function runCli(args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...process.env, HELM_COLOR: "never" } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}
