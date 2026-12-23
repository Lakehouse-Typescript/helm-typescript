import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadChart } from "../src/chart.js";
import { toReleaseChart } from "../src/release-install.js";
import { KubernetesReleaseStorage } from "../src/release-storage.js";
import { rollbackRelease } from "../src/release-rollback.js";
import { upgradeRelease } from "../src/release-upgrade.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function createVersionKubeConfig(directory: string): Promise<{ path: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    const url = new URL(_request.url ?? "/", "http://localhost");
    const responses: Record<string, unknown> = {
      "/version": { major: "1", minor: "37", gitVersion: "v1.37.0" },
      "/api": { versions: ["v1"] },
      "/apis": { groups: [{ name: "example.io", versions: [{ groupVersion: "example.io/v1", version: "v1" }] }] },
      "/api/v1": { groupVersion: "v1", resources: [{ kind: "ConfigMap", name: "configmaps", namespaced: true, singularName: "configmap", verbs: ["get"] }] },
      "/apis/example.io/v1": { groupVersion: "example.io/v1", resources: [{ kind: "Widget", name: "widgets", namespaced: true, singularName: "widget", verbs: ["get"] }] },
    };
    response.end(JSON.stringify(responses[url.pathname] ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const kubeConfigPath = path.join(directory, "version-kubeconfig");
  await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);
  return {
    path: kubeConfigPath,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test("upgrade includes enabled subchart notes when requested", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-upgrade-subchart-notes-"));
  const chartPath = path.join(directory, "sample");
  const childPath = path.join(chartPath, "charts", "child");
  const versionKubeConfig = await createVersionKubeConfig(directory);
  try {
    await createChartFixture(chartPath, "1.0.0", "default", false);
    await writeFile(path.join(chartPath, "templates", "capabilities.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: capabilities
data:
  custom: {{ if .Capabilities.APIVersions.Has "example.io/v1/Widget" }}{{ "present" | quote }}{{ else }}{{ "missing" | quote }}{{ end }}
  missing: {{ if .Capabilities.APIVersions.Has "example.io/v1/Missing" }}{{ "present" | quote }}{{ else }}{{ "missing" | quote }}{{ end }}
  kubeVersion: {{ .Capabilities.KubeVersion.Version | quote }}
`);
    await mkdir(path.join(childPath, "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n");
    await writeFile(path.join(chartPath, "templates", "NOTES.txt"), "parent note\n");
    await writeFile(path.join(chartPath, "templates", "dns.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: dns-result\ndata:\n  address: {{ getHostByName \"localhost\" | quote }}\n");
    await writeFile(path.join(childPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childPath, "templates", "NOTES.txt"), "child note for {{ .Release.Name }}\n");
    const chart = await loadChart(chartPath);
    const storage = new KubernetesReleaseStorage("memory");
    await storage.create({
      name: "sample",
      namespace: "demo",
      revision: 1,
      status: "deployed",
      chart: toReleaseChart(chart),
      config: {},
      manifest: "",
      labels: {},
    }, { namespace: "demo" });

    const result = await upgradeRelease(chart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig: versionKubeConfig.path,
      dryRun: "client",
      renderSubchartNotes: true,
      enableDNS: true,
    }, storage);
    assert.equal(result.release.notes, "parent note\n\nchild note for sample\n");
    assert.match(result.release.manifest ?? "", /(?:127\.0\.0\.1|::1)/u);
    assert.match(result.release.manifest ?? "", /custom: "present"/u);
    assert.match(result.release.manifest ?? "", /missing: "missing"/u);
    assert.match(result.release.manifest ?? "", /kubeVersion: "v1\.37\.0"/u);
  } finally {
    await versionKubeConfig.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrades a release, runs upgrade hooks, removes obsolete resources, and preserves kept resources", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-upgrade-"));
  const oldChartPath = path.join(directory, "old-chart");
  const newChartPath = path.join(directory, "new-chart");
  await createChartFixture(oldChartPath, "1.0.0", "old-default", false);
  await createChartFixture(newChartPath, "2.0.0", "new-default", true);
  const oldChart = await loadChart(oldChartPath);
  const newChart = await loadChart(newChartPath);
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const resources = new Map<string, Record<string, unknown>>([
    ["existing", configMap("existing", "demo", "stored")],
    ["obsolete", configMap("obsolete", "demo", "remove me")],
    ["retained", configMap("retained", "demo", "keep me", { "helm.sh/resource-policy": "keep" })],
  ]);
  const server = createServer(async (request, response) => {
    let bodyText = "";
    for await (const chunk of request) bodyText += chunk.toString();
    const body = bodyText === "" ? {} : JSON.parse(bodyText) as Record<string, unknown>;
    const url = new URL(request.url ?? "/", "http://localhost");
    requests.push({ method: request.method ?? "", path: url.pathname, body });
    const json = (status: number, value: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === "/openapi/v2") {
      json(200, {
        swagger: "2.0",
        definitions: {
          "io.k8s.api.core.v1.ConfigMap": {
            type: "object",
            "x-kubernetes-group-version-kind": [{ group: "", version: "v1", kind: "ConfigMap" }],
            properties: {
              apiVersion: { type: "string" },
              kind: { type: "string" },
              metadata: { type: "object", additionalProperties: true },
              data: { type: "object", additionalProperties: { type: "string" } },
            },
          },
        },
      });
      return;
    }
    if (url.pathname === "/version") {
      json(200, { major: "1", minor: "37", gitVersion: "v1.37.0" });
      return;
    }
    if (url.pathname === "/api") {
      json(200, { versions: ["v1"] });
      return;
    }
    if (url.pathname === "/apis") {
      json(200, { groups: [] });
      return;
    }
    if (url.pathname === "/api/v1") {
      json(200, {
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: "v1",
        resources: [{ name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", verbs: ["create", "get", "list", "patch", "update", "delete"] }],
      });
      return;
    }
    if (url.pathname.startsWith("/api/v1/namespaces/demo/configmaps/")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      if (request.method === "GET") {
        const current = resources.get(name);
        if (current) json(200, current);
        else json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
      } else if (request.method === "PATCH") {
        const metadata = body.metadata as { name?: string } | undefined;
        if (metadata?.name === "fail-upgrade") {
          json(500, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "InternalError", code: 500, message: "fixture upgrade failure" });
          return;
        }
        resources.set(name, body);
        json(200, body);
      } else if (request.method === "DELETE") {
        resources.delete(name);
        json(200, { apiVersion: "v1", kind: "Status", status: "Success", code: 200 });
      } else json(405, { message: "method not allowed" });
      return;
    }
    json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404, message: `not found: ${url.pathname}` });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: demo\ncurrent-context: test\n`);

    const storage = new KubernetesReleaseStorage("memory");
    await storage.create({
      name: "sample",
      namespace: "demo",
      revision: 1,
      status: "deployed",
      firstDeployed: "2025-01-01T00:00:00.000Z",
      lastDeployed: "2025-01-01T00:00:00.000Z",
      description: "Install complete",
      chart: toReleaseChart(oldChart),
      config: { message: "stored" },
      manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: existing\n  namespace: demo\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: obsolete\n  namespace: demo\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: retained\n  namespace: demo\n  annotations:\n    helm.sh/resource-policy: keep\n",
      applyMethod: "ssa",
      labels: { team: "ops" },
    }, { namespace: "demo" });

    const labels = JSON.parse('{"__proto__":"platform"}') as Record<string, string>;
    labels.team = "platform";
    const result = await upgradeRelease(newChart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      labels,
      colorMode: "never",
    }, storage);

    assert.equal(result.release.revision, 2);
    assert.equal(result.release.status, "deployed");
    assert.equal(result.release.chartVersion, "2.0.0");
    assert.deepEqual(result.release.config, { message: "stored" });
    assert.deepEqual(result.release.labels, JSON.parse('{"__proto__":"platform","team":"platform"}') as Record<string, string>);
    assert.equal((resources.get("existing")?.data as Record<string, unknown> | undefined)?.message, "stored");
    assert.ok(resources.has("fresh"));
    assert.equal(resources.has("obsolete"), false);
    assert.equal(resources.has("retained"), true);
    assert.ok(resources.has("before-upgrade"));
    assert.ok(resources.has("after-upgrade"));
    const history = await storage.list({ namespace: "demo" });
    assert.deepEqual(history.map((release) => [release.revision, release.status]), [[1, "superseded"], [2, "deployed"]]);
    const preHookPatch = requests.findIndex((request) => request.method === "PATCH" && request.path.endsWith("/before-upgrade"));
    const workloadPatch = requests.findIndex((request) => request.method === "PATCH" && request.path.endsWith("/existing"));
    const postHookPatch = requests.findIndex((request) => request.method === "PATCH" && request.path.endsWith("/after-upgrade"));
    assert.ok(preHookPatch >= 0 && preHookPatch < workloadPatch && workloadPatch < postHookPatch);
    assert.match(result.output, /Release "sample" has been upgraded/u);

    const postRendered = await upgradeRelease(newChart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      dryRun: "client",
      postRenderer: {
        async run(manifests) {
          const rendered = Buffer.isBuffer(manifests) ? manifests.toString("utf8") : manifests;
          return Buffer.from(rendered.replace('  legacy: "new-default"', '  legacy: "post-rendered"'));
        },
      },
    }, storage);
    assert.match(postRendered.release.manifest ?? "", /legacy: "post-rendered"/u);

    const second = await upgradeRelease(newChart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      historyMax: 1,
    }, storage);
    assert.equal(second.release.revision, 3);
    assert.equal(resources.has("fresh"), true);
    const retainedHistory = await storage.list({ namespace: "demo" });
    assert.deepEqual(retainedHistory.map((release) => [release.revision, release.status]), [[2, "superseded"], [3, "deployed"]]);

    const failedChartPath = path.join(directory, "failed-chart");
    await createChartFixture(failedChartPath, "3.0.0", "failed-default", false);
    await writeFile(path.join(failedChartPath, "templates", "failed-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: fail-upgrade\n  annotations:\n    helm.sh/hook: pre-upgrade\n");
    await assert.rejects(upgradeRelease(await loadChart(failedChartPath), {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
    }, storage), /failed pre-upgrade/u);
    const failedHistory = await storage.list({ namespace: "demo" });
    assert.deepEqual(failedHistory.map((release) => [release.revision, release.status]), [[2, "superseded"], [3, "deployed"], [4, "failed"]]);
    assert.equal((resources.get("existing")?.data as Record<string, unknown> | undefined)?.message, "stored");

    const rolledBack = await rollbackRelease({ releaseName: "sample", namespace: "demo", kubeConfig }, storage);
    assert.equal(rolledBack.release.revision, 5);
    assert.equal(rolledBack.release.status, "deployed");
    assert.equal(rolledBack.release.rollbackRevision, 3);
    assert.equal(rolledBack.release.chartVersion, "2.0.0");
    assert.ok(resources.has("before-rollback"));
    assert.ok(resources.has("after-rollback"));
    assert.ok(resources.has("fresh"));
    assert.match(rolledBack.output, /Rollback was a success/u);
    const rollbackHistory = await storage.list({ namespace: "demo" });
    assert.deepEqual(rollbackHistory.map((release) => [release.revision, release.status]), [
      [2, "superseded"], [3, "superseded"], [4, "failed"], [5, "deployed"],
    ]);

    const automaticRollbackChartPath = path.join(directory, "automatic-rollback-chart");
    await createChartFixture(automaticRollbackChartPath, "4.0.0", "rollback-failure", false);
    await writeFile(path.join(automaticRollbackChartPath, "templates", "failed-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: fail-upgrade\n  annotations:\n    helm.sh/hook: pre-upgrade\n");
    await assert.rejects(upgradeRelease(await loadChart(automaticRollbackChartPath), {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      rollbackOnFailure: true,
    }, storage), /rolled back due to rollback-on-failure being set: failed pre-upgrade:/u);
    const automaticallyRolledBackHistory = await storage.list({ namespace: "demo" });
    assert.deepEqual(automaticallyRolledBackHistory.map((release) => [release.revision, release.status]), [
      [2, "superseded"], [3, "superseded"], [4, "failed"], [5, "superseded"], [6, "failed"], [7, "deployed"],
    ]);
    assert.equal(automaticallyRolledBackHistory.at(-1)?.rollbackRevision, 5);
    assert.equal(automaticallyRolledBackHistory.at(-1)?.chartVersion, "2.0.0");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrade client dry-run reuses prior values without changing release history", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-upgrade-dry-run-"));
  const oldChartPath = path.join(directory, "old-chart");
  const chartPath = path.join(directory, "chart");
  const versionKubeConfig = await createVersionKubeConfig(directory);
  await createChartFixture(oldChartPath, "1.0.0", "old-default", false);
  await createChartFixture(chartPath, "2.0.0", "new-default", false);
  try {
    const oldChart = await loadChart(oldChartPath);
    const chart = await loadChart(chartPath);
    const storage = new KubernetesReleaseStorage("memory");
    await storage.create({
      name: "sample",
      namespace: "demo",
      revision: 4,
      status: "deployed",
      chart: toReleaseChart(oldChart),
      config: { message: "stored" },
      manifest: "",
      labels: {},
    }, { namespace: "demo" });
    const result = await upgradeRelease(chart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig: versionKubeConfig.path,
      dryRun: "client",
      colorMode: "never",
    }, storage);
    assert.equal(result.release.revision, 5);
    assert.equal(result.release.status, "pending-upgrade");
    assert.deepEqual(result.release.config, { message: "stored" });
    assert.match(result.release.manifest ?? "", /message: "stored"/u);
    assert.match(result.release.manifest ?? "", /revision: "5"/u);
    assert.match(result.output, /STATUS: pending-upgrade/u);
    assert.deepEqual((await storage.list({ namespace: "demo" })).map((release) => [release.revision, release.status]), [[4, "deployed"]]);

    const reused = await upgradeRelease(chart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig: versionKubeConfig.path,
      dryRun: "client",
      reuseValues: true,
      values: { extra: "new" },
    }, storage);
    assert.deepEqual(reused.release.config, { message: "stored", extra: "new" });
    assert.match(reused.release.manifest ?? "", /legacy: "old-default"/u);

    const reset = await upgradeRelease(chart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig: versionKubeConfig.path,
      dryRun: "client",
      resetValues: true,
      values: { message: "reset" },
    }, storage);
    assert.deepEqual(reset.release.config, { message: "reset" });
    assert.match(reset.release.manifest ?? "", /legacy: "new-default"/u);

    const resetThenReuse = await upgradeRelease(chart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig: versionKubeConfig.path,
      dryRun: "client",
      resetThenReuseValues: true,
      values: { extra: "new" },
    }, storage);
    assert.deepEqual(resetThenReuse.release.config, { message: "stored", extra: "new" });
    assert.match(resetThenReuse.release.manifest ?? "", /legacy: "new-default"/u);

    const json = await upgradeRelease(chart, {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig: versionKubeConfig.path,
      dryRun: "client",
      output: "json",
    }, storage);
    assert.equal(JSON.parse(json.output).version, 5);
  } finally {
    await versionKubeConfig.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrade requires a deployed release when the latest revision is uninstalled", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-upgrade-uninstalled-"));
  const chartPath = path.join(directory, "chart");
  const versionKubeConfig = await createVersionKubeConfig(directory);
  await createChartFixture(chartPath, "1.0.0", "default", false);
  try {
    const chart = await loadChart(chartPath);
    const storage = new KubernetesReleaseStorage("memory");
    await storage.create({ name: "sample", namespace: "demo", revision: 1, status: "deployed", chart: toReleaseChart(chart), config: {}, manifest: "", labels: {} }, { namespace: "demo" });
    await storage.create({ name: "sample", namespace: "demo", revision: 2, status: "uninstalled", chart: toReleaseChart(chart), config: {}, manifest: "", labels: {} }, { namespace: "demo" });
    await assert.rejects(upgradeRelease(chart, {
      releaseName: "sample", namespace: "demo", dryRun: "client", kubeConfig: versionKubeConfig.path,
    }, storage), /"sample" has no deployed releases/u);
  } finally {
    await versionKubeConfig.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback dry-run creates a preview from the previous stored revision", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-rollback-dry-run-"));
  const chartPath = path.join(directory, "chart");
  const versionKubeConfig = await createVersionKubeConfig(directory);
  await createChartFixture(chartPath, "1.0.0", "default", false);
  try {
    const chart = await loadChart(chartPath);
    const storage = new KubernetesReleaseStorage("memory");
    await storage.create({
      name: "sample",
      namespace: "demo",
      revision: 1,
      status: "superseded",
      chart: toReleaseChart(chart),
      config: { message: "revision-one" },
      manifest: "",
      labels: {},
    }, { namespace: "demo" });
    await storage.create({
      name: "sample",
      namespace: "demo",
      revision: 2,
      status: "deployed",
      chart: toReleaseChart(chart),
      config: { message: "revision-two" },
      manifest: "",
      labels: {},
    }, { namespace: "demo" });
    const result = await rollbackRelease({
      releaseName: "sample", namespace: "demo", dryRun: "client", kubeConfig: versionKubeConfig.path,
    }, storage);
    assert.equal(result.release.revision, 3);
    assert.equal(result.release.rollbackRevision, 1);
    assert.equal(result.release.status, "pending-rollback");
    assert.deepEqual(result.release.config, { message: "revision-one" });
    assert.deepEqual((await storage.list({ namespace: "demo" })).map((release) => [release.revision, release.status]), [
      [1, "superseded"], [2, "deployed"],
    ]);
  } finally {
    await versionKubeConfig.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrade CLI help and argument validation expose the release lifecycle flags", () => {
  const help = execFileSync(process.execPath, [cliPath, "upgrade", "--help"], { encoding: "utf8" });
  assert.match(help, /helm upgrade \[RELEASE\] \[CHART\]/u);
  assert.match(help, /--install/u);
  assert.match(help, /--reuse-values/u);
  assert.match(help, /--reset-then-reuse-values/u);
  assert.match(help, /--render-subchart-notes\s+if set, render subchart notes along with the parent/u);
  assert.match(help, /--enable-dns\s+enable DNS lookups when rendering templates/u);
  assert.match(help, /--server-side string/u);
  assert.match(help, /--rollback-on-failure/u);
  assert.match(help, /--wait WaitStrategy\[=watcher\]\s+wait until resources are ready/u);
  assert.match(help, /Default when flag is omitted: 'hookOnly'/u);
  assert.match(help, /--pass-credentials-all\s+pass --username\/--password credentials across all registries\/repositories/u);
  assert.match(help, /--disable-openapi-validation\s+if set, the upgrade process will not validate rendered templates against the Kubernetes OpenAPI Schema/u);
  assert.match(help, /--ca-file string/u);
  assert.match(help, /--cert-file string/u);
  assert.match(help, /--create-namespace/u);
  assert.match(help, /--insecure-skip-tls-verify/u);
  assert.match(help, /--key-file string/u);
  assert.match(help, /--keyring string/u);
  assert.match(help, /--plain-http/u);
  assert.match(help, /--skip-crds/u);
  assert.match(help, /--verify/u);

  const missingChart = spawnSync(process.execPath, [cliPath, "upgrade", "sample"], { encoding: "utf8" });
  assert.equal(missingChart.status, 1);
  assert.equal(missingChart.stderr, 'Error: "helm upgrade" requires 2 arguments\n\nUsage:  helm upgrade [RELEASE] [CHART] [flags]\n');

  const invalidHistory = spawnSync(process.execPath, [cliPath, "upgrade", "sample", "./chart", "--history-max=invalid"], { encoding: "utf8" });
  assert.equal(invalidHistory.status, 1);
  assert.equal(invalidHistory.stderr, 'Error: invalid argument "invalid" for "--history-max" flag: strconv.ParseInt: parsing "invalid": invalid syntax\n');

  const invalidOutput = spawnSync(process.execPath, [cliPath, "upgrade", "sample", "./chart", "--output=xml"], { encoding: "utf8" });
  assert.equal(invalidOutput.status, 1);
  assert.equal(invalidOutput.stderr, 'Error: invalid argument "xml" for "-o, --output" flag: invalid format type\n');
});

test("upgrade client dry-run checks cluster reachability before release history", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-upgrade-reachability-"));
  const chartPath = path.join(directory, "chart");
  const kubeConfigPath = path.join(directory, "kubeconfig");
  await createChartFixture(chartPath, "1.0.0", "preview", false);
  await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: https://127.0.0.1:1\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);
  try {
    const result = spawnSync(process.execPath, [
      cliPath, "upgrade", "sample", chartPath, "--dry-run=client", "--kubeconfig", kubeConfigPath,
    ], { encoding: "utf8", env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" } });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'Error: UPGRADE FAILED: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": dial tcp 127.0.0.1:1: connect: connection refused\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrade --install renders an install preview when no release exists", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-upgrade-install-"));
  const chartPath = path.join(directory, "chart");
  await createChartFixture(chartPath, "1.0.0", "preview", false);
  try {
    const result = spawnSync(process.execPath, [cliPath, "upgrade", "--install", "--dry-run=client", "sample", chartPath], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /STATUS: pending-install/u);
    assert.match(result.stdout, /message: "preview"/u);

    const json = spawnSync(process.execPath, [cliPath, "upgrade", "--install", "--dry-run=client", "--output=json", "sample", chartPath], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(json.status, 0);
    assert.equal(JSON.parse(json.stdout).info.status, "pending-install");
    assert.equal(JSON.parse(json.stdout).apply_method, "ssa");
    assert.equal(JSON.parse(json.stdout).chart.metadata.name, "sample");

    const rollbackFlag = spawnSync(process.execPath, [cliPath, "upgrade", "--install", "--rollback-on-failure", "--dry-run=client", "sample", chartPath], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(rollbackFlag.status, 0);
    assert.match(rollbackFlag.stdout, /STATUS: pending-install/u);

    const atomicAlias = spawnSync(process.execPath, [cliPath, "upgrade", "--install", "--atomic", "--dry-run=client", "sample", chartPath], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(atomicAlias.status, 0);
    assert.match(atomicAlias.stdout, /STATUS: pending-install/u);

    const legacyWait = spawnSync(process.execPath, [cliPath, "upgrade", "--install", "--dry-run=client", "--wait=legacy", "sample", chartPath], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(legacyWait.status, 0, legacyWait.stderr);
    assert.match(legacyWait.stdout, /STATUS: pending-install/u);

    const credentialFlag = spawnSync(process.execPath, [
      cliPath, "upgrade", "--install", "--dry-run=client", "--pass-credentials-all", "--username", "user", "--password", "pass", "sample", chartPath,
    ], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(credentialFlag.status, 0, credentialFlag.stderr);

    const disabledOpenApiValidation = spawnSync(process.execPath, [
      cliPath, "upgrade", "--install", "--dry-run=client", "--disable-openapi-validation", "sample", chartPath,
    ], {
      encoding: "utf8",
      env: { ...process.env, HELM_DRIVER: "memory", HELM_COLOR: "never" },
    });
    assert.equal(disabledOpenApiValidation.status, 0, disabledOpenApiValidation.stderr);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback CLI parses revisions before applying Helm's reachability check", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-rollback-arguments-"));
  const kubeConfigPath = path.join(directory, "unreachable-kubeconfig");
  await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: https://127.0.0.1:1\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);
  try {
    const help = execFileSync(process.execPath, [cliPath, "rollback", "--help"], { encoding: "utf8" });
    assert.match(help, /helm rollback <RELEASE> \[REVISION\]/u);
    assert.match(help, /roll back to the previous release/u);
    assert.match(help, /--wait-for-jobs/u);

    const invalidRevision = spawnSync(process.execPath, [cliPath, "rollback", "sample", "latest"], { encoding: "utf8" });
    assert.equal(invalidRevision.status, 1);
    assert.match(invalidRevision.stderr, /could not convert revision to a number/u);

    const negativeRevision = spawnSync(process.execPath, [cliPath, "rollback", "--kubeconfig", kubeConfigPath, "sample", "-1"], { encoding: "utf8" });
    assert.equal(negativeRevision.status, 1);
    assert.equal(negativeRevision.stderr, 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": dial tcp 127.0.0.1:1: connect: connection refused\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function createChartFixture(chartPath: string, version: string, message: string, withUpgradeHooks: boolean): Promise<void> {
  await mkdir(path.join(chartPath, "templates"), { recursive: true });
  await writeFile(path.join(chartPath, "Chart.yaml"), `apiVersion: v2\nname: sample\nversion: ${version}\n`);
  await writeFile(path.join(chartPath, "values.yaml"), `message: ${message}\nlegacy: ${message}\n`);
  await writeFile(path.join(chartPath, "templates", "existing.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: existing\ndata:\n  message: {{ .Values.message | quote }}\n  legacy: {{ .Values.legacy | quote }}\n  revision: {{ .Release.Revision | quote }}\n");
  if (!withUpgradeHooks) return;
  await writeFile(path.join(chartPath, "templates", "fresh.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: fresh\ndata:\n  message: created\n");
  await writeFile(path.join(chartPath, "templates", "pre-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: before-upgrade\n  annotations:\n    helm.sh/hook: pre-upgrade\n");
  await writeFile(path.join(chartPath, "templates", "post-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: after-upgrade\n  annotations:\n    helm.sh/hook: post-upgrade\n");
  await writeFile(path.join(chartPath, "templates", "pre-rollback-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: before-rollback\n  annotations:\n    helm.sh/hook: pre-rollback\n");
  await writeFile(path.join(chartPath, "templates", "post-rollback-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: after-rollback\n  annotations:\n    helm.sh/hook: post-rollback\n");
}

function configMap(name: string, namespace: string, message: string, annotations: Record<string, string> = {}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name, namespace, labels: { "app.kubernetes.io/managed-by": "Helm" }, annotations: {
      "meta.helm.sh/release-name": "sample",
      "meta.helm.sh/release-namespace": namespace,
      ...annotations,
    } },
    data: { message },
  };
}
