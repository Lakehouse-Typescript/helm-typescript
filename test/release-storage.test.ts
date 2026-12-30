import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { testPostgresConnectionString } from "./isolated-home.js";
import { encodeHelmReleaseRecord, helmReleaseStorageKey, KubernetesReleaseStorage, listHelmReleases, type HelmReleaseStorageRecord } from "../src/releases/release-storage.js";
import { ClusterSession } from "../src/releases/release-session.js";
import { createKubeconfig, startFakeCluster, type FakeCluster, type FakeClusterOptions } from "./fake-cluster.js";

/** Runs a test with a cluster of its own. */
async function withCluster(options: FakeClusterOptions, action: (cluster: FakeCluster, kubeConfig: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-storage-"));
  const cluster = await startFakeCluster(options);
  try {
    const kubeConfig = path.join(directory, "kubeconfig");
    await writeFile(kubeConfig, createKubeconfig(cluster.url));
    await action(cluster, kubeConfig);
  } finally {
    await cluster.close();
    await rm(directory, { recursive: true });
  }
}

/** A release with all fields that Helm stores, even if they are empty. */
const release: HelmReleaseStorageRecord = {
  name: "sample", namespace: "demo", revision: 3, status: "deployed", description: "Install complete", notes: "Ready\n",
  firstDeployed: "2024-05-01T12:00:00Z", lastDeployed: "2024-05-06T07:08:09Z",
  chart: {
    metadata: { name: "sample", version: "1.2.3", appVersion: "4.5.6" }, values: { replicas: 1 }, dependencies: [], templates: [{ name: "templates/app.yaml", data: "YXBpVmVyc2lvbjogdjE=" }],
    files: null, lock: null, schema: null, schemamodtime: "0001-01-01T00:00:00Z",
  },
  config: { replicas: 2 }, manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n", hooks: [{ path: "sample/templates/hook.yaml", manifest: "apiVersion: batch/v1\nkind: Job", last_run: { phase: "" } }],
  applyMethod: "ssa", labels: { team: "runtime" },
};

test("lists the API versions of a cluster for templates", async () => {
  let brokenPath = "";
  const refuse: FakeClusterOptions["refuse"] = ({ path: requestPath }) => requestPath === brokenPath ? { code: 500, reason: "InternalError", message: "broken" } : undefined;
  await withCluster({ refuse }, async (_cluster, kubeConfig) => {
    const { apiVersions = [] } = await new ClusterSession({ kubeConfig }).getCapabilities();
    for (const version of ["v1", "v1/ConfigMap", "apps/v1", "apps/v1/Deployment"]) assert.ok(apiVersions.includes(version), version);
    brokenPath = "/apis";
    await assert.rejects(new ClusterSession({ kubeConfig }).getCapabilities(), /could not get apiVersions from Kubernetes/u);
  });
});

test("says why releases can't be listed", async () => {
  let message = "";
  const refuse: FakeClusterOptions["refuse"] = () => ({ code: 403, reason: "Forbidden", message });
  await withCluster({ refuse }, async (_cluster, kubeConfig) => {
    message = "release access was denied";
    await assert.rejects(new KubernetesReleaseStorage("secret").list({ kubeConfig }), { message: `list: failed to list: ${message}` });
  });
});

test("keeps releases in Secrets and ConfigMaps", async () => {
  for (const [driver, kind] of [["secret", "Secret"], ["configmap", "ConfigMap"]] as const) {
    const objects = [{ apiVersion: "v1", kind: "Namespace", metadata: { name: "demo" } }];
    await withCluster({ objects }, async (cluster, kubeConfig) => {
      const storage = new KubernetesReleaseStorage(driver);
      const options = { kubeConfig, namespace: "demo" };
      const readObject = (): { readonly labels: Readonly<Record<string, string>>; readonly content: Readonly<Record<string, unknown>>; readonly type: unknown } => {
        const object = cluster.getObject(kind, "demo", helmReleaseStorageKey(release.name, release.revision));
        const { release: text } = object?.data as { readonly release: string };
        const encoded = driver === "secret" ? Buffer.from(text, "base64").toString() : text;
        return { labels: object?.metadata.labels ?? {}, content: JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString()), type: object?.type };
      };

      await storage.create({ ...release, status: "pending-install", description: "Initial install underway" }, options);
      const { createdAt, ...createdLabels } = readObject().labels;
      assert.match(createdAt ?? "", /^\d+$/u);
      assert.deepEqual(createdLabels, { name: "sample", owner: "helm", status: "pending-install", team: "runtime", version: "3" });
      await assert.rejects(storage.create(release, options), /already exists/u);

      await storage.update(release, options);
      const { labels: { modifiedAt, ...updatedLabels }, content, type } = readObject();
      assert.match(modifiedAt ?? "", /^\d+$/u);
      assert.deepEqual(updatedLabels, { name: "sample", owner: "helm", status: "deployed", team: "runtime", version: "3" });
      assert.equal(type, driver === "secret" ? "helm.sh/release.v1" : undefined);
      assert.deepEqual([content.name, content.namespace, content.version, content.apply_method], ["sample", "demo", 3, "ssa"]);
      assert.deepEqual(content.info, {
        first_deployed: "2024-05-01T12:00:00Z", last_deployed: "2024-05-06T07:08:09Z", description: "Install complete", status: "deployed", notes: "Ready\n",
      });

      const stored = await storage.list(options);
      assert.equal(stored.length, 1);
      const { labels, ...fields } = stored[0] ?? assert.fail();
      const { labels: _labels, ...expected } = release;
      assert.deepEqual(fields, { ...expected, chartName: "sample", chartVersion: "1.2.3", appVersion: "4.5.6" });
      assert.deepEqual(labels, { ...updatedLabels, modifiedAt });
      await storage.delete("sample", 3, options);
      assert.deepEqual(await storage.list(options), []);
    });
  }
  assert.equal(helmReleaseStorageKey("sample", 7), "sh.helm.release.v1.sample.v7");
});

test("asks for releases as another user, in one or all namespaces", async () => {
  await withCluster({}, async (cluster, kubeConfig) => {
    // The selector of the options is for the listed releases, not for the request.
    await listHelmReleases({ kubeConfig, namespace: "demo", selector: "team=blue", kubeAsUser: "reader", kubeAsGroups: ["team:blue", "team:green"] });
    await listHelmReleases({ kubeConfig, allNamespaces: true });
    const [first, second] = cluster.requests.filter(({ path: requestPath }) => requestPath.endsWith("/secrets"));
    assert.deepEqual([first?.path, first?.query.labelSelector], ["/api/v1/namespaces/demo/secrets", "owner=helm"]);
    assert.deepEqual([first?.headers["impersonate-user"], first?.headers["impersonate-group"]], ["reader", "team:blue, team:green"]);
    assert.equal(second?.path, "/api/v1/secrets");
  });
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
  await storage.create({ ...release, revision: 1 }, options);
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

test("SQL release storage creates, updates, lists, and deletes releases in PostgreSQL", { skip: !testPostgresConnectionString }, async () => {
  const originalConnectionString = process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
  process.env.HELM_DRIVER_SQL_CONNECTION_STRING = testPostgresConnectionString;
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
