import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KubeConfig, PatchStrategy } from "@kubernetes/client-node";
import type { HelmChart } from "../src/chart.js";
import { HelmOperationError } from "../src/error-definitions.js";
import { satisfiesHelmVersion, validHelmConstraint } from "../src/helm-constraints.js";
import { parseKubernetesJson, stringifyKubernetesJson } from "../src/kubernetes-json.js";
import { createResourceMergePatch } from "../src/kubernetes-merge.js";
import { HelmKubernetesObjectApi } from "../src/kubernetes-object-api.js";
import { validateKubernetesResources } from "../src/kubernetes-openapi.js";
import { installChart, parseResources, postRenderReleaseChart } from "../src/release-install.js";
import { rollbackRelease } from "../src/release-rollback.js";
import { KubernetesReleaseStorage } from "../src/release-storage.js";
import { runReleaseTests } from "../src/release-testing.js";
import { uninstallRelease } from "../src/release-uninstall.js";
import { releaseResourceKey, upgradeRelease } from "../src/release-upgrade.js";
import { getChartCrds, renderChart } from "../src/render.js";
import { validateChartSchemas, validateSingleSchema } from "../src/schema.js";
import { TemplateEngine } from "../src/template-engine.js";
import { parseYamlValues, stringifyYaml } from "../src/yaml.js";

function chart(name: string, templates: Record<string, string> = {}): HelmChart {
  return {
    path: name,
    metadata: { apiVersion: "v2", name, version: "1.0.0" },
    values: {},
    dependencies: [],
    templates: Object.entries(templates).map(([name, content]) => ({ name, data: Buffer.from(content) })),
    files: [],
    raw: new Map(),
  };
}

test("uses Helm YAML rules for values and output", () => {
  const values = parseYamlValues("defaults: &defaults\n  enabled: yes\n  mode: 0400\nitem:\n  <<: *defaults\n  name: first\n---\nitem:\n  name: second\n  off: off\nclock: 1:30\ndate: 2026-12-22\nrepeat: first\nrepeat: last\n", "values.yaml");
  assert.deepEqual(values.item, { enabled: true, mode: 256, name: "second", false: false });
  assert.equal(values.clock, "1:30");
  assert.equal(values.date, "2026-12-22");
  assert.equal(values.repeat, "last");
  const output = stringifyYaml({ yes: "yes", on: "on", date: "2026-12-22" });
  assert.deepEqual(parseYamlValues(output, "output"), { yes: "yes", on: "on", date: "2026-12-22" });
  assert.match(output, /["']yes["']/u);
});

test("renders zero-argument functions, safe access, required values and loop output", async () => {
  const engine = new TemplateEngine();
  engine.add("functions", '{{ toString 42 }}|{{ default dict .Values.missing }}|{{ required "needed" .Values.zero }}|{{ required "needed" .Values.false }}|{{ required "needed" .Values.empty }}|{{ (.Values.missing).child }}');
  const data = { Values: { zero: 0, false: false, empty: [] } };
  assert.equal(engine.render("functions", data), "42|map[]|0|false|[]|<no value>");
  assert.equal(await engine.renderAsync("functions", data), "42|map[]|0|false|[]|<no value>");
  engine.add("loop", '{{ range . }}a{{ if eq . 1 }}{{ continue }}{{ end }}b{{ if eq . 2 }}{{ break }}{{ end }}c{{ end }}');
  assert.equal(engine.render("loop", [1, 2, 3]), "aab");
  assert.equal(await engine.renderAsync("loop", [1, 2, 3]), "aab");
  const rendered = await renderChart(chart("sample", { "templates/a.yaml": "value: {{ .Values.missing }}\n" }));
  assert.equal(rendered.get("sample/templates/a.yaml"), "value: \n");
});

test("matches Helm version constraints and prerelease groups", () => {
  const cases: Array<[string, string, boolean]> = [
    ["1.5.0", ">=1.0.0, <2.0.0", true], ["2.0.0", "!=2.0.0", false],
    ["1.19.0-gke.1", ">=1.19-0", true], ["1.25.0-eks-abc", ">=1.25.0-0", true],
    ["2.1.0-rc.1", "*", false], ["2.1.0-rc.1", ">=2.0.0-0 <3.0.0", true],
    ["1.9.0", "1", true], ["2.0.0", "1.x", false], ["0.2.9", "^0.2.3", true],
    ["0.3.0", "^0.2.3", false], ["1.5.0", "1.2 - 1.6", true],
    ["3.0.0", "~1.2 || >=3.0.0", true],
  ];
  for (const [version, constraint, expected] of cases) {
    assert.equal(validHelmConstraint(constraint), true, constraint);
    assert.equal(satisfiesHelmVersion(version, constraint), expected, version + " " + constraint);
  }
  assert.equal(validHelmConstraint(">=1.0.0,,"), false);
});

test("validates schema drafts, safe patterns, decimal multiples and enabled dependencies", () => {
  const validate = (schema: unknown, values: Record<string, unknown>) => validateSingleSchema(Buffer.from(JSON.stringify(schema)), values);
  assert.deepEqual(validate({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { price: { type: "number", multipleOf: 0.01 } } }, { price: 4.35 }), { errors: [] });
  assert.deepEqual(validate({ $schema: "https://json-schema.org/draft/2019-09/schema", type: "object" }, {}), { errors: [] });
  assert.deepEqual(validate({ $schema: "https://json-schema.org/draft-07/schema#", type: "object" }, {}), { errors: [] });
  const rejected = validate({ type: "object", properties: { input: { type: "string", pattern: "^(a+)+$" } } }, { input: "a".repeat(20_000) + "!" });
  assert.ok("errors" in rejected && rejected.errors.length === 1, JSON.stringify(rejected));
  const child = { ...chart("child"), raw: new Map([["values.schema.json", Buffer.from('{"type":"object","required":["missing"]}')]]) };
  const parent: HelmChart = { ...chart("parent"), metadata: { ...chart("parent").metadata, dependencies: [{ name: "child", version: "1.0.0", condition: "child.enabled" }] }, dependencies: [child] };
  assert.equal(validateChartSchemas(parent, { child: { enabled: false } }), undefined);
  assert.match(validateChartSchemas(parent, { child: { enabled: true } }) ?? "", /child/u);
});

test("includes enabled subchart CRDs and post-renders hooks", async () => {
  const child: HelmChart = { ...chart("child"), files: [{ name: "crds/child.yaml", data: Buffer.from("kind: CustomResourceDefinition") }] };
  const parent: HelmChart = { ...chart("parent"), metadata: { ...chart("parent").metadata, dependencies: [{ name: "child", version: "1.0.0", condition: "child.enabled" }] }, dependencies: [child] };
  assert.equal(getChartCrds(parent, { child: { enabled: false } }).size, 0);
  assert.equal(getChartCrds(parent, { child: { enabled: true } }).get("parent/charts/child/crds/child.yaml"), "kind: CustomResourceDefinition");
  const files = new Map([
    ["sample/templates/config.yaml", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: main\n"],
    ["sample/templates/hook.yaml", "apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: pre-install\nspec:\n  image: original\n"],
  ]);
  const result = await postRenderReleaseChart(files, { async run(input) { return Buffer.from(input.toString().replace("original", "updated")); } });
  assert.match(result.manifest, /name: main/u);
  assert.doesNotMatch(result.manifest, /name: hook/u);
  assert.equal(result.hooks.length, 1);
  assert.match(String(result.hooks[0]?.manifest), /updated/u);
});

test("preserves live additions while removing fields and lists from previous manifests", () => {
  const previous = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "sample" }, spec: { template: { spec: { containers: [
    { name: "app", image: "old", securityContext: { privileged: true }, env: [{ name: "OLD", value: "x" }] },
    { name: "old-sidecar", image: "old" },
  ] } } } };
  const target = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "sample" }, spec: { template: { spec: { containers: [{ name: "app", image: "new", env: [] }] } } } };
  const live = structuredClone(previous) as typeof previous & { status: object };
  live.status = { readyReplicas: 1 };
  live.spec.template.spec.containers.push({ name: "injected", image: "agent" } as typeof live.spec.template.spec.containers[number]);
  const patch = createResourceMergePatch(previous, target, live);
  const containers = (((patch.spec as Record<string, unknown>).template as Record<string, unknown>).spec as Record<string, unknown>).containers as Array<Record<string, unknown>>;
  assert.deepEqual(containers.map((item) => item.name), ["app", "injected"]);
  assert.equal(containers[0]?.image, "new");
  assert.equal(containers[0]?.securityContext, undefined);
  assert.deepEqual(containers[0]?.env, []);
  assert.equal(patch.status, undefined);
  assert.equal(releaseResourceKey({ apiVersion: "autoscaling/v1", kind: "HorizontalPodAutoscaler", metadata: { name: "hpa" } }, "demo"),
    releaseResourceKey({ apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler", metadata: { name: "hpa" } }, "demo"));
});

test("merges Kubernetes webhook and service account lists by name", () => {
  const webhook = { apiVersion: "admissionregistration.k8s.io/v1", kind: "ValidatingWebhookConfiguration", metadata: { name: "sample" } };
  const previous = { ...webhook, webhooks: [{ name: "app", timeoutSeconds: 5 }, { name: "old" }] };
  const target = { ...webhook, webhooks: [{ name: "app", timeoutSeconds: 10 }] };
  const live = { ...webhook, webhooks: [{ name: "app", timeoutSeconds: 5, clientConfig: { caBundle: "live" } }, { name: "old" }, { name: "injected" }] };
  assert.deepEqual(createResourceMergePatch(previous, target, live).webhooks, [
    { name: "app", timeoutSeconds: 10, clientConfig: { caBundle: "live" } }, { name: "injected" },
  ]);

  const account = { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "sample" } };
  assert.deepEqual(createResourceMergePatch(
    { ...account, secrets: [{ name: "old" }] },
    { ...account, secrets: [{ name: "new" }] },
    { ...account, secrets: [{ name: "old" }, { name: "injected" }] },
  ).secrets, [{ name: "new" }, { name: "injected" }]);
});

test("merges node CIDRs and replaces namespace spec finalizers", () => {
  const node = { apiVersion: "v1", kind: "Node", metadata: { name: "sample" } };
  assert.deepEqual(createResourceMergePatch(
    { ...node, spec: { podCIDRs: ["one", "old"] } },
    { ...node, spec: { podCIDRs: ["one"] } },
    { ...node, spec: { podCIDRs: ["one", "old", "injected"] } },
  ).spec, { podCIDRs: ["one", "injected"] });

  const namespace = { apiVersion: "v1", kind: "Namespace", metadata: { name: "sample" } };
  assert.deepEqual(createResourceMergePatch(
    { ...namespace, spec: { finalizers: ["old"] } },
    { ...namespace, spec: { finalizers: [] } },
    { ...namespace, spec: { finalizers: ["old", "injected"] } },
  ).spec, { finalizers: [] });
});

test("validates Kubernetes integer-or-string and quantity fields and expands typed lists", () => {
  const definitions = {
    Service: { type: "object", "x-kubernetes-group-version-kind": [{ group: "", version: "v1", kind: "Service" }], properties: { port: { type: "string", "x-kubernetes-int-or-string": true }, cpu: { $ref: "#/definitions/io.k8s.api.resource.Quantity" } } },
    "io.k8s.api.resource.Quantity": { type: "string" },
  };
  validateKubernetesResources([{ apiVersion: "v1", kind: "Service", port: 8080, cpu: 2 }], { definitions });
  assert.throws(() => validateKubernetesResources([{ apiVersion: "v1", kind: "Service", port: false }], { definitions }), /validation failed/u);
  assert.deepEqual(parseResources("apiVersion: v1\nkind: ConfigMapList\nitems:\n- metadata: {name: one}\n- metadata: {name: two}\n"),
    [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "one" } }, { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "two" } }]);
});

test("preserves large Kubernetes integers through YAML and JSON", () => {
  const [resource] = parseResources("apiVersion: example.com/v1\nkind: Widget\nmetadata: {name: sample}\nspec: {count: 9007199254740993, small: 3}\n");
  assert.ok(resource);
  assert.deepEqual(resource.spec, { count: 9007199254740993n, small: 3 });
  const json = stringifyKubernetesJson(resource);
  assert.match(json, /"count":9007199254740993/u);
  assert.deepEqual(parseKubernetesJson(json), resource);
});

test("sends raw Kubernetes fields and uses a single delete propagation setting", async () => {
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const url = request.url ?? "";
    requests.push({ method: request.method ?? "", url, body: body ? JSON.parse(body) as Record<string, unknown> : {} });
    response.setHeader("Content-Type", "application/json");
    if (url === "/apis/networking.k8s.io/v1") response.end(JSON.stringify({ apiVersion: "v1", kind: "APIResourceList", groupVersion: "networking.k8s.io/v1", resources: [{ name: "networkpolicies", singularName: "networkpolicy", namespaced: true, kind: "NetworkPolicy", verbs: ["get", "patch", "delete"] }] }));
    else response.end(JSON.stringify({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "policy" }, spec: { ingress: [{ from: [{ podSelector: { matchLabels: { app: "api" } } }] }] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const config = new KubeConfig();
    config.loadFromOptions({ clusters: [{ name: "test", server: "http://127.0.0.1:" + address.port, skipTLSVerify: true }], users: [{ name: "test" }], contexts: [{ name: "test", cluster: "test", user: "test", namespace: "demo" }], currentContext: "test" });
    const api = HelmKubernetesObjectApi.makeApiClient(config);
    const resource = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "policy" }, spec: { ingress: [{ from: [{ podSelector: { matchLabels: { app: "api" } } }] }] } };
    await api.patch(resource, undefined, undefined, "helm", false, PatchStrategy.ServerSideApply);
    const sent = requests.find((request) => request.method === "PATCH");
    assert.deepEqual(sent?.body.spec, resource.spec);
    await api.delete(resource, undefined, undefined, undefined, undefined, "Background");
    const deleted = requests.find((request) => request.method === "DELETE");
    assert.match(deleted?.url ?? "", /propagationPolicy=Background/u);
    assert.doesNotMatch(deleted?.url ?? "", /orphanDependents/u);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("keeps the release record after a failed Kubernetes deletion", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-release-failure-"));
  const object = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample", namespace: "demo", labels: { "app.kubernetes.io/managed-by": "Helm" }, annotations: { "meta.helm.sh/release-name": "sample", "meta.helm.sh/release-namespace": "demo" } } };
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    const url = request.url ?? "";
    if (url === "/version") response.end(JSON.stringify({ major: "1", minor: "30", gitVersion: "v1.30.0" }));
    else if (url === "/api/v1") response.end(JSON.stringify({ apiVersion: "v1", kind: "APIResourceList", groupVersion: "v1", resources: [{ name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", verbs: ["get", "delete"] }] }));
    else if (request.method === "DELETE") { response.statusCode = 500; response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", message: "delete failed", code: 500 })); }
    else response.end(JSON.stringify(object));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: http://127.0.0.1:${address.port}\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context: {cluster: test, user: test}\ncurrent-context: test\n`);
    const storage = new KubernetesReleaseStorage("memory");
    await storage.create({ name: "sample", namespace: "demo", revision: 1, status: "deployed", manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: sample, namespace: demo}\n", labels: {} }, {});
    await assert.rejects(uninstallRelease({ releaseName: "sample", namespace: "demo", kubeConfig, disableHooks: true, qps: -1 }, storage), /failed to delete release/u);
    assert.equal((await storage.list({ namespace: "demo" })).length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("marks an interrupted install failed after the release is created", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-release-interrupt-"));
  const controller = new AbortController();
  let patched = false;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    const url = request.url ?? "";
    if (url === "/version") response.end(JSON.stringify({ major: "1", minor: "30", gitVersion: "v1.30.0" }));
    else if (url === "/api") response.end(JSON.stringify({ apiVersion: "v1", kind: "APIVersions", versions: ["v1"] }));
    else if (url === "/apis") response.end(JSON.stringify({ apiVersion: "v1", kind: "APIGroupList", groups: [] }));
    else if (url === "/api/v1") response.end(JSON.stringify({ apiVersion: "v1", kind: "APIResourceList", groupVersion: "v1", resources: [{ name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", verbs: ["get", "patch"] }] }));
    else if (request.method === "PATCH") {
      patched = true;
      controller.abort(new Error("release operation interrupted"));
      response.end(JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample" } }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const kubeConfig = path.join(directory, "config");
    await writeFile(kubeConfig, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster: {server: http://127.0.0.1:${address.port}}\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context: {cluster: test, user: test}\ncurrent-context: test\n`);
    const storage = new KubernetesReleaseStorage("memory");
    const sample = chart("sample", { "templates/config.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: sample}\n" });
    await assert.rejects(installChart(sample, {
      releaseName: "sample", namespace: "demo", kubeConfig, signal: controller.signal,
      qps: -1, disableHooks: true, disableOpenApiValidation: true,
    }, storage), /interrupt|abort/iu);
    assert.equal(patched, true);
    assert.equal((await storage.list({ namespace: "demo" }))[0]?.status, "failed");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("exposes release operation errors and preserves cancellation reasons", async () => {
  const sample = chart("sample");
  const library = { ...sample, metadata: { ...sample.metadata, type: "library" as const } };
  await assert.rejects(installChart(library), (error: unknown) =>
    error instanceof HelmOperationError && error.operation === "install" &&
    error.cause instanceof Error && /not installable/u.test(error.message));
  const controller = new AbortController();
  const reason = new Error("cancelled");
  controller.abort(reason);
  const options = { releaseName: "sample", signal: controller.signal };
  for (const operation of [
    () => installChart(sample, options), () => upgradeRelease(sample, options), () => rollbackRelease(options),
    () => uninstallRelease(options), () => runReleaseTests(options),
  ]) {
    await assert.rejects(operation(), (error: unknown) => error === reason);
  }
});
