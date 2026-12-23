import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkKubernetesClusterReachability, createHelmKubeConfig, getHelmKubeApiVersions, KubernetesReleaseStorage, encodeHelmReleaseRecord, helmReleaseStorageKey, listHelmReleases, type HelmReleaseStorageRecord } from "../src/release-storage.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("discovers API versions from Kubernetes and matches Helm discovery errors", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-capabilities-"));
  let coreApiStatus = 404;
  const server = createServer((request, response) => {
    const requestPath = new URL(request.url ?? "/", "http://localhost").pathname;
    response.setHeader("content-type", "application/json");
    if (requestPath === "/api") {
      response.writeHead(coreApiStatus);
      response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: coreApiStatus }));
    } else if (requestPath === "/apis") {
      response.writeHead(200);
      response.end(JSON.stringify({ groups: [{ name: "example.io", versions: [{ groupVersion: "example.io/v1", version: "v1" }] }] }));
    } else if (requestPath === "/apis/example.io/v1") {
      response.writeHead(200);
      response.end(JSON.stringify({ groupVersion: "example.io/v1", resources: [{ name: "widgets", kind: "Widget", namespaced: true }] }));
    } else {
      response.writeHead(404);
      response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 }));
    }
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfigPath = path.join(directory, "config");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);

    const apiVersions = await getHelmKubeApiVersions(createHelmKubeConfig({ kubeConfig: kubeConfigPath }));
    assert.deepEqual(apiVersions, ["example.io/v1", "example.io/v1/Widget"]);
    coreApiStatus = 500;
    await assert.rejects(
      getHelmKubeApiVersions(createHelmKubeConfig({ kubeConfig: kubeConfigPath })),
      /could not get apiVersions from Kubernetes/u,
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("formats Kubernetes reachability responses with Helm API status messages", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-kube-status-errors-"));
  let responseStatus = 401;
  const server = createServer((_request, response) => {
    response.writeHead(responseStatus, { "content-type": "application/json" });
    response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", message: "unknown", reason: "Unknown", code: responseStatus }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfigPath = path.join(directory, "config");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);

    const expectedErrors = new Map([
      [401, "the server has asked for the client to provide credentials"],
      [403, "unknown"],
      [404, "the server could not find the requested resource"],
      [500, 'an error on the server ("unknown") has prevented the request from succeeding'],
    ]);
    for (const [status, message] of expectedErrors) {
      responseStatus = status;
      await assert.rejects(
        checkKubernetesClusterReachability({ kubeConfig: kubeConfigPath }),
        (error: unknown) => error instanceof Error && error.message === `kubernetes cluster unreachable: ${message}`,
      );
    }
    await writeFile(kubeConfigPath, "apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: https://helm-typescript-no-such-host.invalid:443\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n");
    await assert.rejects(
      checkKubernetesClusterReachability({ kubeConfig: kubeConfigPath }),
      /kubernetes cluster unreachable: Get "https:\/\/helm-typescript-no-such-host\.invalid:443\/version": dial tcp: lookup helm-typescript-no-such-host\.invalid on .+:53: no such host/u,
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("loads existing KUBECONFIG entries and ignores missing paths like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-kubeconfig-merge-"));
  const missingPath = path.join(directory, "missing-config");
  const validPath = path.join(directory, "valid-config");
  const previousKubeConfig = process.env.KUBECONFIG;
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = directory;
    await writeFile(validPath, "apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:12345\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n");

    process.env.KUBECONFIG = `${missingPath}${path.delimiter}${validPath}`;
    const mergedCluster = createHelmKubeConfig({}).getCurrentCluster();
    assert.equal(mergedCluster?.server, "http://127.0.0.1:12345");
    assert.equal(mergedCluster?.skipTLSVerify, true);

    process.env.KUBECONFIG = missingPath;
    const fallbackCluster = createHelmKubeConfig({}).getCurrentCluster();
    assert.equal(fallbackCluster?.server, "http://localhost:8080");
    assert.equal(fallbackCluster?.skipTLSVerify, true);

    delete process.env.KUBECONFIG;
    const defaultCluster = createHelmKubeConfig({}).getCurrentCluster();
    assert.equal(defaultCluster?.server, "http://localhost:8080");
    assert.equal(defaultCluster?.skipTLSVerify, true);

    assert.throws(
      () => createHelmKubeConfig({ kubeConfig: missingPath }),
      (error: unknown) => error instanceof Error && error.message === `kubernetes cluster unreachable: stat ${missingPath}: no such file or directory`,
    );
  } finally {
    if (previousKubeConfig === undefined) delete process.env.KUBECONFIG;
    else process.env.KUBECONFIG = previousKubeConfig;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses Kubernetes API status messages when release listing fails", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-kube-list-errors-"));
  let responseStatus = 401;
  let responseMessage = "credentials were rejected";
  const server = createServer((_request, response) => {
    response.writeHead(responseStatus, { "content-type": "application/json" });
    response.end(JSON.stringify({
      apiVersion: "v1",
      kind: "Status",
      status: "Failure",
      message: responseMessage,
      reason: responseStatus === 401 ? "Unauthorized" : "Forbidden",
      code: responseStatus,
    }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfigPath = path.join(directory, "config");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: default\ncurrent-context: test\n`);

    for (const [status, message] of [[401, "credentials were rejected"], [403, "release access was denied"]] as const) {
      responseStatus = status;
      responseMessage = message;
      await assert.rejects(
        new KubernetesReleaseStorage("secret").list({ kubeConfig: kubeConfigPath }),
        (error: unknown) => error instanceof Error && error.message === `list: failed to list: ${message}`,
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("stores int64 release values in Helm JSON without precision loss", () => {
  const encoded = encodeHelmReleaseRecord({
    name: "sample",
    namespace: "demo",
    revision: 1,
    status: "deployed",
    chart: { metadata: { name: "sample", version: "1.0.0" }, values: {}, dependencies: [] },
    config: { large: 9_223_372_036_854_775_807n },
    labels: {},
  });
  const releaseJson = gunzipSync(Buffer.from(encoded, "base64")).toString("utf8");
  assert.match(releaseJson, /"large":9223372036854775807/u);
});

test("lists Helm Secret releases with kubeconfig auth and repeated impersonation groups", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-releases-"));
  const requests: Array<{ url: string; headers: string[] }> = [];
  const releaseJson = JSON.stringify({
    name: "sample",
    namespace: "demo",
    version: 3,
    info: { status: "deployed", last_deployed: "2024-05-06T07:08:09Z", notes: "Release notes\n" },
    chart: { metadata: { name: "sample", version: "1.2.3", appVersion: "4.5.6" }, values: { replicas: 1 }, dependencies: [] },
    config: { replicas: 2 },
    manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n",
    hooks: [{ path: "sample/templates/hook.yaml", manifest: "apiVersion: batch/v1\nkind: Job" }],
  });
  const helmReleaseData = gzipSync(Buffer.from(releaseJson)).toString("base64");
  const secretData = Buffer.from(helmReleaseData).toString("base64");
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", headers: request.rawHeaders });
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url?.includes("/configmaps")) {
      response.end(JSON.stringify({
        apiVersion: "v1",
        kind: "ConfigMapList",
        metadata: { resourceVersion: "1" },
        items: [{
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: { name: "sh.helm.release.v1.sample.v3", namespace: "demo", labels: { owner: "helm", name: "sample", version: "3", team: "blue" } },
          data: { release: helmReleaseData },
        }],
      }));
      return;
    }
    response.end(JSON.stringify({
      apiVersion: "v1",
      kind: "SecretList",
      metadata: { resourceVersion: "1" },
      items: [{
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "sh.helm.release.v1.sample.v3", namespace: "demo", labels: { owner: "helm", name: "sample", version: "3", team: "blue" } },
        data: { release: secretData },
        type: "helm.sh/release.v1",
      }],
    }));
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user:\n    token: test-token\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: demo\ncurrent-context: test\n`);

    const releases = await listHelmReleases({
      kubeConfig,
      selector: "environment=production",
      kubeAsUser: "release-reader",
      kubeAsGroups: ["team:blue", "team:green"],
    });

    assert.equal(releases.length, 1);
    assert.deepEqual(releases[0], {
      name: "sample",
      namespace: "demo",
      revision: 3,
      status: "deployed",
      lastDeployed: "2024-05-06T07:08:09Z",
      chartName: "sample",
      chartVersion: "1.2.3",
      appVersion: "4.5.6",
      description: "",
      chart: {
        metadata: { name: "sample", version: "1.2.3", appVersion: "4.5.6" },
        values: { replicas: 1 },
        dependencies: [],
      },
      config: { replicas: 2 },
      manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n",
      notes: "Release notes\n",
      hooks: [{ path: "sample/templates/hook.yaml", manifest: "apiVersion: batch/v1\nkind: Job" }],
      labels: { owner: "helm", name: "sample", version: "3", team: "blue" },
    });

    const firstRequest = requests[0];
    assert.ok(firstRequest);
    const firstUrl = new URL(firstRequest.url, "http://localhost");
    assert.equal(firstUrl.pathname, "/api/v1/namespaces/demo/secrets");
    assert.equal(firstUrl.searchParams.get("labelSelector"), "owner=helm");
    assert.equal(firstUrl.searchParams.has("environment"), false);
    assert.ok(firstRequest.headers.some((header, index) => index % 2 === 0 && header.toLowerCase() === "authorization" && firstRequest.headers[index + 1] === "Bearer test-token"));
    const groupHeaders: string[] = [];
    for (let index = 0; index < firstRequest.headers.length; index += 2) {
      if (firstRequest.headers[index]?.toLowerCase() === "impersonate-group") groupHeaders.push(firstRequest.headers[index + 1] ?? "");
    }
    assert.deepEqual(groupHeaders, ["team:blue", "team:green"]);
    assert.ok(firstRequest.headers.some((header, index) => index % 2 === 0 && header.toLowerCase() === "impersonate-user" && firstRequest.headers[index + 1] === "release-reader"));

    await listHelmReleases({ kubeConfig, allNamespaces: true });
    const allNamespacesUrl = new URL(requests[1]?.url ?? "", "http://localhost");
    assert.equal(allNamespacesUrl.pathname, "/api/v1/secrets");

    const cliResult = await runCli([
      "list",
      "--kubeconfig", kubeConfig,
      "--namespace", "demo",
      "--selector", "team=blue",
      "--output", "json",
      "--kube-as-group", "team:blue",
      "--kube-as-group", "team:green",
    ], { ...process.env, HELM_COLOR: "never", HELM_KUBEASGROUPS: "env:reader" });
    assert.equal(cliResult.status, 0);
    assert.equal(cliResult.stderr, "");
    const cliRows = JSON.parse(cliResult.stdout) as Array<{ name: string; namespace: string }>;
    assert.deepEqual(cliRows.map((row) => [row.name, row.namespace]), [["sample", "demo"]]);
    const cliGroupHeaders: string[] = [];
    const cliRequest = requests[3];
    assert.ok(cliRequest);
    for (let index = 0; index < cliRequest.headers.length; index += 2) {
      if (cliRequest.headers[index]?.toLowerCase() === "impersonate-group") cliGroupHeaders.push(cliRequest.headers[index + 1] ?? "");
    }
    assert.deepEqual(cliGroupHeaders, ["env:reader", "team:blue", "team:green"]);

    const configMapReleases = await new KubernetesReleaseStorage("configmap").list({ kubeConfig });
    assert.deepEqual(configMapReleases, releases);
    const configMapUrl = new URL(requests[4]?.url ?? "", "http://localhost");
    assert.equal(configMapUrl.pathname, "/api/v1/namespaces/demo/configmaps");
    assert.equal(configMapUrl.searchParams.get("labelSelector"), "owner=helm");

    const storedValues = await runCli(["get", "values", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--revision", "3", "--output", "json"], process.env);
    assert.equal(storedValues.status, 0);
    assert.equal(storedValues.stdout, "{\"replicas\":2}\n");
    const computedValues = await runCli(["get", "values", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--all", "--output", "yaml"], process.env);
    assert.equal(computedValues.stdout, "replicas: 2\n");
    const manifest = await runCli(["get", "manifest", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo"], process.env);
    assert.equal(manifest.stdout, "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n\n");
    const notes = await runCli(["get", "notes", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo"], process.env);
    assert.equal(notes.stdout, "NOTES:\nRelease notes\n\n");
    const hooks = await runCli(["get", "hooks", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo"], process.env);
    assert.equal(hooks.stdout, "---\n# Source: sample/templates/hook.yaml\napiVersion: batch/v1\nkind: Job\n");
    const metadata = await runCli(["get", "metadata", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--output", "json"], process.env);
    assert.equal(metadata.status, 0);
    assert.equal(metadata.stdout, '{"name":"sample","chart":"sample","version":"1.2.3","appVersion":"4.5.6","labels":{"name":"sample","owner":"helm","team":"blue","version":"3"},"namespace":"demo","revision":3,"status":"deployed","deployedAt":"2024-05-06T07:08:09Z"}\n');
    const all = await runCli(["get", "all", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo"], process.env);
    assert.equal(all.status, 0);
    assert.match(all.stdout, /NAME: sample\nLAST DEPLOYED: Mon May  6 07:08:09 2024\n/u);
    assert.match(all.stdout, /USER-SUPPLIED VALUES:\nreplicas: 2\n\nCOMPUTED VALUES:\nreplicas: 2\n/u);
    const template = await runCli(["get", "all", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--template", "{{.Release.Chart.Metadata.Version}}"], process.env);
    assert.equal(template.stdout, "1.2.3");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("history reads revisions from Helm Secret storage and formats rollback details", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-history-"));
  const revisions = [
    { revision: 1, status: "superseded", description: "Initial install", date: "2024-05-01T07:08:09Z" },
    { revision: 2, status: "superseded", description: "Upgraded successfully", date: "2024-05-03T07:08:09Z" },
    { revision: 3, status: "deployed", description: "Rolled back to 2", date: "2024-05-06T07:08:09Z", rollbackRevision: 2 },
  ];
  const items = revisions.map((revision) => {
    const releaseJson = JSON.stringify({
      name: "sample",
      namespace: "demo",
      version: revision.revision,
      info: {
        status: revision.status,
        description: revision.description,
        last_deployed: revision.date,
        rollback_revision: revision.rollbackRevision ?? 0,
      },
      chart: { metadata: { name: "sample", version: "1.2.3", appVersion: "4.5.6" } },
    });
    const helmReleaseData = gzipSync(Buffer.from(releaseJson)).toString("base64");
    return {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: `sh.helm.release.v1.sample.v${revision.revision}`, namespace: "demo", labels: { owner: "helm", name: "sample", version: String(revision.revision) } },
      data: { release: Buffer.from(helmReleaseData).toString("base64") },
      type: "helm.sh/release.v1",
    };
  });
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ apiVersion: "v1", kind: "SecretList", metadata: { resourceVersion: "1" }, items }));
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: demo\ncurrent-context: test\n`);

    const jsonResult = await runCli(["history", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--max", "2", "--output", "json"], process.env);
    assert.equal(jsonResult.status, 0);
    assert.equal(jsonResult.stderr, "");
    const jsonRows = JSON.parse(jsonResult.stdout) as Array<{ revision: number; description: string; rollback_revision?: number }>;
    assert.deepEqual(jsonRows.map((row) => [row.revision, row.description]), [
      [2, "Upgraded successfully"],
      [3, "Rolled back to 2"],
    ]);
    assert.equal(jsonRows[1]?.rollback_revision, 2);

    const tableResult = await runCli(["hist", "sample", "--kubeconfig", kubeConfig, "--namespace", "demo", "--show-rollback-revision"], process.env);
    assert.equal(tableResult.status, 0);
    assert.match(tableResult.stdout.split("\n")[0] ?? "", /ROLLBACK/u);
    assert.match(tableResult.stdout, /\t2\s+Rolled back to 2/u);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("creates and updates Helm Secret and ConfigMap release records", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-release-writes-"));
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  const objects = { secrets: new Map<string, Record<string, unknown>>(), configmaps: new Map<string, Record<string, unknown>>() };
  const server = createServer(async (request, response) => {
    let requestBody = "";
    for await (const chunk of request) requestBody += chunk.toString();
    const body = requestBody === "" ? {} : JSON.parse(requestBody) as Record<string, unknown>;
    requests.push({ method: request.method ?? "", url: request.url ?? "", body });
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const collection = pathname.includes("/configmaps") ? objects.configmaps : objects.secrets;
    const resourceName = pathname.split("/").at(-1) ?? "";
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ apiVersion: "v1", kind: "List", metadata: { resourceVersion: "1" }, items: [...collection.values()] }));
      return;
    }

    const metadata = body.metadata as { name?: string } | undefined;
    const name = metadata?.name ?? resourceName;
    collection.set(name, body);
    response.writeHead(request.method === "POST" ? 201 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: demo\ncurrent-context: test\n`);

    for (const driver of ["secret", "configmap"] as const) {
      const storage = new KubernetesReleaseStorage(driver);
      const options = { kubeConfig, namespace: "demo" };
      const pending: HelmReleaseStorageRecord = {
        name: `${driver}-sample`,
        namespace: "demo",
        revision: 1,
        status: "pending-install",
        firstDeployed: "2024-05-01T12:00:00Z",
        lastDeployed: "2024-05-01T12:00:00Z",
        description: "Initial install underway",
        chart: { metadata: { name: "sample", version: "1.2.3" }, templates: [{ name: "templates/config.yaml", data: Buffer.from("kind: ConfigMap").toString("base64") }], values: { replicas: 1 } },
        config: { replicas: 2 },
        manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n",
        notes: "Ready\n",
        hooks: [{ path: "sample/templates/hook.yaml", manifest: "kind: Job" }],
        applyMethod: "ssa",
        labels: { team: "runtime" },
      };
      await storage.create(pending, options);

      const deployed: HelmReleaseStorageRecord = { ...pending, status: "deployed", description: "Install complete" };
      await storage.update(deployed, options);
      const releases = await storage.list(options);
      assert.equal(releases.length, 1);
      assert.equal(releases[0]?.status, "deployed");
      assert.equal(releases[0]?.labels.owner, "helm");
      assert.equal(releases[0]?.labels.status, "deployed");
      assert.equal(releases[0]?.labels.team, "runtime");

      const kind = driver === "secret" ? "secrets" : "configmaps";
      const key = helmReleaseStorageKey(pending.name, pending.revision);
      const storedObject = objects[kind].get(key);
      assert.ok(storedObject);
      const storedData = storedObject.data as { release: string };
      const helmEncoded = driver === "secret" ? Buffer.from(storedData.release, "base64").toString("utf8") : storedData.release;
      const storedRelease = JSON.parse(gunzipSync(Buffer.from(helmEncoded, "base64")).toString("utf8")) as Record<string, unknown>;
      assert.equal(storedRelease.name, pending.name);
      assert.equal(storedRelease.namespace, "demo");
      assert.equal(storedRelease.version, 1);
      assert.equal(storedRelease.apply_method, "ssa");
      assert.deepEqual(storedRelease.info, {
        first_deployed: "2024-05-01T12:00:00Z",
        last_deployed: "2024-05-01T12:00:00Z",
        description: "Install complete",
        status: "deployed",
        notes: "Ready\n",
      });
      assert.equal(storedObject.type, driver === "secret" ? "helm.sh/release.v1" : undefined);
      const storedMetadata = storedObject.metadata as { labels: Record<string, string> };
      assert.equal(storedMetadata.labels.owner, "helm");
      assert.equal(storedMetadata.labels.version, "1");
      assert.equal(storedMetadata.labels.status, "deployed");
      assert.equal(storedMetadata.labels.team, "runtime");
      assert.ok(storedMetadata.labels.modifiedAt);
      assert.equal(storedMetadata.labels.createdAt, undefined);
    }

    assert.deepEqual(requests.map(({ method }) => method), ["POST", "PUT", "GET", "POST", "PUT", "GET"]);
    assert.equal(helmReleaseStorageKey("sample", 7), "sh.helm.release.v1.sample.v7");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("encodes release JSON in Helm's gzip and base64 envelope", () => {
  const record: HelmReleaseStorageRecord = {
    name: "sample",
    namespace: "demo",
    revision: 3,
    status: "deployed",
    description: "Install complete",
    labels: {},
  };
  const encoded = encodeHelmReleaseRecord(record);
  const decoded = JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(decoded, {
    name: "sample",
    info: { description: "Install complete", status: "deployed" },
    version: 3,
    namespace: "demo",
  });
});

test("memory release storage preserves chart archive data and deletes a selected revision", async () => {
  const storage = new KubernetesReleaseStorage("memory");
  const options = { namespace: "demo" };
  const release: HelmReleaseStorageRecord = {
    name: "sample",
    namespace: "demo",
    revision: 1,
    status: "deployed",
    chart: { metadata: { name: "sample", version: "1.0.0" }, values: {}, dependencies: [], templates: [{ name: "templates/app.yaml", data: "YXBpVmVyc2lvbjogdjE=" }], files: [] },
    manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n",
    labels: {},
  };
  await storage.create(release, options);
  await storage.create({ ...release, revision: 2 }, options);
  const stored = await storage.list(options);
  assert.equal((stored[0]?.chart?.templates as readonly unknown[]).length, 1);
  await storage.delete("sample", 1, options);
  assert.deepEqual((await storage.list(options)).map((item) => item.revision), [2]);
});

test("SQL release storage reports its Helm connection setting", { skip: Boolean(process.env.HELM_DRIVER_SQL_CONNECTION_STRING) }, async () => {
  const originalDriver = process.env.HELM_DRIVER;
  const originalConnectionString = process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
  process.env.HELM_DRIVER = "sql";
  delete process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
  const storage = new KubernetesReleaseStorage();
  try {
    await assert.rejects(storage.list({ namespace: "demo" }), /HELM_DRIVER_SQL_CONNECTION_STRING/u);
  } finally {
    await storage.close();
    if (originalDriver === undefined) delete process.env.HELM_DRIVER;
    else process.env.HELM_DRIVER = originalDriver;
    if (originalConnectionString === undefined) delete process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
    else process.env.HELM_DRIVER_SQL_CONNECTION_STRING = originalConnectionString;
  }
});

test("SQL release storage creates, updates, lists, and deletes releases in PostgreSQL", { skip: !process.env.HELM_TEST_POSTGRES_CONNECTION_STRING }, async () => {
  const originalConnectionString = process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
  process.env.HELM_DRIVER_SQL_CONNECTION_STRING = process.env.HELM_TEST_POSTGRES_CONNECTION_STRING;
  const storage = new KubernetesReleaseStorage("sql");
  const options = { namespace: `helm-typescript-${process.pid}` };
  const name = `test-${randomUUID().slice(0, 8)}`;
  const longName = `long-${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const pendingLabels = JSON.parse('{"__proto__":"runtime","team":"runtime"}') as Record<string, string>;
  const pending: HelmReleaseStorageRecord = {
    name,
    namespace: options.namespace,
    revision: 1,
    status: "pending-install",
    description: "Install underway",
    chart: { metadata: { name: "sample", version: "1.2.3", appVersion: "4.5.6" }, values: {}, dependencies: [] },
    config: { replicas: 2 },
    manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n",
    labels: pendingLabels,
  };
  try {
    await storage.create(pending, options);
    await assert.rejects(storage.create(pending, options), /already exists/u);
    const listedPending = (await storage.list(options)).find((release) => release.name === name);
    assert.equal(listedPending?.status, "pending-install");
    assert.equal(Object.hasOwn(listedPending?.labels ?? {}, "__proto__"), true);
    assert.equal(listedPending?.labels["__proto__"], "runtime");

    await storage.update({ ...pending, status: "deployed", labels: { team: "platform", environment: "test" } }, options);
    const allReleases = await storage.list({ allNamespaces: true });
    const stored = allReleases.find((release) => release.name === name);
    assert.ok(stored);
    assert.equal(stored.status, "deployed");
    assert.deepEqual(stored.labels, {
      team: "platform",
      environment: "test",
      name,
      owner: "helm",
      status: "deployed",
      version: "1",
    });

    await storage.delete(name, 1, options);
    assert.equal((await storage.list(options)).some((release) => release.name === name), false);

    await storage.create({ ...pending, name: longName }, options);
    assert.ok((await storage.list(options)).some((release) => release.name === longName));
    await storage.delete(longName, 1, options);
  } finally {
    await storage.delete(name, 1, options).catch(() => undefined);
    await storage.delete(longName, 1, options).catch(() => undefined);
    await storage.close();
    if (originalConnectionString === undefined) delete process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
    else process.env.HELM_DRIVER_SQL_CONNECTION_STRING = originalConnectionString;
  }
});

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env });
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
