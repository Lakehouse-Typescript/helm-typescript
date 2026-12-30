import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./isolated-home.js";
import type { HelmChart } from "../src/charts/chart.js";
import {
  HelmOperationError, installChart, KubernetesReleaseStorage, ReleaseCleanupError, ReleaseNotFoundError, ReleaseTestError, rollbackRelease, runReleaseTests, uninstallRelease, upgradeRelease,
  type HelmWaitSetting, type WritableReleaseStorage,
} from "../src/index.js";
import { resolveHelmWaitStrategy } from "../src/releases/release-session.js";
import { createKubeconfig, startFakeCluster, type FakeCluster, type FakeClusterOptions, type FakeObject, type JsonObject } from "./fake-cluster.js";

/* What the recordings of the real Helm in release-scenarios.test.ts can't show: the library itself, and where helm-typescript differs on purpose. */

type Templates = Readonly<Record<string, string>>;

function createTestChart(templates: Templates, metadata: Partial<HelmChart["metadata"]> = {}, dependencies: readonly HelmChart[] = []): HelmChart {
  return {
    path: "web", metadata: { apiVersion: "v2", name: "web", version: "1.0.0", ...metadata }, values: { a: "1" }, dependencies: [...dependencies],
    templates: Object.entries(templates).map(([name, text]) => ({ name: `templates/${name}`, data: Buffer.from(text) })), files: [], raw: new Map(),
  };
}

const configMap = (name: string, metadata = ""): string => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n${metadata}data: {a: '{{ .Values.a }}'}\n`;
const hook = (name: string, event: string): string => `apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: ${name}\n  annotations: {helm.sh/hook: ${event}}\nspec: {}\n`;
const simple = createTestChart({ "one.yaml": configMap("one") });
const target = { releaseName: "rel", namespace: "default" };

interface ClusterTest {
  readonly cluster: FakeCluster;
  readonly kubeConfig: string;
  readonly storage: KubernetesReleaseStorage;
  listRevisions(): Promise<readonly string[]>;
}

/** Runs a test with a cluster of its own, and with releases in memory. */
async function withCluster(action: (context: ClusterTest) => Promise<void>, options: FakeClusterOptions = {}): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-actions-"));
  const cluster = await startFakeCluster(options);
  const storage = new KubernetesReleaseStorage("memory");
  try {
    const kubeConfig = path.join(directory, "kubeconfig");
    await writeFile(kubeConfig, createKubeconfig(cluster.url));
    const listRevisions = async (): Promise<readonly string[]> =>
      (await storage.list({ namespace: "default" })).map(({ revision, status, description }) => `${revision} ${status}: ${description}`);
    await action({ cluster, kubeConfig, storage, listRevisions });
  } finally {
    await cluster.close();
    await rm(directory, { recursive: true });
  }
}

/** Jobs with "fail" in their name fail, and those with "stuck" never end. */
function getJobStatus({ kind, metadata: { name } }: FakeObject): JsonObject | undefined {
  if (kind !== "Job") return undefined;
  if (name.includes("stuck")) return { active: 1 };
  return name.includes("fail") ? { failed: 1, conditions: [{ type: "Failed", status: "True", message: "no luck" }] } : undefined;
}

test("a dry run for the client needs no cluster", async () => {
  const storage = new KubernetesReleaseStorage("memory");
  const chart = createTestChart({ "one.yaml": configMap("one"), "NOTES.txt": "installed {{ .Release.Name }} with {{ .Values.a }}" });
  const { release, output } = await installChart(chart, {
    ...target, kubeApiServer: "http://127.0.0.1:1", dryRun: "client", values: { a: "preview" },
    postRenderer: { run: async (manifests) => Buffer.from(manifests.toString().replace("preview", "changed")) },
  }, storage);
  assert.equal(release.status, "pending-install");
  assert.equal(release.description, "Dry run complete");
  assert.match(release.manifest ?? "", /a: 'changed'/u);
  assert.match(output, /NOTES:\ninstalled rel with preview\n$/u);
  assert.deepEqual(await storage.list({ namespace: "default" }), []);
});

test("notes of subcharts and names from the network are optional", async () => {
  const child = createTestChart({ "NOTES.txt": "{{ .Chart.Name }} of {{ .Release.Name }}" }, { name: "child" });
  const chart = createTestChart({ "NOTES.txt": "parent" }, { dependencies: [{ name: "child", version: "1.0.0" }] }, [child]);
  const options = { ...target, dryRun: "client" } as const, storage = new KubernetesReleaseStorage("memory");
  assert.equal((await installChart(chart, options, storage)).release.notes, "parent");
  assert.equal((await installChart(chart, { ...options, renderSubchartNotes: true }, storage)).release.notes, "parent\nchild of rel");

  const lookup = createTestChart({ "one.yaml": "address: '{{ getHostByName \"localhost\" }}'\nkind: A\napiVersion: v1\n" });
  assert.match((await installChart(lookup, options, storage)).release.manifest ?? "", /address: ''/u);
  assert.match((await installChart(lookup, { ...options, enableDNS: true }, storage)).release.manifest ?? "", /address: '(?:127\.0\.0\.1|::1)'/u);
  const { releaseName: _releaseName, ...unnamed } = options;
  assert.equal((await installChart(lookup, { ...unnamed, nameTemplate: "from-{{ add 1 2 }}" }, storage)).release.name, "from-3");
  assert.match((await installChart(lookup, { ...unnamed, generateName: true, chartReference: "./charts/web" }, storage)).release.name, /^web-\d{10}$/u);
});

test("a release goes through its life in a storage of the caller", async () => {
  await withCluster(async ({ cluster, kubeConfig }) => {
    // The two methods that a storage may leave out are missing here.
    const memory = new KubernetesReleaseStorage("memory");
    const calls: string[] = [];
    const storage: WritableReleaseStorage = {
      list: (options) => memory.list(options),
      create: (release, options) => (calls.push(`create ${release.revision}`), memory.create(release, options)),
      update: (release, options) => (calls.push(`update ${release.revision} ${release.status}`), memory.update(release, options)),
      delete: (name, revision, options) => (calls.push(`delete ${revision}`), memory.delete(name, revision, options)),
    };
    const options = { ...target, kubeConfig };
    assert.equal((await installChart(simple, options, storage)).release.revision, 1);
    const { release, output } = await upgradeRelease(simple, { ...options, values: { a: "2" } }, storage);
    assert.deepEqual([release.revision, release.config], [2, { a: "2" }]);
    assert.match(output, /^Release "rel" has been upgraded\. Happy Helming!\nNAME: rel\n/u);
    assert.deepEqual(cluster.getObject("ConfigMap", "default", "one")?.data, { a: "2" });
    assert.equal((await rollbackRelease(options, storage)).release.rollbackRevision, 1);
    assert.deepEqual(cluster.getObject("ConfigMap", "default", "one")?.data, { a: "1" });
    assert.equal((await uninstallRelease(options, storage)).output, 'release "rel" uninstalled\n');
    assert.deepEqual(cluster.listObjects(), []);
    assert.deepEqual(calls, [
      "create 1", "update 1 deployed", "create 2", "update 1 superseded", "update 2 deployed", "create 3", "update 2 superseded", "update 3 deployed",
      "update 3 uninstalling", "delete 1", "delete 2", "delete 3",
    ]);
  });
});

test("large numbers stay exact on the way to the cluster", async () => {
  const definition: FakeObject = {
    apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition", metadata: { name: "things.example.com" },
    spec: { group: "example.com", scope: "Namespaced", names: { plural: "things", kind: "Thing" }, versions: [{ name: "v1" }] },
  };
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const chart = createTestChart({ "thing.yaml": "apiVersion: example.com/v1\nkind: Thing\nmetadata: {name: t}\nspec: {count: {{ .Values.count }}}\n" });
    await installChart(chart, { ...target, kubeConfig, values: { count: 9_007_199_254_740_993n } }, storage);
    assert.deepEqual((await storage.list({ namespace: "default" }))[0]?.config, { count: 9_007_199_254_740_993n });
    assert.match(cluster.requests.find(({ method, path: url }) => method === "PATCH" && url.includes("/things/t"))?.text ?? "", /"count":9007199254740993\b/u);
  }, { objects: [definition] });
});

test("replacing an object keeps the version that Helm has seen", async () => {
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const options = { ...target, kubeConfig, serverSideApply: false };
    await installChart(simple, options, storage);
    const { resourceVersion } = cluster.getObject("ConfigMap", "default", "one")?.metadata ?? {};
    await upgradeRelease(simple, { ...options, forceReplace: true, values: { a: "2" } }, storage);
    const { body } = cluster.requests.find(({ method }) => method === "PUT") ?? {};
    assert.equal((body as FakeObject).metadata.resourceVersion, resourceVersion);
  });
});

test("options that exclude each other are refused before anything is stored", async () => {
  await withCluster(async ({ kubeConfig, storage, listRevisions }) => {
    const options = { ...target, kubeConfig };
    await installChart(simple, options, storage);
    await assert.rejects(upgradeRelease(simple, { ...options, forceReplace: true, serverSideApply: true }, storage), { message: "invalid operation: cannot use server-side apply and force replace together" });
    await assert.rejects(rollbackRelease({ ...options, revision: 1, forceReplace: true, serverSideApply: true }, storage), { message: "invalid operation: cannot use server-side apply and force replace together" });
    assert.deepEqual(await listRevisions(), ["1 deployed: Install complete"]);
  });
});

test("errors name the action, and keep their cause", async () => {
  await withCluster(async ({ kubeConfig, storage }) => {
    const options = { ...target, kubeConfig };
    const library = createTestChart({}, { type: "library" });
    await assert.rejects(installChart(library, options, storage), (error) => error instanceof HelmOperationError && error.operation === "install" && /not installable/u.test(error.message));
    await assert.rejects(upgradeRelease(simple, options, storage), { name: "HelmOperationError", operation: "upgrade", message: '"rel" has no deployed releases' });
    await assert.rejects(rollbackRelease(options, storage), (error) => error instanceof HelmOperationError && error.operation === "rollback" && error.cause instanceof ReleaseNotFoundError);
    await assert.rejects(uninstallRelease(options, storage), { operation: "uninstall", message: "uninstall: Release not loaded: rel: release: not found" });
    assert.deepEqual(await uninstallRelease({ ...options, ignoreNotFound: true }, storage), { output: 'release "rel" uninstalled\n' });
  });
});

test("a release that can't be read doesn't count as missing", async () => {
  await withCluster(async ({ kubeConfig }) => {
    await assert.rejects(uninstallRelease({ ...target, kubeConfig, ignoreNotFound: true }, new KubernetesReleaseStorage("secret")), /secrets is forbidden/u);
  }, { refuse: ({ path: url }) => url.includes("/secrets") ? { code: 403, reason: "Forbidden", message: "secrets is forbidden" } : undefined });
});

test("a failed test reports the release and its logs", async () => {
  await withCluster(async ({ kubeConfig, storage }) => {
    const options = { ...target, kubeConfig };
    const pod = "apiVersion: v1\nkind: Pod\nmetadata: {name: check, annotations: {helm.sh/hook: test}}\nspec: {containers: [{name: main}]}\n";
    await installChart(createTestChart({ "check.yaml": pod, "fail.yaml": hook("fail", "test") }), options, storage);
    const { output } = await runReleaseTests({ ...options, logs: true, includeHookNames: ["check"] }, storage);
    assert.match(output, /TEST SUITE: {5}check\n[^]*Phase: {10}Succeeded\n[^]*POD LOGS: check \(main\)\nlog of check\/main\n/u);
    await assert.rejects(runReleaseTests(options, storage), ({ cause }: HelmOperationError) =>
      cause instanceof ReleaseTestError && /TEST SUITE: {5}fail\n[^]*Phase: {10}Failed\n/u.test(cause.output) && cause.release.hooks?.length === 2 && /Job\/default\/fail/u.test(cause.message));
  }, { getStatus: getJobStatus });
});

test("filtered tests end up after the others and never lose them", async () => {
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const options = { ...target, kubeConfig };
    await installChart(createTestChart(Object.fromEntries(["a", "b", "c", "d"].map((name) => [`${name}.yaml`, hook(name, "test")]))), options, storage);
    const getNames = (hooks: readonly unknown[] = []) => hooks.map((found) => (found as { readonly name: string }).name).join("");
    const running: string[] = [];
    const observed = new Proxy(storage, {
      get(object, key) {
        const value: unknown = Reflect.get(object, key, object);
        if (key !== "update" || typeof value !== "function") return typeof value === "function" ? value.bind(object) : value;
        return (...args: Parameters<typeof storage.update>) => {
          running.push(getNames(args[0].hooks));
          return Reflect.apply(value, object, args);
        };
      },
    });
    const { release, output } = await runReleaseTests({ ...options, excludeHookNames: ["b"], includeHookNames: ["a", "c"] }, observed);
    assert.equal(getNames(release.hooks), "bdac");
    assert.deepEqual([...output.matchAll(/TEST SUITE: +(\w)/gu)].map(([, name]) => name).join(""), "ac");
    assert.ok(running.length > 1 && running.every((names) => names.length === 4), running.join());
    assert.equal(cluster.requests.filter(({ method, path: url }) => method === "PATCH" && /\/jobs\/[bd]$/u.test(url)).length, 0);
  }, { getStatus: getJobStatus });
});

test("hook logs and messages go to the caller", async () => {
  await withCluster(async ({ kubeConfig, storage }) => {
    const pod = "apiVersion: v1\nkind: Pod\nmetadata: {name: check, annotations: {helm.sh/hook: pre-install, helm.sh/hook-output-log-policy: hook-succeeded}}\nspec: {containers: [{name: main}]}\n";
    const logs: string[] = [], warnings: string[] = [], debug: string[] = [];
    await installChart(createTestChart({ "check.yaml": pod }, { deprecated: true }), {
      ...target, kubeConfig, onHookLog: (text) => logs.push(text), onWarning: (line) => warnings.push(line), onDebug: (line) => debug.push(line),
    }, storage);
    assert.deepEqual(logs, ["log of check/main\n"]);
    assert.deepEqual(warnings, ['level=WARN msg="this chart is deprecated"\n']);
    assert.ok(debug.length > 3 && debug.every((line) => /^level=DEBUG msg=.*\n$/u.test(line)));
  });
});

test("a cancelled action ends with the reason of the caller", async () => {
  const reason = new Error("enough"), signal = AbortSignal.abort(reason);
  for (const action of [installChart(simple, { ...target, signal }), upgradeRelease(simple, { ...target, signal }), rollbackRelease({ ...target, signal }), uninstallRelease({ ...target, signal }), runReleaseTests({ ...target, signal })]) {
    await assert.rejects(action, (error) => error === reason);
  }

  const controller = new AbortController();
  const chart = createTestChart({ "one.yaml": configMap("one"), "hook.yaml": hook("stuck", "post-install,post-upgrade,post-rollback") });
  await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
    const options = { ...target, kubeConfig, signal: controller.signal };
    await assert.rejects(installChart(chart, options, storage), (error) => error === reason);
    assert.deepEqual(await listRevisions(), ['1 failed: Release "rel" failed: enough']);
    assert.notEqual(cluster.getObject("ConfigMap", "default", "one"), undefined);
  }, { getStatus: getJobStatus, onRequest: ({ method, path: url }) => { if (method === "PATCH" && url.includes("/jobs/")) setTimeout(() => controller.abort(reason), 50); } });
});

test("a cancelled installation is undone if wanted", async () => {
  const controller = new AbortController();
  const chart = createTestChart({ "one.yaml": configMap("one"), "hook.yaml": hook("stuck", "post-install") });
  await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
    await assert.rejects(installChart(chart, { ...target, kubeConfig, signal: controller.signal, rollbackOnFailure: true }, storage), ({ cause }: HelmOperationError) =>
      cause instanceof ReleaseCleanupError && /has been uninstalled due to rollback-on-failure being set: .*enough/u.test(cause.message));
    assert.deepEqual(await listRevisions(), []);
    assert.equal(cluster.getObject("ConfigMap", "default", "one"), undefined);
  }, { getStatus: getJobStatus, onRequest: ({ method, path: url }) => { if (method === "PATCH" && url.includes("/jobs/")) setTimeout(() => controller.abort(new Error("enough")), 50); } });
});

const refuseBlocked: NonNullable<FakeClusterOptions["refuse"]> = ({ method, path, body }) => {
  if ((method === "PATCH" && path.endsWith("/blocked")) || (method === "POST" && (body as FakeObject).metadata.name === "blocked")) {
    return { code: 403, reason: "Forbidden", message: "blocked by policy" };
  }
  return undefined;
};

test("a failed install keeps adopted objects and removes only confirmed creations", async () => {
  const chart = createTestChart({ "a.yaml": configMap("one"), "b.yaml": configMap("added"), "c.yaml": configMap("blocked") });
  for (const serverSideApply of [false, true]) {
    await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
      const uid = cluster.getObject("ConfigMap", "default", "one")?.metadata.uid;
      const options = { ...target, kubeConfig, serverSideApply, takeOwnership: true, rollbackOnFailure: true };
      await assert.rejects(installChart(chart, options, storage), /blocked by policy/u);
      assert.equal(cluster.getObject("ConfigMap", "default", "one")?.metadata.uid, uid);
      assert.equal(cluster.getObject("ConfigMap", "default", "added"), undefined);
      assert.deepEqual(await listRevisions(), []);
      const deletes = cluster.requests.filter(({ method }) => method === "DELETE");
      assert.deepEqual(deletes.map(({ path }) => path), ["/api/v1/namespaces/default/configmaps/added"]);
      assert.ok((deletes[0]?.body as { preconditions?: { uid?: string } }).preconditions?.uid);
    }, {
      objects: [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "one", namespace: "default" } }],
      refuse: refuseBlocked,
    });
  }
});

test("partial install batches preserve another writer's object and the keep policy", async () => {
  const chart = createTestChart({
    "a.yaml": configMap("added"), "b.yaml": configMap("race"), "c.yaml": configMap("blocked"),
    "d.yaml": configMap("kept", "  annotations: {helm.sh/resource-policy: keep}\n"),
  });
  for (const serverSideApply of [false, true]) {
    let reads = 0;
    await withCluster(async ({ cluster, kubeConfig, storage }) => {
      const uid = cluster.getObject("ConfigMap", "default", "race")?.metadata.uid;
      const options = { ...target, kubeConfig, serverSideApply, rollbackOnFailure: true, onWarning: () => {} };
      await assert.rejects(installChart(chart, options, storage), serverSideApply ? /blocked by policy/u : /already exists/u);
      assert.equal(cluster.getObject("ConfigMap", "default", "race")?.metadata.uid, uid);
      assert.ok(cluster.getObject("ConfigMap", "default", "kept"));
      assert.equal(cluster.getObject("ConfigMap", "default", "added"), undefined);
      assert.deepEqual(cluster.requests.filter(({ method }) => method === "DELETE").map(({ path }) => path), ["/api/v1/namespaces/default/configmaps/added"]);
    }, {
      objects: [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "race", namespace: "default" } }],
      refuse: (request) => {
        if (request.method === "GET" && request.path.endsWith("/race") && ++reads === 1) return { code: 404, reason: "NotFound", message: "not found" };
        return refuseBlocked(request);
      },
    });
  }
});

test("install cleanup uses the creation UID even when a replacement has the same owner", async () => {
  const chart = createTestChart({ "a.yaml": configMap("one"), "b.yaml": configMap("blocked") });
  let reads = 0;
  let replace = (): void => {};
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    replace = () => cluster.changeObject("ConfigMap", "default", "one", (object) => { object.metadata.uid = "replacement"; });
    await assert.rejects(installChart(chart, { ...target, kubeConfig, rollbackOnFailure: true }, storage), ({ cause }: HelmOperationError) =>
      cause instanceof ReleaseCleanupError && /blocked by policy.*UID precondition failed/u.test(cause.message));
    assert.equal(cluster.getObject("ConfigMap", "default", "one")?.metadata.uid, "replacement");
  }, {
    refuse: refuseBlocked,
    onRequest: ({ method, path }) => { if (method === "GET" && path.endsWith("/one") && ++reads === 2) replace(); },
  });
});

test("install cleanup cannot uninstall a newer release revision", async () => {
  await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
    const concurrent: WritableReleaseStorage = {
      list: (options) => storage.list(options),
      async create(release, options) {
        await storage.create(release, options);
        await storage.create({ ...release, revision: release.revision + 1, status: "deployed" }, options);
      },
      update: (release, options) => storage.update(release, options),
      delete: (name, revision, options) => storage.delete(name, revision, options),
    };
    const chart = createTestChart({ "a.yaml": configMap("one"), "b.yaml": configMap("blocked") });
    await assert.rejects(installChart(chart, { ...target, kubeConfig, rollbackOnFailure: true }, concurrent), /blocked by policy.*release has changed/u);
    assert.match((await listRevisions()).at(-1) ?? "", /^2 deployed:/u);
    assert.ok(cluster.getObject("ConfigMap", "default", "one"));
    assert.ok(!cluster.requests.some(({ method }) => method === "DELETE"));
  }, { refuse: refuseBlocked });
});

test("install cleanup refuses a creation response without a UID", async () => {
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const chart = createTestChart({ "a.yaml": configMap("one"), "b.yaml": configMap("blocked") });
    await assert.rejects(installChart(chart, { ...target, kubeConfig, rollbackOnFailure: true }, storage), /blocked by policy.*without a UID/u);
    assert.ok(cluster.getObject("ConfigMap", "default", "one"));
    assert.ok(!cluster.requests.some(({ method }) => method === "DELETE"));
  }, {
    refuse: refuseBlocked,
    getStatus: ({ metadata }) => {
      if (metadata.name === "one") delete metadata.uid;
      return undefined;
    },
  });
});

test("upgrade cleanup and automatic rollback skip rejected creates and other writers' objects", async () => {
  const chart = createTestChart({ "a.yaml": configMap("added"), "b.yaml": configMap("race"), "c.yaml": configMap("blocked") });
  for (const serverSideApply of [false, true]) for (const [cleanupOnFail, rollbackOnFailure] of [[true, false], [false, true], [true, true]] as const) {
    let reads = 0;
    await withCluster(async ({ cluster, kubeConfig, storage }) => {
      const options = { ...target, kubeConfig, serverSideApply, onWarning: () => {} };
      await installChart(simple, options, storage);
      const uid = cluster.getObject("ConfigMap", "default", "race")?.metadata.uid;
      await assert.rejects(upgradeRelease(chart, { ...options, cleanupOnFail, rollbackOnFailure, timeoutMs: 5000 }, storage),
        serverSideApply ? /blocked by policy/u : /"race" already exists/u);
      assert.equal(cluster.getObject("ConfigMap", "default", "race")?.metadata.uid, uid);
      assert.equal(cluster.getObject("ConfigMap", "default", "added"), undefined);
      if (rollbackOnFailure) assert.equal((await storage.list({ namespace: "default" })).at(-1)?.status, "deployed");
      const deletes = cluster.requests.filter(({ method }) => method === "DELETE");
      assert.deepEqual(deletes.map(({ path }) => path), ["/api/v1/namespaces/default/configmaps/added"]);
      assert.ok((deletes[0]?.body as { preconditions?: { uid?: string } }).preconditions?.uid);
    }, {
      objects: [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "race", namespace: "default" } }],
      refuse: ({ method, path }) => {
        // The other writer's object only becomes visible when we try to create it.
        if (method === "GET" && path.endsWith("/race") && ++reads <= 2) return { code: 404, reason: "NotFound", message: "not found" };
        if (method === "PATCH" && path.endsWith("/blocked")) return { code: 403, reason: "Forbidden", message: "blocked by policy" };
        return undefined;
      },
    });
  }
});

test("rollback cleanup cannot delete a replacement with the same name", async () => {
  const chart = createTestChart({ "a.yaml": configMap("added"), "b.yaml": configMap("one") });
  let rollingBack = false;
  let replace = (): void => {};
  await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
    const options = { ...target, kubeConfig, onWarning: () => {} };
    await installChart(chart, options, storage);
    await upgradeRelease(simple, options, storage);
    rollingBack = true;
    replace = () => cluster.changeObject("ConfigMap", "default", "added", (object) => { object.metadata.uid = "replacement"; });
    await assert.rejects(rollbackRelease({ ...options, cleanupOnFail: true }, storage), ({ cause }: HelmOperationError) =>
      cause instanceof ReleaseCleanupError && /blocked by policy.*UID precondition failed/u.test(cause.message));
    assert.equal(cluster.getObject("ConfigMap", "default", "added")?.metadata.uid, "replacement");
    assert.match((await listRevisions()).at(-1) ?? "", /^3 failed: .*blocked by policy/u);
  }, {
    refuse: ({ method, path }) => {
      if (!rollingBack || method !== "PATCH" || !path.endsWith("/one")) return undefined;
      replace();
      return { code: 403, reason: "Forbidden", message: "blocked by policy" };
    },
  });
});

test("automatic rollback uses the original UID even after reading a replacement", async () => {
  const chart = createTestChart({ "a.yaml": configMap("added"), "b.yaml": configMap("one") });
  let cluster: FakeCluster | undefined;
  await withCluster(async (context) => {
    const { kubeConfig, storage } = context;
    const options = { ...target, kubeConfig, onWarning: () => {} };
    await installChart(simple, options, storage);
    cluster = context.cluster;
    await assert.rejects(upgradeRelease(chart, { ...options, rollbackOnFailure: true }, storage), /UID precondition failed/u);
    assert.equal(cluster.getObject("ConfigMap", "default", "added")?.metadata.uid, "replacement");
  }, {
    refuse: ({ method, path }) => {
      if (!cluster || method !== "PATCH" || !path.endsWith("/one")) return undefined;
      const added = cluster.getObject("ConfigMap", "default", "added");
      if (!added || added.metadata.uid === "replacement") return undefined;
      cluster.changeObject("ConfigMap", "default", "added", (object) => { object.metadata.uid = "replacement"; });
      return { code: 403, reason: "Forbidden", message: "blocked by policy" };
    },
  });
});

test("cleanup reports a missing creation UID without issuing a delete by name", async () => {
  const chart = createTestChart({ "a.yaml": configMap("added"), "b.yaml": configMap("blocked") });
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const options = { ...target, kubeConfig, onWarning: () => {} };
    await installChart(simple, options, storage);
    await assert.rejects(upgradeRelease(chart, { ...options, cleanupOnFail: true }, storage), /blocked by policy.*without a UID/u);
    assert.ok(cluster.getObject("ConfigMap", "default", "added"));
    assert.ok(!cluster.requests.some(({ method }) => method === "DELETE"));
  }, {
    getStatus: ({ metadata }) => {
      if (metadata.name === "added") delete metadata.uid;
      return undefined;
    },
    refuse: ({ method, path }) => method === "PATCH" && path.endsWith("/blocked")
      ? { code: 403, reason: "Forbidden", message: "blocked by policy" } : undefined,
  });
});

test("rollback cleanup covers failed hooks, failed readiness and cancellation after creation", async () => {
  for (const failure of ["hook", "readiness", "cancel", "no cleanup"]) {
    const controller = new AbortController();
    const chart = createTestChart({
      "one.yaml": configMap("one"), "added.yaml": configMap("added"),
      "failure.yaml": failure === "readiness" ? "apiVersion: batch/v1\nkind: Job\nmetadata: {name: fail}\nspec: {}\n"
        : hook(failure === "cancel" ? "stuck" : "fail", "post-rollback"),
    });
    await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
      const options = { ...target, kubeConfig };
      await installChart(chart, options, storage);
      await upgradeRelease(simple, options, storage);
      const start = cluster.requests.length;
      const rollback = rollbackRelease({
        ...options, wait: true, waitForJobs: true, timeoutMs: 5000, cleanupOnFail: failure !== "no cleanup", signal: controller.signal,
      }, storage);
      await assert.rejects(rollback, failure === "cancel" ? /cancel rollback/u : /Job\/default\/fail not ready/u);
      assert.match((await listRevisions()).at(-1) ?? "", /^3 failed:/u);
      assert.ok(cluster.getObject("ConfigMap", "default", "one"));
      assert.equal(cluster.getObject("ConfigMap", "default", "added") !== undefined, failure === "no cleanup");
      if (failure === "readiness") assert.equal(cluster.getObject("Job", "default", "fail"), undefined);
      const deletes = cluster.requests.slice(start).filter(({ method, path }) => method === "DELETE" && path.includes("/configmaps/"));
      assert.equal(deletes.length, failure === "no cleanup" ? 0 : 1);
      for (const { body } of deletes) assert.ok((body as { preconditions?: { uid?: string } }).preconditions?.uid);
    }, {
      getStatus: getJobStatus,
      onRequest: ({ path, query }) => {
        if (failure === "cancel" && path.endsWith("/jobs") && query.fieldSelector === "metadata.name=stuck" && query.watch === "true") {
          controller.abort(new Error("cancel rollback"));
        }
      },
    });
  }
});

test("a rollback whose hooks fail is recorded as failed", async () => {
  await withCluster(async ({ kubeConfig, storage, listRevisions }) => {
    const options = { ...target, kubeConfig };
    const chart = createTestChart({ "one.yaml": configMap("one"), "hook.yaml": hook("fail", "pre-rollback") });
    await installChart(chart, options, storage);
    await upgradeRelease(chart, { ...options, values: { a: "2" } }, storage);
    await assert.rejects(rollbackRelease(options, storage), /Job\/default\/fail not ready/u);
    // Helm leaves the last one as "pending-rollback", which blocks the next action.
    assert.deepEqual((await listRevisions()).map((line) => line.split(":")[0]), ["1 superseded", "2 deployed", "3 failed"]);
    assert.equal((await upgradeRelease(chart, options, storage)).release.revision, 4);
  }, { getStatus: getJobStatus });
});

test("uninstall, upgrade and rollback cannot delete a replacement after the final read", async () => {
  for (const action of ["uninstall", "upgrade", "rollback"]) {
    let replace = (): void => {};
    await withCluster(async ({ cluster, kubeConfig, storage, listRevisions }) => {
      const options = { ...target, kubeConfig, onWarning: () => {} };
      const pair = createTestChart({ "one.yaml": configMap("one"), "two.yaml": configMap("two") });
      await installChart(action === "rollback" ? simple : pair, options, storage);
      if (action === "rollback") await upgradeRelease(pair, options, storage);
      const uid = cluster.getObject("ConfigMap", "default", "two")?.metadata.uid;
      replace = () => cluster.changeObject("ConfigMap", "default", "two", (object) => { object.metadata.uid = "replacement"; });
      const result = action === "uninstall" ? uninstallRelease({ ...options, cascade: "orphan" }, storage)
        : action === "upgrade" ? upgradeRelease(simple, options, storage) : rollbackRelease(options, storage);
      await assert.rejects(result, action === "uninstall" ? /failed to delete release/u : /UID precondition failed/u);
      assert.equal(cluster.getObject("ConfigMap", "default", "two")?.metadata.uid, "replacement");
      const deletes = cluster.requests.filter(({ method, path }) => method === "DELETE" && path.endsWith("/two"));
      assert.deepEqual(deletes.map(({ body }) => body), [{ preconditions: { uid }, propagationPolicy: action === "uninstall" ? "Orphan" : "Background" }]);
      assert.match((await listRevisions()).at(-1) ?? "", action === "uninstall" ? /uninstalling/u : /failed/u);
    }, { onRequest: ({ method, path }) => { if (method === "DELETE" && path.endsWith("/two")) replace(); } });
  }
});

test("an upgrade leaves objects that another release now owns", async () => {
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const warnings: string[] = [];
    const options = { ...target, kubeConfig, onWarning: (line: string) => warnings.push(line) };
    await installChart(createTestChart({ "one.yaml": configMap("one"), "two.yaml": configMap("two") }), options, storage);
    cluster.changeObject("ConfigMap", "default", "two", ({ metadata }) => {
      metadata.annotations = { ...metadata.annotations, "meta.helm.sh/release-name": "other" };
    });
    await upgradeRelease(simple, options, storage);
    assert.ok(cluster.getObject("ConfigMap", "default", "two"));
    assert.ok(!cluster.requests.some(({ method }) => method === "DELETE"));
    assert.match(warnings.join(""), /not owned by this release.*name=two/u);
  });
});

test("uninstall refuses to delete an owned object with no live UID", async () => {
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    const options = { ...target, kubeConfig };
    await installChart(simple, options, storage);
    cluster.changeObject("ConfigMap", "default", "one", ({ metadata }) => { delete metadata.uid; });
    await assert.rejects(uninstallRelease(options, storage), /failed to delete release/u);
    assert.ok(cluster.getObject("ConfigMap", "default", "one"));
    assert.ok(!cluster.requests.some(({ method }) => method === "DELETE"));
  });
});

test("the record of a release stays until its objects are gone", async () => {
  await withCluster(async ({ kubeConfig, storage, listRevisions }) => {
    const options = { ...target, kubeConfig };
    await installChart(simple, options, storage);
    await assert.rejects(uninstallRelease(options, storage), /failed to delete release: rel/u);
    assert.deepEqual((await listRevisions()).map((line) => line.split(":")[0]), ["1 uninstalling"]);
  }, { refuse: ({ method }) => method === "DELETE" ? { code: 500, reason: "InternalError", message: "no" } : undefined });
});

test("hidden Secrets are hidden among the hooks as well", async () => {
  const secret = (name: string, metadata = ""): string => `apiVersion: v1\nkind: Secret\nmetadata:\n  name: ${name}\n${metadata}stringData: {password: hunter2}\n`;
  const chart = createTestChart({ "secret.yaml": secret("s"), "hook.yaml": secret("h", "  annotations: {helm.sh/hook: pre-install}\n") });
  const { output } = await installChart(chart, { ...target, dryRun: "client", hideSecret: true, showDetails: true }, new KubernetesReleaseStorage("memory"));
  assert.equal(output.match(/# HIDDEN: The Secret output has been suppressed/gu)?.length, 2);
  assert.doesNotMatch(output, /hunter2/u);
});

test("waiting ends early when the pods of a StatefulSet crash", async () => {
  const selector = { matchLabels: { app: "db" }, matchExpressions: [{ key: "tier", operator: "In", values: ["b", "a"] }] };
  const chart = createTestChart({ "db.yaml": `apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\nspec: {replicas: 1, selector: ${JSON.stringify(selector)}}\n` });
  const pod = (name: string): FakeObject => ({ apiVersion: "v1", kind: "Pod", metadata: { name, namespace: "default", labels: { app: "db", tier: "a" } } });
  const crashing = { phase: "Running", containerStatuses: [{ name: "main", state: { waiting: { reason: "CrashLoopBackOff" } } }] };
  await withCluster(async ({ cluster, kubeConfig, storage }) => {
    await assert.rejects(installChart(chart, { ...target, kubeConfig, wait: true, timeoutMs: 30_000 }, storage), {
      message: "resource StatefulSet/default/db not ready. status: Failed, message: 2 pods have failed",
    });
    assert.ok(cluster.requests.some(({ path: url, query }) => url.endsWith("/pods") && query.labelSelector === "app=db,tier in (a,b)"));
  }, { objects: [pod("db-0"), pod("db-1")], getStatus: ({ kind }) => kind === "StatefulSet" ? { observedGeneration: 1, replicas: 1, readyReplicas: 0 } : crashing });
});

test("the way of waiting depends on the options", () => {
  assert.deepEqual([undefined, false, true, "legacy", "watcher"].map((wait) => resolveHelmWaitStrategy(wait as HelmWaitSetting | undefined)), ["hookOnly", "hookOnly", "watcher", "legacy", "watcher"]);
  assert.deepEqual([undefined, "legacy", "hookOnly"].map((wait) => resolveHelmWaitStrategy(wait as HelmWaitSetting | undefined, true)), ["watcher", "legacy", "watcher"]);
});

test("values of the last revision can be kept, reset or both", async () => {
  await withCluster(async ({ kubeConfig, storage }) => {
    const options = { ...target, kubeConfig };
    const chart = (added: string): HelmChart => ({ ...createTestChart({ "one.yaml": configMap("one", `  labels: {added: "{{ .Values.added }}"}\n`) }), values: { a: "default", added } });
    await installChart(chart("old"), { ...options, values: { a: "mine" } }, storage);
    const preview = async (settings: Partial<Parameters<typeof upgradeRelease>[1]>): Promise<readonly unknown[]> => {
      const { release } = await upgradeRelease(chart("new"), { ...options, dryRun: "client", ...settings }, storage);
      return [release.config, ...(release.manifest ?? "").match(/added: "\w+"|a: '\w+'/gu) ?? []];
    };
    assert.deepEqual(await preview({}), [{ a: "mine" }, 'added: "new"', "a: 'mine'"]);
    assert.deepEqual(await preview({ values: { b: 1 } }), [{ b: 1 }, 'added: "new"', "a: 'default'"]);
    assert.deepEqual(await preview({ reuseValues: true, values: { b: 1 } }), [{ a: "mine", b: 1 }, 'added: "old"', "a: 'mine'"]);
    assert.deepEqual(await preview({ resetThenReuseValues: true, values: { b: 1 } }), [{ a: "mine", b: 1 }, 'added: "new"', "a: 'mine'"]);
    assert.deepEqual(await preview({ resetValues: true }), [{}, 'added: "new"', "a: 'default'"]);
  });
});
