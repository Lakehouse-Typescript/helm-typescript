import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { KubeConfig } from "@kubernetes/client-node";
import { loadChart } from "../src/chart.js";
import { packageChart } from "../src/package.js";
import { applyResource, createKubernetesLookup, formatLocalTimestamp, installChart, resolveHelmWaitStrategy, waitForResources } from "../src/release-install.js";
import { upgradeRelease } from "../src/release-upgrade.js";
import { createHelmKubeConfig, KubernetesReleaseStorage } from "../src/release-storage.js";
import { uninstallRelease } from "../src/release-uninstall.js";
import { runReleaseTests } from "../src/release-testing.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function createReadinessKubeConfig(): KubeConfig {
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: "http://127.0.0.1:1" }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test", namespace: "demo" }],
    currentContext: "test",
  });
  return kubeConfig;
}

async function waitForReadinessSnapshot(
  kind: string,
  fields: Record<string, unknown>,
  strategy: "legacy" | "watcher",
  waitForJobs = false,
  listedResources: readonly Record<string, unknown>[] = [],
): Promise<void> {
  const snapshotMetadata = typeof fields.metadata === "object" && fields.metadata !== null && !Array.isArray(fields.metadata)
    ? fields.metadata as Record<string, unknown>
    : {};
  const current = {
    apiVersion: "v1",
    kind,
    ...fields,
    metadata: { name: "sample", namespace: "demo", ...snapshotMetadata },
  };
  const resource = { apiVersion: "v1", kind, metadata: { name: "sample", namespace: "demo" } };
  const api = {
    async read() { return current; },
    async list() { return { items: listedResources }; },
  } as unknown as Parameters<typeof waitForResources>[0];
  await waitForResources(api, [resource], 0, waitForJobs, strategy, strategy === "watcher" ? createReadinessKubeConfig() : undefined);
}

test("applies post-renderer output to the install release manifest", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-postrenderer-"));
  const chartPath = path.join(directory, "sample");
  try {
    await createChartFixture(chartPath);
    const result = await installChart(await loadChart(chartPath), {
      releaseName: "sample",
      namespace: "demo",
      dryRun: "client",
      postRenderer: {
        async run(manifests) {
          return Buffer.from(manifests.toString("utf8").replace('message: "default"', 'message: "rendered"'));
        },
      },
    });
    assert.match(result.release.manifest ?? "", /message: "rendered"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("force-replace replaces existing resources and preserves their resource version", async () => {
  let replacement: Record<string, unknown> | undefined;
  const api = {
    async replace(resource: Record<string, unknown>) {
      replacement = resource;
      return {};
    },
  } as unknown as Parameters<typeof applyResource>[0];
  const resource = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample", namespace: "demo" } };
  const existing = { metadata: { resourceVersion: "23" } };

  await applyResource(api, resource, { forceReplace: true, serverSideApply: false }, false, existing);
  assert.equal((replacement?.metadata as Record<string, unknown>).resourceVersion, "23");
  assert.equal(replacement?.kind, "ConfigMap");

  await assert.rejects(
    applyResource(api, resource, { forceReplace: true }, false, existing),
    /forceReplace cannot be used with serverSideApply/u,
  );
  await assert.rejects(
    applyResource(api, resource, { forceReplace: true, serverSideApply: false, forceConflicts: true }, false, existing),
    /forceReplace cannot be used with forceConflicts/u,
  );
});

test("wait strategies preserve booleans and apply rollback defaults", () => {
  assert.equal(resolveHelmWaitStrategy(undefined), "hookOnly");
  assert.equal(resolveHelmWaitStrategy(false), "hookOnly");
  assert.equal(resolveHelmWaitStrategy(true), "watcher");
  assert.equal(resolveHelmWaitStrategy(undefined, true), "watcher");
  assert.equal(resolveHelmWaitStrategy(false, true), "watcher");
  assert.equal(resolveHelmWaitStrategy("legacy", true), "legacy");
  assert.equal(resolveHelmWaitStrategy("hookOnly"), "hookOnly");
});

test("Kubernetes lookup follows discovered resource scope and returns empty maps for missing kinds", async () => {
  const reads: Record<string, unknown>[] = [];
  const lists: Array<{ apiVersion: string; kind: string; namespace?: string }> = [];
  const api = {
    async resource(_apiVersion: string, kind: string) {
      if (kind === "MissingKind") return undefined;
      return { namespaced: kind === "ConfigMap" };
    },
    async read(spec: Record<string, unknown>) {
      reads.push(spec);
      return { ...spec, found: true };
    },
    async list(apiVersion: string, kind: string, namespace?: string) {
      lists.push({ apiVersion, kind, ...(namespace === undefined ? {} : { namespace }) });
      return { apiVersion: `${apiVersion}/List`, kind: `${kind}List`, items: [] };
    },
  } as unknown as Parameters<typeof createKubernetesLookup>[0];
  const lookup = createKubernetesLookup(api);

  assert.deepEqual(await lookup("v1", "MissingKind", "demo", "sample"), {});
  assert.deepEqual(await lookup("v1", "ConfigMap", "demo", "sample"), {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "sample", namespace: "demo" },
    found: true,
  });
  assert.deepEqual(await lookup("v1", "Namespace", "", "demo"), {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: "demo" },
    found: true,
  });
  assert.deepEqual(await lookup("v1", "ConfigMap", "", "sample"), {});
  assert.deepEqual(await lookup("v1", "ConfigMap", "demo", ""), {
    apiVersion: "v1/List",
    kind: "ConfigMapList",
    items: [],
  });
  assert.deepEqual(reads, [
    { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample", namespace: "demo" } },
    { apiVersion: "v1", kind: "Namespace", metadata: { name: "demo" } },
  ]);
  assert.deepEqual(lists, [{ apiVersion: "v1", kind: "ConfigMap", namespace: "demo" }]);
});

test("legacy waits apply Helm rollout availability thresholds", async () => {
  const podTemplate = { metadata: { labels: { app: "sample" } }, spec: { containers: [{ name: "main", image: "sample:1" }] } };
  const readyReplicaSet = {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    metadata: {
      name: "sample-new",
      uid: "replica-set-uid",
      generation: 1,
      creationTimestamp: "2026-12-20T10:00:00Z",
      ownerReferences: [{ kind: "Deployment", uid: "deployment-uid", controller: true }],
    },
    spec: { template: { metadata: { labels: { app: "sample", "pod-template-hash": "abc123" } }, spec: { containers: [{ name: "main", image: "sample:1" }] } } },
    status: { observedGeneration: 1, readyReplicas: 3 },
  };
  await waitForReadinessSnapshot("Deployment", {
    metadata: { generation: 3, uid: "deployment-uid" },
    spec: { replicas: 4, selector: { matchLabels: { app: "sample" } }, template: podTemplate, strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: "25%", maxSurge: "25%" } } },
    status: { observedGeneration: 3, updatedReplicas: 0, readyReplicas: 0 },
  }, "legacy", false, [readyReplicaSet]);
  await assert.rejects(waitForReadinessSnapshot("Deployment", {
    metadata: { generation: 3 },
    spec: { replicas: 4, strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: "25%", maxSurge: "25%" } } },
    status: { observedGeneration: 2, updatedReplicas: 4, readyReplicas: 4 },
  }, "legacy"), /timed out/u);

  await waitForReadinessSnapshot("DaemonSet", {
    metadata: { generation: 5 },
    spec: { updateStrategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: "25%" } } },
    status: { observedGeneration: 5, desiredNumberScheduled: 4, updatedNumberScheduled: 4, numberReady: 3 },
  }, "legacy");
});

test("legacy StatefulSet waits honor partitioned rollouts and revisions", async () => {
  await waitForReadinessSnapshot("StatefulSet", {
    metadata: { generation: 7 },
    spec: { replicas: 3, updateStrategy: { type: "RollingUpdate", rollingUpdate: { partition: 2 } } },
    status: { observedGeneration: 7, replicas: 3, updatedReplicas: 1, readyReplicas: 3, currentRevision: "old", updateRevision: "new" },
  }, "legacy");
  await assert.rejects(waitForReadinessSnapshot("StatefulSet", {
    metadata: { generation: 7 },
    spec: { replicas: 3, updateStrategy: { type: "RollingUpdate" } },
    status: { observedGeneration: 7, replicas: 3, updatedReplicas: 3, readyReplicas: 3, currentRevision: "old", updateRevision: "new" },
  }, "legacy"), /timed out/u);
});

test("legacy ReplicaSet and ReplicationController waits inspect selected Pods", async () => {
  const readyPod = { apiVersion: "v1", kind: "Pod", metadata: { name: "sample-pod" }, status: { conditions: [{ type: "Ready", status: "True" }] } };
  const notReadyPod = { apiVersion: "v1", kind: "Pod", metadata: { name: "sample-pod" }, status: { conditions: [{ type: "Ready", status: "False" }] } };
  for (const kind of ["ReplicaSet", "ReplicationController"]) {
    const fields = {
      metadata: { generation: 2 },
      spec: { replicas: 2, selector: { matchLabels: { app: "sample" } } },
      status: { observedGeneration: 2, readyReplicas: 0 },
    };
    await waitForReadinessSnapshot(kind, fields, "legacy", false, [readyPod]);
    await assert.rejects(waitForReadinessSnapshot(kind, fields, "legacy", false, [notReadyPod]), /timed out/u);
  }
});

test("legacy controller Pod queries paginate and preserve label selector requirements", async () => {
  const current = {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    metadata: { name: "sample", namespace: "demo", generation: 2 },
    spec: { selector: { matchLabels: { app: "sample" }, matchExpressions: [{ key: "track", operator: "In", values: ["stable", "canary"] }] } },
    status: { observedGeneration: 2, readyReplicas: 0 },
  };
  const readyPod = { apiVersion: "v1", kind: "Pod", status: { conditions: [{ type: "Ready", status: "True" }] } };
  const selectors: (string | undefined)[] = [];
  const continueTokens: (string | undefined)[] = [];
  let listCalls = 0;
  const api = {
    async read() { return current; },
    async list(
      _apiVersion: string,
      _kind: string,
      _namespace: string | undefined,
      _pretty: string | undefined,
      _exact: boolean | undefined,
      _exportt: boolean | undefined,
      _fieldSelector: string | undefined,
      labelSelector: string | undefined,
      limit: number | undefined,
      continueToken: string | undefined,
    ) {
      listCalls += 1;
      selectors.push(labelSelector);
      continueTokens.push(continueToken);
      assert.equal(limit, 500);
      return continueToken === undefined ? { metadata: { continue: "page-2" }, items: [readyPod] } : { items: [readyPod] };
    },
  } as unknown as Parameters<typeof waitForResources>[0];
  await waitForResources(api, [{ apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: "sample", namespace: "demo" } }], 0, false, "legacy");
  assert.equal(listCalls, 2);
  assert.deepEqual(selectors, ["app=sample,track in (stable,canary)", "app=sample,track in (stable,canary)"]);
  assert.deepEqual(continueTokens, [undefined, "page-2"]);
});

test("watcher waits use kstatus Deployment and StatefulSet rollout conditions", async () => {
  await waitForReadinessSnapshot("Deployment", {
    metadata: { generation: 4 },
    spec: { replicas: 2, progressDeadlineSeconds: 600, selector: { matchLabels: { app: "sample" } } },
    status: {
      observedGeneration: 4,
      replicas: 2,
      updatedReplicas: 2,
      readyReplicas: 2,
      availableReplicas: 2,
      conditions: [
        { type: "Progressing", status: "True", reason: "NewReplicaSetAvailable" },
        { type: "Available", status: "True" },
      ],
    },
  }, "watcher");
  await assert.rejects(waitForReadinessSnapshot("Deployment", {
    metadata: { generation: 4 },
    spec: { replicas: 2, progressDeadlineSeconds: 600, selector: { matchLabels: { app: "sample" } } },
    status: { observedGeneration: 4, replicas: 2, updatedReplicas: 2, readyReplicas: 2, availableReplicas: 2 },
  }, "watcher"), /timed out/u);
  await waitForReadinessSnapshot("StatefulSet", {
    metadata: { generation: 2 },
    spec: { replicas: 3, selector: { matchLabels: { app: "sample" } }, updateStrategy: { type: "RollingUpdate", rollingUpdate: { partition: 1 } } },
    status: { observedGeneration: 2, replicas: 3, updatedReplicas: 2, readyReplicas: 3 },
  }, "watcher");
});

test("watcher controllers report failed generated Pods", async () => {
  const crashLoopingPod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "sample-pod" },
    status: { phase: "Running", containerStatuses: [{ name: "main", state: { waiting: { reason: "CrashLoopBackOff" } } }] },
  };
  for (const kind of ["StatefulSet", "ReplicaSet"]) {
    const spec = { replicas: 2, selector: { matchLabels: { app: "sample" } } };
    const status = kind === "ReplicaSet"
      ? { observedGeneration: 2, replicas: 1, fullyLabeledReplicas: 1, availableReplicas: 1, readyReplicas: 1 }
      : { observedGeneration: 2, replicas: 1, readyReplicas: 1, updatedReplicas: 1 };
    await assert.rejects(waitForReadinessSnapshot(kind, {
      metadata: { generation: 2 },
      spec,
      status,
    }, "watcher", false, [crashLoopingPod]), new RegExp(`${kind} .* failed: 1 pods have failed`, "u"));
  }
});

test("watcher Pod failures follow phase and generation precedence", async () => {
  const crashLoopingContainer = [{ name: "main", state: { waiting: { reason: "CrashLoopBackOff" } } }];
  await waitForReadinessSnapshot("Pod", {
    status: { phase: "Succeeded", containerStatuses: crashLoopingContainer },
  }, "watcher");
  await waitForReadinessSnapshot("Pod", {
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }], containerStatuses: crashLoopingContainer },
  }, "watcher");
  await assert.rejects(waitForReadinessSnapshot("Pod", {
    status: { phase: "Running", conditions: [{ type: "Ready", status: "False" }], containerStatuses: crashLoopingContainer },
  }, "watcher"), /Pod .* failed: ContainerCrashLooping/u);

  const oldTimestamp = new Date(Date.now() - 20_000).toISOString();
  await assert.rejects(waitForReadinessSnapshot("Pod", {
    metadata: { creationTimestamp: oldTimestamp },
    status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] },
  }, "watcher"), /Pod .* failed: PodUnschedulable/u);
  await assert.rejects(waitForReadinessSnapshot("Pod", {
    metadata: { generation: 2, creationTimestamp: oldTimestamp },
    status: {
      observedGeneration: 1,
      phase: "Pending",
      conditions: [
        { type: "Stalled", status: "True", reason: "Invalid" },
        { type: "PodScheduled", status: "False", reason: "Unschedulable" },
      ],
    },
  }, "watcher"), /timed out/u);
  await assert.rejects(waitForReadinessSnapshot("Pod", {
    metadata: { deletionTimestamp: "2026-12-20T10:00:00Z", creationTimestamp: oldTimestamp },
    status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] },
  }, "watcher"), /timed out/u);
});

test("watcher controller readers fetch generated children on ready snapshots", async () => {
  const deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "sample", namespace: "demo", generation: 4 },
    spec: { replicas: 2, selector: { matchLabels: { app: "sample" } } },
    status: {
      observedGeneration: 4,
      replicas: 2,
      updatedReplicas: 2,
      readyReplicas: 2,
      availableReplicas: 2,
      conditions: [
        { type: "Progressing", status: "True", reason: "NewReplicaSetAvailable" },
        { type: "Available", status: "True" },
      ],
    },
  };
  const replicaSet = {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    metadata: { name: "sample-abc", namespace: "demo", generation: 1 },
    spec: { selector: { matchLabels: { app: "sample", "pod-template-hash": "abc" } } },
  };
  const calls: Array<[string, string, string | undefined, string | undefined]> = [];
  const api = {
    async read() { return deployment; },
    async list(
      apiVersion: string,
      kind: string,
      namespace: string | undefined,
      _pretty: string | undefined,
      _exact: boolean | undefined,
      _exportt: boolean | undefined,
      _fieldSelector: string | undefined,
      labelSelector: string | undefined,
    ) {
      calls.push([apiVersion, kind, namespace, labelSelector]);
      return kind === "ReplicaSet" ? { items: [replicaSet] } : { items: [] };
    },
  } as unknown as Parameters<typeof waitForResources>[0];
  const resource = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "sample", namespace: "demo" } };
  await waitForResources(api, [resource], 0, false, "watcher", createReadinessKubeConfig());
  assert.deepEqual(calls, [
    ["apps/v1", "ReplicaSet", "demo", "app=sample"],
    ["v1", "Pod", "demo", "app=sample,pod-template-hash=abc"],
  ]);

  let podListCalls = 0;
  const statefulSet = {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: { name: "sample", namespace: "demo", generation: 2 },
    spec: { replicas: 1, selector: { matchLabels: { app: "sample" } } },
    status: { observedGeneration: 2, replicas: 1, readyReplicas: 1, currentReplicas: 1, currentRevision: "rev1", updateRevision: "rev1" },
  };
  const podApi = {
    async read() { return statefulSet; },
    async list() {
      podListCalls += 1;
      return { items: [{ metadata: { name: "sample-0" }, status: { phase: "Running", containerStatuses: [{ state: { waiting: { reason: "CrashLoopBackOff" } } }] } }] };
    },
  } as unknown as Parameters<typeof waitForResources>[0];
  await waitForResources(podApi, [{ apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name: "sample", namespace: "demo" } }], 0, false, "watcher", createReadinessKubeConfig());
  assert.equal(podListCalls, 1);
});

test("watcher and legacy Job waits follow their respective completion rules", async () => {
  await waitForReadinessSnapshot("Job", {
    spec: {},
    status: { startTime: "2026-12-20T10:00:00Z" },
  }, "watcher");
  await assert.rejects(waitForReadinessSnapshot("Job", {
    spec: { completions: 1 },
    status: { startTime: "2026-12-20T10:00:00Z", succeeded: 1 },
  }, "watcher", true), /timed out/u);
  await waitForReadinessSnapshot("Job", {
    spec: { completions: 1 },
    status: { conditions: [{ type: "Complete", status: "True" }] },
  }, "watcher", true);
  await waitForReadinessSnapshot("Job", {
    spec: {},
    status: { succeeded: 0 },
  }, "legacy", true);
});

test("legacy and watcher CRD checks preserve their different conflict behavior", async () => {
  const rejectedName = { status: { conditions: [{ type: "NamesAccepted", status: "False", reason: "Conflict" }] } };
  await waitForReadinessSnapshot("CustomResourceDefinition", rejectedName, "legacy");
  await assert.rejects(waitForReadinessSnapshot("CustomResourceDefinition", rejectedName, "watcher"), /failed: Conflict/u);
});

test("legacy wait strategy polls supported resources until they are ready", async () => {
  let reads = 0;
  const template = { metadata: { labels: { app: "sample" } }, spec: { containers: [{ name: "main", image: "sample:1" }] } };
  const api = {
    async read() {
      reads += 1;
      return {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: "sample", namespace: "demo", generation: 1, uid: "deployment-uid" },
        spec: { replicas: 1, selector: { matchLabels: { app: "sample" } }, template },
        status: reads < 2 ? {} : { observedGeneration: 1 },
      };
    },
    async list() {
      return {
        items: [{
          apiVersion: "apps/v1",
          kind: "ReplicaSet",
          metadata: {
            name: "sample-new",
            generation: 1,
            ownerReferences: [{ kind: "Deployment", uid: "deployment-uid", controller: true }],
          },
          spec: { template: { ...template, metadata: { labels: { app: "sample", "pod-template-hash": "abc123" } } } },
          status: { observedGeneration: 1, readyReplicas: 1 },
        }],
      };
    },
  } as unknown as Parameters<typeof waitForResources>[0];
  await waitForResources(api, [{ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "sample", namespace: "demo" } }], 5_000, false, "legacy");
  assert.equal(reads, 2);
});

test("watcher wait strategy follows Ready conditions on custom resources", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-watcher-custom-resource-"));
  const resource = { apiVersion: "example.io/v1", kind: "Widget", metadata: { name: "sample", namespace: "demo" } };
  const current = {
    ...resource,
    metadata: { ...resource.metadata, generation: 2, resourceVersion: "1" },
    status: { observedGeneration: 2, conditions: [{ type: "Ready", status: "False" }] },
  };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
    response.write(`${JSON.stringify({ type: "MODIFIED", object: { ...current, metadata: { ...current.metadata, resourceVersion: "2" }, status: { observedGeneration: 2, conditions: [{ type: "Ready", status: "True" }] } } })}\n`);
    response.end();
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const kubeConfigPath = path.join(directory, "config");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: demo\ncurrent-context: test\n`);
    const api = {
      async read() {
        return current;
      },
      async specUriPath() {
        return "/apis/example.io/v1/namespaces/demo/widgets/sample";
      },
    } as unknown as Parameters<typeof waitForResources>[0];
    await waitForResources(api, [resource], 2_000, false, "watcher", createHelmKubeConfig({ kubeConfig: kubeConfigPath, namespace: "demo" }));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("install includes enabled subchart notes when requested", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-subchart-notes-"));
  const chartPath = path.join(directory, "sample");
  const childPath = path.join(chartPath, "charts", "child");
  try {
    await createChartFixture(chartPath);
    await mkdir(path.join(childPath, "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndependencies:\n  - name: child\n    version: 1.0.0\n");
    await writeFile(path.join(childPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childPath, "templates", "NOTES.txt"), "child chart: {{ .Chart.Name }} release: {{ .Release.Name }}\n");
    await writeFile(path.join(chartPath, "templates", "dns.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: dns-result\ndata:\n  address: {{ getHostByName \"localhost\" | quote }}\n");
    const chart = await loadChart(chartPath);
    const storage = new KubernetesReleaseStorage("memory");

    const defaultNotes = await installChart(chart, {
      releaseName: "sample",
      namespace: "demo",
      dryRun: "client",
      colorMode: "never",
    }, storage);
    assert.equal(defaultNotes.release.notes, "installed sample\n");

    const renderedSubchartNotes = await installChart(chart, {
      releaseName: "sample",
      namespace: "demo",
      dryRun: "client",
      renderSubchartNotes: true,
      enableDNS: true,
      colorMode: "never",
    }, storage);
    assert.equal(renderedSubchartNotes.release.notes, "installed sample\n\nchild chart: child release: sample\n");
    assert.match(renderedSubchartNotes.release.manifest ?? "", /(?:127\.0\.0\.1|::1)/u);

    const dnsNameTemplate = await installChart(chart, {
      nameTemplate: 'sample-{{ getHostByName "localhost" }}',
      namespace: "demo",
      dryRun: "client",
      colorMode: "never",
    }, storage);
    assert.match(dnsNameTemplate.release.name, /^sample-(?:127\.0\.0\.1|::1)$/u);

    const environment = { ...process.env, HELM_DRIVER: "memory" };
    const cliInstall = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--render-subchart-notes", "--enable-dns", "--color", "never",
    ], environment);
    assert.equal(cliInstall.status, 0, cliInstall.stderr);
    assert.match(cliInstall.stdout, /child chart: child release: sample/u);
    assert.match(cliInstall.stdout, /(?:127\.0\.0\.1|::1)/u);

    const cliNameTemplate = await runCli([
      "install", chartPath, "--name-template", 'sample-{{ getHostByName "localhost" }}', "--dry-run=client", "--color", "never",
    ], environment);
    assert.equal(cliNameTemplate.status, 0, cliNameTemplate.stderr);
    assert.match(cliNameTemplate.stdout, /^NAME: sample-(?:127\.0\.0\.1|::1)$/mu);

    const cliTemplate = await runCli(["template", chartPath, "--render-subchart-notes", "--enable-dns"], environment);
    assert.equal(cliTemplate.status, 0, cliTemplate.stderr);
    assert.match(cliTemplate.stdout, /(?:127\.0\.0\.1|::1)/u);

    const cliUpgrade = await runCli([
      "upgrade", "--install", "sample", chartPath, "--dry-run=client", "--render-subchart-notes", "--enable-dns", "--color", "never",
    ], environment);
    assert.equal(cliUpgrade.status, 0, cliUpgrade.stderr);
    assert.match(cliUpgrade.stdout, /child chart: child release: sample/u);
    assert.match(cliUpgrade.stdout, /(?:127\.0\.0\.1|::1)/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install, upgrade, and template CLI run postrenderer plugins with Helm v4 flags", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-postrenderer-cli-"));
  const chartPath = path.join(directory, "sample");
  const pluginsPath = path.join(directory, "plugins");
  const pluginPath = path.join(pluginsPath, "marker");
  const kubeRequests: string[] = [];
  const kubeServer = createServer((request, response) => {
    const requestPath = new URL(request.url ?? "/", "http://localhost").pathname;
    kubeRequests.push(`${request.method ?? ""} ${requestPath}`);
    const json = (status: number, value: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (requestPath === "/version") json(200, { major: "1", minor: "37", gitVersion: "v1.37.0" });
    else if (requestPath === "/api") json(200, { versions: ["v1"] });
    else if (requestPath === "/apis") json(200, { groups: [] });
    else if (requestPath === "/openapi/v2") json(200, {
      swagger: "2.0",
      definitions: {
        "io.k8s.api.core.v1.ConfigMap": {
          type: "object",
          "x-kubernetes-group-version-kind": [{ group: "", version: "v1", kind: "ConfigMap" }],
          properties: {
            apiVersion: { type: "string" },
            kind: { type: "string" },
            metadata: { type: "object", properties: { name: { type: "string" } } },
            data: { type: "object", additionalProperties: { type: "string" } },
          },
        },
      },
    });
    else if (requestPath === "/api/v1") json(200, {
      apiVersion: "v1",
      kind: "APIResourceList",
      groupVersion: "v1",
      resources: [{ name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", verbs: ["get"] }],
    });
    else json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
  });
  try {
    await createChartFixture(chartPath);
    await mkdir(pluginPath, { recursive: true });
    await writeFile(path.join(pluginPath, "plugin.yaml"), [
      "apiVersion: v1",
      "name: marker",
      "version: 1.0.0",
      "type: postrenderer/v1",
      "runtime: subprocess",
      "config: {}",
      "runtimeConfig:",
      "  platformCommand:",
      "  - command: node",
      "    args: [\"$HELM_PLUGIN_DIR/renderer.mjs\"]",
      "",
    ].join("\n"));
    await writeFile(path.join(pluginPath, "renderer.mjs"), [
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => {",
      "  if (process.argv.slice(2).includes('invalid')) input = input.replace('message: \"default\"', 'message: 3');",
      "  process.stdout.write(input + '# marker ' + process.argv.slice(2).join(' '));",
      "});",
      "",
    ].join("\n"));
    const env = { ...process.env, HELM_PLUGINS: pluginsPath, HELM_DRIVER: "memory" };

    const installed = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--post-renderer-plugin", "marker",
      "--post-renderer-args", "from-install", "--color", "never",
    ], env);
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /# marker from-install/u);

    const upgraded = await runCli([
      "upgrade", "--install", "sample", chartPath, "--dry-run=client", "--post-renderer", "marker",
      "--post-renderer-args", "from-upgrade", "--color", "never",
    ], env);
    assert.equal(upgraded.status, 0, upgraded.stderr);
    assert.match(upgraded.stdout, /# marker from-upgrade/u);

    const templated = await runCli([
      "template", chartPath, "--post-renderer-args", "from-template-before", "--post-renderer", "marker",
      "--post-renderer-args", "from-template-after",
    ], env);
    assert.equal(templated.status, 0, templated.stderr);
    assert.match(templated.stdout, /# marker from-template-before from-template-after/u);
    const templatedOnly = await runCli([
      "template", chartPath, "--post-renderer-plugin", "marker", "--show-only", "templates/configmap.yaml",
    ], env);
    assert.equal(templatedOnly.status, 0, templatedOnly.stderr);
    assert.match(templatedOnly.stdout, /name: release-name/u);
    assert.match(templatedOnly.stdout, /# marker/u);
    assert.doesNotMatch(templatedOnly.stdout, /sample-hook/u);

    await new Promise<void>((resolve) => kubeServer.listen(0, "127.0.0.1", resolve));
    const kubeAddress = kubeServer.address();
    assert.ok(kubeAddress && typeof kubeAddress === "object");
    const kubeConfigPath = path.join(directory, "kubeconfig");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${kubeAddress.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);
    const invalidServerTemplate = await runCli([
      "template", chartPath, "--dry-run=server", "--post-renderer-plugin", "marker", "--post-renderer-args", "invalid",
      "--kubeconfig", kubeConfigPath, "--namespace", "demo",
    ], env);
    assert.equal(invalidServerTemplate.status, 1);
    assert.match(invalidServerTemplate.stderr, /Kubernetes OpenAPI validation failed for v1 ConfigMap/u);
    const validServerTemplate = await runCli([
      "template", chartPath, "--dry-run=server", "--post-renderer-plugin", "marker", "--post-renderer-args", "from-server",
      "--kubeconfig", kubeConfigPath, "--namespace", "demo",
    ], env);
    assert.equal(validServerTemplate.status, 0, validServerTemplate.stderr);
    assert.match(validServerTemplate.stdout, /# marker from-server/u);
    assert.ok(kubeRequests.every((request) => !request.startsWith("PATCH ") && !request.startsWith("POST ")));

    const outputDirectory = path.join(directory, "rendered");
    const templatedToDirectory = await runCli([
      "template", chartPath, "--post-renderer-plugin", "marker",
      "--post-renderer-args", "from-directory", "--output-dir", outputDirectory,
    ], env);
    assert.equal(templatedToDirectory.status, 0, templatedToDirectory.stderr);
    assert.match(await readFile(path.join(outputDirectory, "post-rendered.yaml"), "utf8"), /# marker from-directory/u);

    const argsWithoutRenderer = await runCli(["template", chartPath, "--post-renderer-args", "unused"], env);
    assert.equal(argsWithoutRenderer.status, 0, argsWithoutRenderer.stderr);
    assert.match(argsWithoutRenderer.stdout, /kind: ConfigMap/u);

    const duplicateRenderer = await runCli([
      "template", chartPath, "--post-renderer", "marker", "--post-renderer-plugin", "marker",
    ], env);
    assert.notEqual(duplicateRenderer.status, 0);
    assert.match(duplicateRenderer.stderr, /cannot specify --post-renderer flag more than once/u);
  } finally {
    if (kubeServer.listening) await new Promise<void>((resolve, reject) => kubeServer.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("installs a local chart through Kubernetes server-side apply and records its release", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-"));
  const chartPath = path.join(directory, "sample");
  await createChartFixture(chartPath);
  const requests: Array<{ method: string; path: string; contentType: string; body: Record<string, unknown> }> = [];
  const resources = new Map<string, Record<string, unknown>>();
  resources.set("lookup-seed", {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "lookup-seed", namespace: "demo" },
    data: { message: "from-cluster" },
  });
  const jobs = new Map<string, Record<string, unknown>>();
  const pods = new Map<string, Record<string, unknown>>();
  const crds = new Map<string, Record<string, unknown>>();
  const releases = new Map<string, Record<string, unknown>>();
  let jobReadCount = 0;
  let jobCompleted = false;
  let crdReadCount = 0;
  let postHookRanAfterJobCompletion = false;
  let customResourceAppliedAfterCrdEstablishment = false;
  const server = createServer(async (request, response) => {
    let bodyText = "";
    for await (const chunk of request) bodyText += chunk.toString();
    const body = bodyText === "" ? {} : JSON.parse(bodyText) as Record<string, unknown>;
    const url = new URL(request.url ?? "/", "http://localhost");
    requests.push({ method: request.method ?? "", path: url.pathname, contentType: request.headers["content-type"] ?? "", body });
    const json = (status: number, result: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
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
              metadata: {
                type: "object",
                properties: {
                  annotations: { type: "object", additionalProperties: { type: "string" } },
                  labels: { type: "object", additionalProperties: { type: "string" } },
                  name: { type: "string" },
                  namespace: { type: "string" },
                },
              },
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
      json(200, { groups: [
        { name: "apiextensions.k8s.io", versions: [{ groupVersion: "apiextensions.k8s.io/v1", version: "v1" }] },
        { name: "batch", versions: [{ groupVersion: "batch/v1", version: "v1" }] },
        { name: "example.io", versions: [{ groupVersion: "example.io/v1", version: "v1" }] },
      ] });
      return;
    }
    if (url.pathname === "/api/v1") {
      json(200, {
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: "v1",
        resources: [
          { name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", verbs: ["create", "get", "list", "patch", "update", "delete"] },
          { name: "pods", singularName: "pod", namespaced: true, kind: "Pod", verbs: ["create", "get", "patch", "update", "delete"] },
        ],
      });
      return;
    }
    if (url.pathname === "/apis/batch/v1") {
      json(200, {
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: "batch/v1",
        resources: [{ name: "jobs", singularName: "job", namespaced: true, kind: "Job", verbs: ["create", "get", "patch", "update", "delete"] }],
      });
      return;
    }
    if (url.pathname === "/apis/batch/v1/namespaces/demo/jobs" && url.searchParams.get("watch") === "true") {
      const name = url.searchParams.get("fieldSelector")?.slice("metadata.name=".length) ?? "";
      const existing = jobs.get(name);
      if (!existing) {
        json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
      } else {
        jobCompleted = true;
        const completed = {
          ...existing,
          metadata: { ...(existing.metadata as Record<string, unknown>), resourceVersion: "2" },
          status: { succeeded: 1, conditions: [{ type: "Complete", status: "True" }] },
        };
        response.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
        response.write(`${JSON.stringify({ type: "MODIFIED", object: completed })}\n`);
        response.end();
      }
      return;
    }
    if (url.pathname === "/apis/apiextensions.k8s.io/v1") {
      json(200, {
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: "apiextensions.k8s.io/v1",
        resources: [{ name: "customresourcedefinitions", singularName: "customresourcedefinition", namespaced: false, kind: "CustomResourceDefinition", verbs: ["create", "get", "patch", "update", "delete"] }],
      });
      return;
    }
    if (url.pathname === "/apis/example.io/v1") {
      json(200, {
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: "example.io/v1",
        resources: [{ name: "widgets", singularName: "widget", namespaced: true, kind: "Widget", verbs: ["get"] }],
      });
      return;
    }
    if (url.pathname.startsWith("/apis/apiextensions.k8s.io/v1/customresourcedefinitions/")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      if (request.method === "GET") {
        const existing = crds.get(name);
        if (!existing) json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
        else {
          crdReadCount += 1;
          json(200, crdReadCount < 2 ? existing : { ...existing, status: { conditions: [{ type: "Established", status: "True" }] } });
        }
      } else if (request.method === "PATCH") {
        crds.set(name, body);
        json(200, body);
      } else json(405, { message: "method not allowed" });
      return;
    }
    if (url.pathname.startsWith("/apis/batch/v1/namespaces/demo/jobs/")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      if (request.method === "GET") {
        const existing = jobs.get(name);
        if (!existing) json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
        else {
          jobReadCount += 1;
          json(200, jobReadCount < 2 ? existing : { ...existing, status: { succeeded: 1, conditions: [{ type: "Complete", status: "True" }] } });
        }
      } else if (request.method === "PATCH") {
        jobs.set(name, body);
        json(200, body);
      } else if (request.method === "DELETE") {
        jobs.delete(name);
        json(200, { apiVersion: "v1", kind: "Status", status: "Success", code: 200 });
      } else json(405, { message: "method not allowed" });
      return;
    }
    if (url.pathname.startsWith("/api/v1/namespaces/demo/pods/")) {
      const parts = url.pathname.split("/");
      const name = decodeURIComponent(parts[parts.length - 1] === "log" ? parts.at(-2) ?? "" : parts.at(-1) ?? "");
      if (parts.at(-1) === "log" && request.method === "GET") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("test pod completed\n");
      } else if (request.method === "GET") {
        const existing = pods.get(name);
        if (!existing) json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
        else json(200, { ...existing, status: { phase: "Succeeded" } });
      } else if (request.method === "PATCH") {
        pods.set(name, body);
        json(200, body);
      } else if (request.method === "DELETE") {
        pods.delete(name);
        json(200, { apiVersion: "v1", kind: "Status", status: "Success", code: 200 });
      } else json(405, { message: "method not allowed" });
      return;
    }
    if (url.pathname === "/api/v1/namespaces/demo/secrets") {
      if (request.method === "GET") {
        json(200, { apiVersion: "v1", kind: "SecretList", metadata: { resourceVersion: "1" }, items: [...releases.values()] });
      } else {
        const metadata = body.metadata as { name?: string } | undefined;
        releases.set(metadata?.name ?? "", body);
        json(request.method === "POST" ? 201 : 200, body);
      }
      return;
    }
    if (url.pathname.startsWith("/api/v1/namespaces/demo/secrets/")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      if (request.method === "DELETE") {
        releases.delete(name);
        json(200, { apiVersion: "v1", kind: "Status", status: "Success", code: 200 });
      } else {
        releases.set(name, body);
        json(200, body);
      }
      return;
    }
    if (url.pathname.startsWith("/api/v1/namespaces/demo/configmaps/")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      if (request.method === "GET") {
        const existing = resources.get(name);
        if (existing) json(200, existing);
        else json(404, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 });
      } else if (request.method === "PATCH") {
        if (name === "fail-install") {
          json(500, { apiVersion: "v1", kind: "Status", status: "Failure", reason: "InternalError", code: 500, message: "fixture install failure" });
          return;
        }
        if (name === "after-job") postHookRanAfterJobCompletion = jobCompleted;
        if (name === "crd-resource") customResourceAppliedAfterCrdEstablishment = crdReadCount >= 2;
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
    await writeFile(path.join(chartPath, "templates", "lookup.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: lookup-result
data:
  source: {{ (lookup "v1" "ConfigMap" .Release.Namespace "lookup-seed").data.message | quote }}
  missing: {{ if lookup "v1" "ConfigMap" .Release.Namespace "missing" }}{{ "found" | quote }}{{ else }}{{ "empty" | quote }}{{ end }}
`);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: other\ncurrent-context: test\n`);

    const storage = new KubernetesReleaseStorage("secret");
    const result = await installChart(await loadChart(chartPath), {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      values: { message: "installed" },
      colorMode: "never",
    }, storage);

    assert.equal(result.release.status, "deployed");
    assert.equal(result.release.description, "Install complete");
    assert.equal(result.release.revision, 1);
    assert.equal(result.release.notes, "installed sample\n");
    assert.match(result.release.manifest ?? "", /source: "from-cluster"/u);
    assert.match(result.release.manifest ?? "", /missing: "empty"/u);
    const storedHook = result.release.hooks?.[0];
    assert.ok(storedHook);
    assert.deepEqual(storedHook.events, ["pre-install", "post-install"]);
    assert.deepEqual(storedHook.delete_policies, ["before-hook-creation"]);
    assert.equal((storedHook.last_run as { phase: string }).phase, "Succeeded");
    assert.match(result.output, /^NAME: sample\n/u);
    assert.match(result.output, /STATUS: deployed\n/u);
    assert.match(result.output, /NOTES:\ninstalled sample\n/u);

    const openApiRequestsBeforeTemplate = requests.filter((request) => request.path === "/openapi/v2").length;
    const serverTemplateResourceReadsBefore = requests.filter((request) => request.method === "GET" && request.path === "/api/v1/namespaces/demo/configmaps/sample").length;
    const serverTemplate = await runCli([
      "template", "sample", chartPath, "--dry-run=server", "--kubeconfig", kubeConfig, "--namespace", "demo", "--show-only", "templates/lookup.yaml",
    ]);
    assert.equal(serverTemplate.status, 0, serverTemplate.stderr);
    assert.match(serverTemplate.stdout, /source: "from-cluster"/u);
    assert.match(serverTemplate.stdout, /missing: "empty"/u);
    assert.equal(requests.filter((request) => request.path === "/openapi/v2").length, openApiRequestsBeforeTemplate + 1);
    assert.equal(
      requests.filter((request) => request.method === "GET" && request.path === "/api/v1/namespaces/demo/configmaps/sample").length,
      serverTemplateResourceReadsBefore + 1,
      JSON.stringify(requests.filter((request) => request.method === "GET" && request.path.includes("configmaps"))),
    );
    const capabilityChartPath = path.join(directory, "capability-template");
    await mkdir(path.join(capabilityChartPath, "templates"), { recursive: true });
    await writeFile(path.join(capabilityChartPath, "Chart.yaml"), "apiVersion: v2\nname: capabilities\nversion: 1.0.0\n");
    await writeFile(path.join(capabilityChartPath, "templates", "capabilities.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: capabilities
data:
  custom: {{ if .Capabilities.APIVersions.Has "example.io/v1/Widget" }}{{ "present" | quote }}{{ else }}{{ "missing" | quote }}{{ end }}
  missing: {{ if .Capabilities.APIVersions.Has "example.io/v1/Missing" }}{{ "present" | quote }}{{ else }}{{ "missing" | quote }}{{ end }}
`);
    const capabilityTemplate = await runCli([
      "template", "sample", capabilityChartPath, "--dry-run=server", "--kubeconfig", kubeConfig, "--namespace", "demo",
    ]);
    assert.equal(capabilityTemplate.status, 0, capabilityTemplate.stderr);
    assert.match(capabilityTemplate.stdout, /custom: "present"/u);
    assert.match(capabilityTemplate.stdout, /missing: "missing"/u);

    const conflictChartPath = path.join(directory, "templateconflict");
    await mkdir(path.join(conflictChartPath, "templates"), { recursive: true });
    await writeFile(path.join(conflictChartPath, "Chart.yaml"), "apiVersion: v2\nname: templateconflict\nversion: 1.0.0\n");
    await writeFile(path.join(conflictChartPath, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: lookup-seed\ndata:\n  message: conflict\n");
    const conflictTemplate = await runCli([
      "template", conflictChartPath, "--dry-run=server", "--kubeconfig", kubeConfig, "--namespace", "demo",
    ]);
    assert.equal(conflictTemplate.status, 1);
    assert.match(conflictTemplate.stderr, /exists and cannot be imported into the current release/u);
    const upgradeTemplate = await runCli([
      "template", conflictChartPath, "--dry-run=server", "--is-upgrade", "--kubeconfig", kubeConfig, "--namespace", "demo",
    ]);
    assert.equal(upgradeTemplate.status, 0, upgradeTemplate.stderr);
    const takeOwnershipTemplate = await runCli([
      "template", conflictChartPath, "--dry-run=server", "--take-ownership", "--kubeconfig", kubeConfig, "--namespace", "demo",
    ]);
    assert.equal(takeOwnershipTemplate.status, 0, takeOwnershipTemplate.stderr);

    const invalidTemplateChartPath = path.join(directory, "invalidtemplate");
    await mkdir(path.join(invalidTemplateChartPath, "templates"), { recursive: true });
    await writeFile(path.join(invalidTemplateChartPath, "Chart.yaml"), "apiVersion: v2\nname: invalidtemplate\nversion: 1.0.0\n");
    await writeFile(path.join(invalidTemplateChartPath, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: invalid-template\ndata:\n  count: 3\n");
    const invalidServerTemplate = await runCli([
      "template", invalidTemplateChartPath, "--dry-run=server", "--kubeconfig", kubeConfig, "--namespace", "demo",
    ]);
    assert.equal(invalidServerTemplate.status, 1);
    assert.match(invalidServerTemplate.stderr, /Kubernetes OpenAPI validation failed for v1 ConfigMap/u);
    const openApiDisabledTemplate = await runCli([
      "template", invalidTemplateChartPath, "--dry-run=server", "--disable-openapi-validation", "--kubeconfig", kubeConfig, "--namespace", "demo",
    ]);
    assert.equal(openApiDisabledTemplate.status, 0, openApiDisabledTemplate.stderr);

    const applied = resources.get("sample");
    assert.ok(applied);
    assert.equal(applied.apiVersion, "v1");
    assert.equal(applied.kind, "ConfigMap");
    assert.ok(resources.has("sample-hook"));
    assert.deepEqual((applied.metadata as { labels: Record<string, string> }).labels, { "app.kubernetes.io/managed-by": "Helm" });
    assert.deepEqual((applied.metadata as { annotations: Record<string, string> }).annotations, {
      "meta.helm.sh/release-name": "sample",
      "meta.helm.sh/release-namespace": "demo",
    });
    assert.match(requests.find((request) => request.method === "PATCH")?.contentType ?? "", /application\/apply-patch\+yaml/u);

    const patchCount = requests.filter((request) => request.method === "PATCH").length;
    const serverDryRun = await installChart(await loadChart(chartPath), {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      dryRun: "server",
      colorMode: "never",
    }, storage);
    assert.equal(serverDryRun.release.status, "pending-install");
    assert.equal(requests.filter((request) => request.method === "PATCH").length, patchCount);
    assert.ok(requests.some((request) => request.path === "/openapi/v2"));

    const invalidChartPath = path.join(directory, "invalidchart");
    await mkdir(path.join(invalidChartPath, "templates"), { recursive: true });
    await writeFile(path.join(invalidChartPath, "Chart.yaml"), "apiVersion: v2\nname: invalidchart\nversion: 1.0.0\n");
    await writeFile(path.join(invalidChartPath, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: invalid\ndata:\n  count: 3\n");
    await assert.rejects(
      installChart(await loadChart(invalidChartPath), {
        releaseName: "invalid",
        namespace: "demo",
        kubeConfig,
        dryRun: "server",
      }, storage),
      /Kubernetes OpenAPI validation failed for v1 ConfigMap/u,
    );
    const openApiRequestsBeforeSkip = requests.filter((request) => request.path === "/openapi/v2").length;
    const skippedOpenApiValidation = await installChart(await loadChart(invalidChartPath), {
      releaseName: "invalid",
      namespace: "demo",
      kubeConfig,
      dryRun: "server",
      disableOpenApiValidation: true,
    }, storage);
    assert.equal(skippedOpenApiValidation.release.description, "Dry run complete");
    assert.equal(requests.filter((request) => request.path === "/openapi/v2").length, openApiRequestsBeforeSkip);

    const stored = await storage.list({ kubeConfig, namespace: "demo" });
    assert.equal(stored.length, 1);

    const waitChartPath = path.join(directory, "waitsample");
    await mkdir(path.join(waitChartPath, "templates"), { recursive: true });
    await writeFile(path.join(waitChartPath, "Chart.yaml"), "apiVersion: v2\nname: waitsample\nversion: 1.0.0\n");
    await writeFile(path.join(waitChartPath, "templates", "job.yaml"), "apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: wait-job\nspec:\n  template:\n    spec:\n      restartPolicy: Never\n      containers:\n      - name: task\n        image: busybox\n        command: [\"true\"]\n");
    await writeFile(path.join(waitChartPath, "templates", "post-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: after-job\n  annotations:\n    helm.sh/hook: post-install\n");
    await writeFile(path.join(waitChartPath, "templates", "test-hook.yaml"), "apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: test-job\n  annotations:\n    helm.sh/hook: test\n    helm.sh/hook-delete-policy: hook-succeeded\nspec:\n  template:\n    spec:\n      restartPolicy: Never\n      containers:\n      - name: task\n        image: busybox\n        command: [\"true\"]\n");
    await writeFile(path.join(waitChartPath, "templates", "skipped-test-hook.yaml"), "apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: skipped-job\n  annotations:\n    helm.sh/hook: test\nspec:\n  template:\n    spec:\n      restartPolicy: Never\n      containers:\n      - name: task\n        image: busybox\n        command: [\"true\"]\n");
    await writeFile(path.join(waitChartPath, "templates", "test-pod.yaml"), "apiVersion: v1\nkind: Pod\nmetadata:\n  name: test-pod\n  annotations:\n    helm.sh/hook: test\n    helm.sh/hook-delete-policy: hook-succeeded\nspec:\n  restartPolicy: Never\n  containers:\n  - name: main\n    image: busybox\n    command: [\"true\"]\n");
    const waited = await installChart(await loadChart(waitChartPath), {
      releaseName: "waitsample",
      namespace: "demo",
      kubeConfig,
      wait: true,
      waitForJobs: true,
      timeoutMs: 2_000,
    }, storage);
    assert.equal(waited.release.status, "deployed");
    assert.equal(jobCompleted, true);
    assert.equal(postHookRanAfterJobCompletion, true);
    const testResult = await runReleaseTests({ releaseName: "waitsample", namespace: "demo", kubeConfig, includeHookNames: ["test-job"], timeoutMs: 2_000 }, storage);
    assert.match(testResult.output, /TEST SUITE:/u);
    const executedTestHook = testResult.release.hooks?.find((hook) => hook.path === "waitsample/templates/test-hook.yaml");
    assert.equal((executedTestHook?.last_run as Record<string, unknown> | undefined)?.phase, "Succeeded");
    assert.equal(jobs.has("test-job"), false);
    assert.equal(jobs.has("skipped-job"), false);
    const loggedTest = await runReleaseTests({ releaseName: "waitsample", namespace: "demo", kubeConfig, includeHookNames: ["test-pod"], logs: true, timeoutMs: 2_000 }, storage);
    assert.match(loggedTest.output, /POD LOGS: test-pod \(main\)\ntest pod completed/u);
    assert.equal(pods.has("test-pod"), false);

    const crdChartPath = path.join(directory, "crdsample");
    await mkdir(path.join(crdChartPath, "crds"), { recursive: true });
    await mkdir(path.join(crdChartPath, "templates"), { recursive: true });
    await writeFile(path.join(crdChartPath, "Chart.yaml"), "apiVersion: v2\nname: crdsample\nversion: 1.0.0\n");
    await writeFile(path.join(crdChartPath, "crds", "sample.yaml"), "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: samples.example.io\nspec:\n  group: example.io\n  scope: Namespaced\n  names:\n    plural: samples\n    singular: sample\n    kind: Sample\n  versions:\n  - name: v1\n    served: true\n    storage: true\n    schema:\n      openAPIV3Schema:\n        type: object\n");
    await writeFile(path.join(crdChartPath, "templates", "resource.yaml"), 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: crd-resource\ndata:\n  ready: "yes"\n');
    const crdResult = await installChart(await loadChart(crdChartPath), {
      releaseName: "crdsample",
      namespace: "demo",
      kubeConfig,
    }, storage);
    assert.equal(crdResult.release.status, "deployed");
    assert.ok(crdReadCount >= 2);
    assert.equal(customResourceAppliedAfterCrdEstablishment, true);

    const removed = await uninstallRelease({ releaseName: "waitsample", namespace: "demo", kubeConfig }, storage);
    assert.equal(removed.release?.status, "uninstalled");
    assert.equal(removed.output, 'release "waitsample" uninstalled\n');
    assert.equal(jobs.has("wait-job"), false);
    const retained = await uninstallRelease({ releaseName: "crdsample", namespace: "demo", kubeConfig, keepHistory: true, wait: true }, storage);
    assert.equal(retained.release?.status, "uninstalled");
    assert.equal(resources.has("crd-resource"), false);
    const retainedHistory = await storage.list({ kubeConfig, namespace: "demo" });
    const retainedRelease = retainedHistory.find((release) => release.name === "crdsample");
    assert.equal(retainedRelease?.status, "uninstalled");
    assert.ok(Array.isArray(retainedRelease?.chart?.templates));
    assert.equal(stored[0]?.status, "deployed");
    assert.equal(stored[0]?.manifest?.includes("installed"), true);
    const storageObject = releases.get("sh.helm.release.v1.sample.v1");
    assert.ok(storageObject);
    const storageData = storageObject.data as { release: string };
    const helmEncoded = Buffer.from(storageData.release, "base64").toString("utf8");
    const storedRelease = JSON.parse(gunzipSync(Buffer.from(helmEncoded, "base64")).toString("utf8")) as {
      chart: { templates: Array<{ name: string; data: string }> };
    };
    const configTemplate = storedRelease.chart.templates.find((template) => template.name === "templates/configmap.yaml");
    assert.ok(configTemplate);
    assert.equal(configTemplate.data, Buffer.from("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n  message: {{ .Values.message | quote }}\n").toString("base64"));
    const postCountBeforeConflict = requests.filter((request) => request.method === "POST" && request.path.endsWith("/secrets")).length;
    releases.clear();
    resources.set("sample", { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample", namespace: "demo" } });
    await assert.rejects(
      installChart(await loadChart(chartPath), { releaseName: "sample", namespace: "demo", kubeConfig }, new KubernetesReleaseStorage("secret")),
      /exists and cannot be imported into the current release/u,
    );
    assert.equal(requests.filter((request) => request.method === "POST" && request.path.endsWith("/secrets")).length, postCountBeforeConflict);
    const releaseWrites = requests.filter((request) => request.path.includes("/secrets"));
    assert.deepEqual(releaseWrites.map((request) => request.method), [
      "GET", "POST", "PUT", "PUT", "PUT", "PUT", "PUT", "GET", "GET",
      "POST", "PUT", "PUT", "PUT", "GET", "PUT", "PUT", "PUT",
      "GET", "PUT", "PUT", "PUT", "GET", "POST", "PUT",
      "GET", "PUT", "DELETE", "GET", "PUT", "PUT", "GET", "GET",
    ]);

    const lookupUpgradeStorage = new KubernetesReleaseStorage("memory");
    await lookupUpgradeStorage.create(result.release, { namespace: "demo" });
    const upgraded = await upgradeRelease(await loadChart(chartPath), {
      releaseName: "sample",
      namespace: "demo",
      kubeConfig,
      dryRun: "server",
      values: { message: "upgraded" },
      colorMode: "never",
    }, lookupUpgradeStorage);
    assert.match(upgraded.release.manifest ?? "", /source: "from-cluster"/u);
    assert.match(upgraded.release.manifest ?? "", /missing: "empty"/u);

    const failedInstallChartPath = path.join(directory, "failed-install");
    await createChartFixture(failedInstallChartPath);
    await writeFile(path.join(failedInstallChartPath, "templates", "failed-hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: fail-install\n  annotations:\n    helm.sh/hook: pre-install\n");
    await assert.rejects(installChart(await loadChart(failedInstallChartPath), {
      releaseName: "failed-install",
      namespace: "demo",
      kubeConfig,
      rollbackOnFailure: true,
    }, storage), /uninstalled due to rollback-on-failure being set: failed pre-install:/u);
    assert.equal((await storage.list({ kubeConfig, namespace: "demo" })).some((release) => release.name === "failed-install"), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("client dry-run renders values and notes without contacting Kubernetes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-dry-run-"));
  const chartPath = path.join(directory, "sample");
  await createChartFixture(chartPath);
  try {
    const result = await installChart(await loadChart(chartPath), {
      releaseName: "sample",
      namespace: "demo",
      dryRun: "client",
      values: { message: "preview" },
      colorMode: "never",
    }, new KubernetesReleaseStorage("memory"));
    assert.equal(result.release.status, "pending-install");
    assert.equal(result.release.description, "Dry run complete");
    assert.match(result.release.manifest ?? "", /message: "preview"/u);
    assert.match(result.output, /NOTES:\ninstalled sample\n/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses the selected kubeconfig context namespace when no namespace is supplied", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-context-"));
  const chartPath = path.join(directory, "sample");
  await createChartFixture(chartPath);
  try {
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, "apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:1\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\n    namespace: preview\ncurrent-context: test\n");
    const result = await installChart(await loadChart(chartPath), {
      releaseName: "sample",
      kubeConfig,
      dryRun: "client",
      colorMode: "never",
    }, new KubernetesReleaseStorage("memory"));
    assert.equal(result.release.namespace, "preview");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install CLI help and client dry-run accept Helm values flags", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-cli-"));
  const chartPath = path.join(directory, "sample");
  await createChartFixture(chartPath);
  try {
    const help = await runCli(["install", "--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:\n  helm install \[NAME\] \[CHART\] \[flags\]/u);
    assert.match(help.stdout, /--dry-run string/u);
    assert.match(help.stdout, /--repo string/u);
    assert.match(help.stdout, /--verify/u);
    assert.match(help.stdout, /--wait-for-jobs/u);
    assert.match(help.stdout, /--hide-secret/u);
    assert.match(help.stdout, /--hide-notes/u);
    assert.match(help.stdout, /--skip-schema-validation/u);
    assert.match(help.stdout, /--force-replace\s+force resource updates by replacement/u);
    assert.match(help.stdout, /--pass-credentials-all\s+pass --username\/--password credentials across all registries\/repositories/u);
    assert.match(help.stdout, /--disable-openapi-validation\s+if set, the installation process will not validate rendered templates against the Kubernetes OpenAPI Schema/u);
    assert.match(help.stdout, /--output format\s+prints the output in the specified format/u);
    assert.match(help.stdout, /--ca-file string/u);
    assert.match(help.stdout, /--cert-file string/u);
    assert.match(help.stdout, /--insecure-skip-tls-verify/u);
    assert.match(help.stdout, /--key-file string/u);
    assert.match(help.stdout, /--plain-http/u);

    const invalidName = await runCli(["install", "UPPER", chartPath, "--dry-run=client"]);
    const invalidNameDetail = 'release name "UPPER": invalid release name, must match regex ^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$ and the length must not be longer than 53';
    assert.equal(invalidName.status, 1);
    assert.equal(invalidName.stderr, `level=ERROR msg="release name check failed" error=${JSON.stringify(invalidNameDetail)}\nError: INSTALLATION FAILED: release name check failed: ${invalidNameDetail}\n`);

    const invalidTemplateName = await runCli(["install", chartPath, "--name-template", '{{ "UPPER" }}', "--dry-run=client"]);
    assert.equal(invalidTemplateName.status, 1);
    assert.equal(invalidTemplateName.stderr, `level=ERROR msg="release name check failed" error=${JSON.stringify(invalidNameDetail)}\nError: INSTALLATION FAILED: release name check failed: ${invalidNameDetail}\n`);

    const result = await runCli(["install", "sample", chartPath, "--dry-run=client", "--namespace", "demo", "--set", "message=preview", "--color", "never"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.replace(/^LAST DEPLOYED: .*$/mu, "LAST DEPLOYED: <time>"), [
      "NAME: sample",
      "LAST DEPLOYED: <time>",
      "NAMESPACE: demo",
      "STATUS: pending-install",
      "REVISION: 1",
      "DESCRIPTION: Dry run complete",
      "TEST SUITE: None",
      "HOOKS:",
      "---",
      "# Source: sample/templates/hook.yaml",
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: sample-hook",
      "  annotations:",
      "    helm.sh/hook: pre-install,post-install",
      "data:",
      "  result: complete",
      "",
      "MANIFEST:",
      "---",
      "# Source: sample/templates/configmap.yaml",
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: sample",
      "data:",
      '  message: "preview"',
      "",
      "",
      "NOTES:",
      "installed sample",
      "",
    ].join("\n"));
    const forceReplace = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--force-replace", "--server-side=false", "--color", "never",
    ]);
    assert.equal(forceReplace.status, 0, forceReplace.stderr);
    const forceAlias = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--force", "--server-side=false", "--color", "never",
    ]);
    assert.equal(forceAlias.status, 0, forceAlias.stderr);
    const credentialFlag = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--pass-credentials-all", "--username", "user", "--password", "pass",
    ]);
    assert.equal(credentialFlag.status, 0, credentialFlag.stderr);
    const credentialAlias = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--pass-credentials", "--username", "user", "--password", "pass",
    ]);
    assert.equal(credentialAlias.status, 0, credentialAlias.stderr);
    const disabledOpenApiValidation = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--disable-openapi-validation",
    ]);
    assert.equal(disabledOpenApiValidation.status, 0, disabledOpenApiValidation.stderr);
    const jsonOutput = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--output=json", "--hide-notes",
    ]);
    assert.equal(jsonOutput.status, 0, jsonOutput.stderr);
    const jsonRelease = JSON.parse(jsonOutput.stdout) as Record<string, unknown>;
    const chartYamlStat = await stat(path.join(chartPath, "Chart.yaml"), { bigint: true });
    assert.equal(jsonRelease.name, "sample");
    assert.equal(jsonRelease.version, 1);
    assert.equal(jsonRelease.apply_method, "ssa");
    assert.equal((jsonRelease.info as Record<string, unknown>).status, "pending-install");
    assert.equal((jsonRelease.info as Record<string, unknown>).notes, "installed sample\n");
    const jsonChart = jsonRelease.chart as Record<string, unknown>;
    assert.equal((jsonChart.metadata as Record<string, unknown>).name, "sample");
    assert.equal(jsonChart.schema, null);
    assert.equal(jsonChart.files, null);
    assert.equal(jsonChart.modtime, formatLocalTimestamp(
      new Date(Number(chartYamlStat.mtimeNs / 1_000_000n)),
      Number(chartYamlStat.mtimeNs % 1_000_000n),
      true,
    ));
    assert.ok(Array.isArray(jsonChart.templates));
    const configMapTemplate = (jsonChart.templates as Array<Record<string, unknown>>)
      .find((template) => template.name === "templates/configmap.yaml");
    assert.ok(configMapTemplate);
    assert.equal(configMapTemplate.data, Buffer.from("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n  message: {{ .Values.message | quote }}\n").toString("base64"));
    assert.equal((jsonRelease.manifest as string).endsWith("\n\n"), true);
    const yamlOutput = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "-o", "yaml",
    ]);
    assert.equal(yamlOutput.status, 0, yamlOutput.stderr);
    assert.match(yamlOutput.stdout, /^apply_method: ssa\n/u);
    assert.match(yamlOutput.stdout, /name: sample/u);
    const conflictingForceFlags = await runCli([
      "install", "sample", chartPath, "--dry-run=client", "--force-replace", "--force-conflicts",
    ]);
    assert.notEqual(conflictingForceFlags.status, 0);
    assert.match(conflictingForceFlags.stderr, /cannot use --force-replace and --force-conflicts together/u);
    const hiddenNotes = await runCli(["install", "sample", chartPath, "--dry-run=client", "--hide-notes", "--color", "never"]);
    assert.equal(hiddenNotes.status, 0);
    assert.doesNotMatch(hiddenNotes.stdout, /NOTES:|installed sample/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uninstall CLI exposes lifecycle controls and validates cascade policy", async () => {
  const help = await runCli(["uninstall", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:\n  helm uninstall RELEASE_NAME/u);
  assert.match(help.stdout, /--keep-history/u);
  assert.match(help.stdout, /--cascade string/u);
  const invalidCascade = await runCli(["uninstall", "sample", "--cascade=invalid"]);
  assert.equal(invalidCascade.status, 1);
  assert.match(invalidCascade.stderr, /invalid cascade value \(invalid\)/u);
});

test("test CLI help and argument validation expose hook filters", async () => {
  const help = await runCli(["test", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:\n  helm test \[RELEASE\] \[flags\]/u);
  assert.match(help.stdout, /--filter strings/u);
  assert.match(help.stdout, /--logs/u);
  const missingRelease = await runCli(["test", "--filter=name=smoke"]);
  assert.equal(missingRelease.status, 1);
  assert.equal(missingRelease.stderr, 'Error: "helm test" requires 1 argument\n\nUsage:  helm test [RELEASE] [flags]\n');
});

test("install dry-run hides Secret manifests and supports schema validation control", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-validation-"));
  const secretChartPath = path.join(directory, "secret-chart");
  await createChartFixture(secretChartPath);
  await writeFile(path.join(secretChartPath, "templates", "secret.yaml"), "apiVersion: v1\nkind: Secret\nmetadata:\n  name: private\ntype: Opaque\ndata:\n  password: c2VjcmV0\n");
  const schemaChartPath = path.join(directory, "schema-chart");
  await createChartFixture(schemaChartPath);
  await writeFile(path.join(schemaChartPath, "values.schema.json"), JSON.stringify({ type: "object", properties: { message: { type: "integer" } } }));
  try {
    const hidden = await runCli(["install", "secret-release", secretChartPath, "--dry-run=client", "--hide-secret", "--color", "never"]);
    assert.equal(hidden.status, 0);
    assert.match(hidden.stdout, /# HIDDEN: The Secret output has been suppressed/u);
    assert.doesNotMatch(hidden.stdout, /kind: Secret|c2VjcmV0/u);

    const realInstall = await runCli(["install", "secret-release", secretChartPath, "--hide-secret"]);
    assert.equal(realInstall.status, 1);
    assert.match(realInstall.stderr, /hiding Kubernetes secrets requires a dry-run mode/u);

    const schemaRejected = await runCli(["install", "schema-release", schemaChartPath, "--dry-run=client", "--color", "never"]);
    assert.equal(schemaRejected.status, 1);
    assert.match(schemaRejected.stderr, /got string, want integer/u);
    const schemaSkipped = await runCli(["install", "schema-release", schemaChartPath, "--dry-run=client", "--skip-schema-validation", "--color", "never"]);
    assert.equal(schemaSkipped.status, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install updates missing local chart dependencies when requested", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-dependencies-"));
  const chartPath = path.join(directory, "parent");
  const dependencyPath = path.join(directory, "dependency");
  await createChartFixture(chartPath);
  await mkdir(path.join(dependencyPath, "templates"), { recursive: true });
  await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: ^1.0.0\n    repository: file://../dependency\n");
  await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.2.3\n");
  await writeFile(path.join(dependencyPath, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: dependency-chart\ndata:\n  value: available\n");
  try {
    const withoutUpdate = await runCli(["install", "parent-release", chartPath, "--dry-run=client", "--color", "never"]);
    assert.equal(withoutUpdate.status, 1);
    assert.match(withoutUpdate.stderr, /missing in charts\/ directory: child/u);

    const withUpdate = await runCli(["install", "parent-release", chartPath, "--dry-run=client", "--dependency-update", "--color", "never"]);
    assert.equal(withUpdate.status, 0);
    assert.match(withUpdate.stdout, /name: dependency-chart/u);
    assert.equal((await readFile(path.join(chartPath, "Chart.lock"), "utf8")).includes("child"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install CLI loads a chart archive from a direct HTTP URL", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-remote-"));
  const chartPath = path.join(directory, "sample");
  await createChartFixture(chartPath);
  const archivePath = await packageChart(chartPath, { destination: directory });
  const archive = await readFile(archivePath);
  const digest = createHash("sha256").update(archive).digest("hex");
  const contentCache = path.join(directory, "content-cache");
  const server = createServer((request, response) => {
    if (request.url !== "/sample-1.2.3.tgz") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/gzip" });
    response.end(archive);
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const result = await runCli([
      "install",
      "sample",
      `http://127.0.0.1:${address.port}/sample-1.2.3.tgz`,
      "--dry-run=client",
      "--namespace",
      "demo",
      "--color",
      "never",
      "--content-cache",
      contentCache,
    ]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /NAME: sample/u);
    assert.match(result.stdout, /data:\n  message: "default"/u);
    assert.deepEqual(
      await readFile(path.join(contentCache, digest.slice(0, 2), `${digest}.chart`)),
      archive,
    );
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("install CLI help describes rollback-on-failure", async () => {
  const result = await runCli(["install", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--rollback-on-failure\s+if set, Helm will rollback \(uninstall\) the installation upon failure/u);
  assert.match(result.stdout, /--render-subchart-notes\s+if set, render subchart notes along with the parent/u);
  assert.match(result.stdout, /--enable-dns\s+enable DNS lookups when rendering templates/u);
  assert.match(result.stdout, /--force-replace\s+force resource updates by replacement/u);
  assert.match(result.stdout, /--pass-credentials-all\s+pass --username\/--password credentials across all registries\/repositories/u);
  assert.match(result.stdout, /--disable-openapi-validation\s+if set, the installation process will not validate rendered templates against the Kubernetes OpenAPI Schema/u);
  assert.match(result.stdout, /--output format\s+prints the output in the specified format/u);
  assert.match(result.stdout, /--wait WaitStrategy\[=watcher\]\s+wait until resources are ready/u);
  assert.match(result.stdout, /Default when flag is omitted: 'hookOnly'/u);
  assert.match(result.stdout, /--wait-for-jobs\s+if set and --wait enabled/u);
});

test("install CLI accepts Helm wait strategies", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-wait-strategy-"));
  const chartPath = path.join(directory, "sample");
  const kubeConfigPath = path.join(directory, "unreachable-kubeconfig");
  const environment = { ...process.env, HELM_DRIVER: "memory" };
  try {
    await createChartFixture(chartPath);
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: https://127.0.0.1:1\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);
    for (const strategy of ["watcher", "legacy", "hookOnly"]) {
      const result = await runCli(["install", "sample", chartPath, "--dry-run=client", `--wait=${strategy}`], environment);
      assert.equal(result.status, 0, result.stderr);
    }
    const defaultStrategy = await runCli(["install", "sample", chartPath, "--dry-run=client", "--wait"], environment);
    assert.equal(defaultStrategy.status, 0, defaultStrategy.stderr);
    const invalid = await runCli(["install", "sample", chartPath, "--dry-run=client", "--wait=eventually"], environment);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Use watcher, hookOnly, or legacy/u);
    const rollback = await runCli(["rollback", "sample", "--wait=legacy", "--kubeconfig", kubeConfigPath], environment);
    assert.notEqual(rollback.status, 0);
    assert.match(rollback.stderr, /kubernetes cluster unreachable/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install, upgrade, and rollback accept Helm legacy dry-run values", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-dry-run-aliases-"));
  const chartPath = path.join(directory, "sample");
  const kubeConfigPath = path.join(directory, "unreachable-kubeconfig");
  const environment = { ...process.env, HELM_DRIVER: "memory" };
  try {
    await createChartFixture(chartPath);
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: https://127.0.0.1:1\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);

    const install = await runCli(["install", "sample", chartPath, "--dry-run=1"], environment);
    assert.equal(install.status, 0, install.stderr);
    assert.match(install.stderr, /^level=WARN msg="boolean '--dry-run=1' flag is deprecated and must be replaced with '--dry-run=client'"\n$/u);

    const bareInstall = await runCli(["install", "sample", chartPath, "--dry-run"], environment);
    assert.equal(bareInstall.status, 0, bareInstall.stderr);
    assert.match(bareInstall.stderr, /^level=WARN msg="--dry-run is deprecated and should be replaced with '--dry-run=client'"\n$/u);

    const upgrade = await runCli(["upgrade", "--install", "sample", chartPath, "--dry-run=t"], environment);
    assert.equal(upgrade.status, 0, upgrade.stderr);
    assert.match(upgrade.stderr, /^level=WARN msg="boolean '--dry-run=t' flag is deprecated and must be replaced with '--dry-run=client'"\n$/u);

    const rollback = await runCli(["rollback", "sample", "--dry-run=f", "--kubeconfig", kubeConfigPath], environment);
    assert.notEqual(rollback.status, 0);
    assert.match(rollback.stderr, /^level=WARN msg="boolean '--dry-run=f' flag is deprecated and must be replaced with '--dry-run=none'"\n/u);
    assert.match(rollback.stderr, /kubernetes cluster unreachable/u);

    const rollbackClientDryRun = await runCli(["rollback", "sample", "--dry-run=client", "--kubeconfig", kubeConfigPath], environment);
    assert.notEqual(rollbackClientDryRun.status, 0);
    assert.match(rollbackClientDryRun.stderr, /kubernetes cluster unreachable/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install and template report Kubernetes reachability failures with Helm's wrapper", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cluster-reachability-"));
  const chartPath = path.join(directory, "sample");
  const kubeConfigPath = path.join(directory, "kubeconfig");
  const environment = { ...process.env, HELM_DRIVER: "memory" };
  try {
    await createChartFixture(chartPath);
    await writeFile(kubeConfigPath, [
      "apiVersion: v1",
      "kind: Config",
      "clusters:",
      "- name: test",
      "  cluster:",
      "    server: https://127.0.0.1:1",
      "    insecure-skip-tls-verify: true",
      "users:",
      "- name: test",
      "  user: {}",
      "contexts:",
      "- name: test",
      "  context:",
      "    cluster: test",
      "    user: test",
      "current-context: test",
      "",
    ].join("\n"));

    for (const args of [
      ["install", "sample", chartPath],
      ["template", chartPath, "--dry-run=server"],
    ]) {
      const result = await runCli([...args, "--kubeconfig", kubeConfigPath], environment);
      assert.equal(result.status, 1);
      const errorPrefix = args[0] === "install" ? "INSTALLATION FAILED: " : "";
      const detail = "cluster reachability check failed: kubernetes cluster unreachable: Get \"https://127.0.0.1:1/version\": dial tcp 127.0.0.1:1: connect: connection refused";
      assert.equal(result.stderr, `level=ERROR msg=${JSON.stringify(detail)}\nError: ${errorPrefix}${detail}\n`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function createChartFixture(chartPath: string): Promise<void> {
  await mkdir(path.join(chartPath, "templates"), { recursive: true });
  await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\nappVersion: 4.5.6\n");
  await writeFile(path.join(chartPath, "values.yaml"), "message: default\n");
  await writeFile(path.join(chartPath, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n  message: {{ .Values.message | quote }}\n");
  await writeFile(path.join(chartPath, "templates", "hook.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample-hook\n  annotations:\n    helm.sh/hook: pre-install,post-install\ndata:\n  result: complete\n");
  await writeFile(path.join(chartPath, "templates", "NOTES.txt"), "installed {{ .Release.Name }}\n");
}

function runCli(args: readonly string[], environment: NodeJS.ProcessEnv = process.env): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...environment, HELM_COLOR: "never" } });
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
