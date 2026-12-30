import assert from "node:assert/strict";
import test from "node:test";
import "./isolated-home.js";
import type { HelmChart } from "../src/charts/chart.js";
import { HelmOperationError } from "../src/error-definitions.js";
import { isCompatibleRange, isValidConstraint } from "../src/compat/go-semver.js";
import { prepareChart } from "../src/charts/chart-values.js";
import { installChart } from "../src/releases/release-install.js";
import { renderRelease } from "../src/releases/release-render.js";
import { rollbackRelease } from "../src/releases/release-rollback.js";
import { runReleaseTests } from "../src/releases/release-testing.js";
import { uninstallRelease } from "../src/releases/release-uninstall.js";
import { upgradeRelease } from "../src/releases/release-upgrade.js";
import { getChartCrds, renderChart } from "../src/templates/render.js";
import type { Values } from "../src/yaml.js";
import { validateChartSchemas, validateSingleSchema } from "../src/schema/schema.js";
import { TemplateEngine } from "../src/templates/template-engine.js";
import { parseHelmValues, stringifyYaml } from "../src/yaml.js";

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
  const values = parseHelmValues("defaults: &defaults\n  enabled: yes\n  mode: 0400\nitem:\n  <<: *defaults\n  name: first\n---\nitem:\n  name: second\n  off: off\nclock: 1:30\ndate: 2026-12-22\nrepeat: first\nrepeat: last\n");
  assert.deepEqual(values.item, { enabled: true, mode: 256, name: "second", false: false });
  assert.equal(values.clock, "1:30");
  assert.equal(values.date, "2026-12-22");
  assert.equal(values.repeat, "last");
  const output = stringifyYaml({ yes: "yes", on: "on", date: "2026-12-22" });
  assert.deepEqual(parseHelmValues(output), { yes: "yes", on: "on", date: "2026-12-22" });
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
    assert.equal(isValidConstraint(constraint), true, constraint);
    assert.equal(isCompatibleRange(constraint, version), expected, version + " " + constraint);
  }
  assert.equal(isValidConstraint(">=1.0.0,,"), false);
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
  const schemaErrors = (values: Values): string | undefined => {
    const prepared = prepareChart(parent, values);
    return validateChartSchemas(prepared.chart, prepared.values);
  };
  assert.equal(schemaErrors({ child: { enabled: false } }), undefined);
  assert.match(schemaErrors({ child: { enabled: true } }) ?? "", /child/u);
});

test("includes enabled subchart CRDs and post-renders hooks", async () => {
  const child: HelmChart = { ...chart("child"), files: [{ name: "crds/child.yaml", data: Buffer.from("kind: CustomResourceDefinition") }] };
  const parent: HelmChart = { ...chart("parent"), metadata: { ...chart("parent").metadata, dependencies: [{ name: "child", version: "1.0.0", condition: "child.enabled" }] }, dependencies: [child] };
  assert.equal(getChartCrds(prepareChart(parent, { child: { enabled: false } }).chart).length, 0);
  assert.deepEqual(getChartCrds(prepareChart(parent, { child: { enabled: true } }).chart), [
    { name: "crds/child.yaml", source: "parent/charts/child/crds/child.yaml", content: "kind: CustomResourceDefinition" },
  ]);
  const templates = [
    { name: "templates/config.yaml", data: Buffer.from("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: main\n") },
    { name: "templates/hook.yaml", data: Buffer.from("apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: pre-install\nspec:\n  image: original\n") },
  ];
  const result = await renderRelease(prepareChart({ ...chart("sample"), templates }, {}), {
    postRenderer: { async run(input) { return Buffer.from(input.toString().replace("original", "updated")); } },
  });
  assert.match(result.manifest, /name: main/u);
  assert.doesNotMatch(result.manifest, /name: hook/u);
  assert.equal(result.hooks.length, 1);
  assert.match(String(result.hooks[0]?.manifest), /updated/u);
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
