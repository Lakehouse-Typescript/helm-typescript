import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./isolated-home.js";
import { loadChart } from "../src/charts/chart.js";
import { formatRenderedChart, renderChart, renderChartAsync, renderNameTemplate } from "../src/templates/render.js";
import { parseYamlDocument } from "../src/yaml.js";

test("resolves template DNS lookups through the async chart renderer", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-render-dns-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "dns.txt"), `{{ getHostByName "localhost" }}`);
    await writeFile(path.join(directory, "templates", "release.txt"), `{{ .Release.Name }}`);
    const chart = await loadChart(directory);

    assert.equal((await renderChart(chart)).get("sample/templates/dns.txt"), "");
    const rendered = await renderChartAsync(chart, { enableDNS: true });
    assert.ok(["127.0.0.1", "::1"].includes(rendered.get("sample/templates/dns.txt") ?? ""));
    const nameTemplated = await renderChartAsync(chart, {
      nameTemplate: 'preview-{{ getHostByName "localhost" }}',
      functions: { getHostByName: async () => "127.0.0.9" },
    });
    assert.equal(nameTemplated.get("sample/templates/release.txt"), "preview-127.0.0.9");

    const resolvedName = await renderChartAsync(chart, {
      nameTemplate: 'preview-{{ getHostByName "localhost" }}',
    });
    assert.match(resolvedName.get("sample/templates/release.txt") ?? "", /^preview-(?:127\.0\.0\.1|::1)$/u);
    assert.equal(resolvedName.get("sample/templates/dns.txt"), "");

    const publicNameTemplate = await renderNameTemplate('preview-{{ getHostByName "localhost" }}');
    assert.match(publicNameTemplate, /^preview-(?:127\.0\.0\.1|::1)$/u);
    assert.equal(await renderNameTemplate("{{ .Chart.Name }}-{{ .Values.name }}"), "<no value>-<no value>");
    const publicChartRenderer = await renderChart(chart, {
      nameTemplate: 'preview-{{ getHostByName "localhost" }}',
    });
    assert.match(publicChartRenderer.get("sample/templates/release.txt") ?? "", /^preview-(?:127\.0\.0\.1|::1)$/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses an async Kubernetes lookup callback during rendering and keeps local lookup empty", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-render-lookup-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "lookup.txt"), `{{- with (lookup "v1" "ConfigMap" .Release.Namespace "seed") }}{{ .metadata.name }}{{ end }}`);
    const chart = await loadChart(directory);

    assert.equal((await renderChart(chart, { namespace: "demo" })).get("sample/templates/lookup.txt"), "");
    const calls: unknown[][] = [];
    const rendered = await renderChartAsync(chart, {
      namespace: "demo",
      lookup: async (...args) => {
        calls.push(args);
        return { metadata: { name: "seed" } };
      },
    });
    assert.equal(rendered.get("sample/templates/lookup.txt"), "seed");
    assert.deepEqual(calls, [["v1", "ConfigMap", "demo", "seed"]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("renders a chart with Helm release data and sorts hook manifests after resources", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-render-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\nappVersion: 2.0.0\n");
    await writeFile(path.join(directory, "values.yaml"), "name: service\nenabled: true\n");
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "templates", "_helpers.tpl"), `{{- define "sample.name" -}}{{ .Release.Name }}-{{ .Values.name }}{{- end -}}`);
    await writeFile(path.join(directory, "templates", "normal.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ include "sample.name" . }}
data:
  enabled: {{ .Values.enabled | quote }}
  version: {{ .Chart.AppVersion | quote }}
  kube: {{ .Capabilities.KubeVersion.Version | quote }}
`);
    await writeFile(path.join(directory, "templates", "hook.yaml"), `apiVersion: v1
kind: Pod
metadata:
  name: sample-hook
  annotations:
    helm.sh/hook: test
`);

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart, { name: "release", namespace: "apps" });
    assert.equal(rendered.get("sample/templates/normal.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: release-service
data:
  enabled: "true"
  version: "2.0.0"
  kube: "v1.37.0"
`);
    const output = formatRenderedChart(rendered);
    assert.ok(output.indexOf("sample/templates/normal.yaml") < output.indexOf("sample/templates/hook.yaml"));
    assert.match(output, /# Source: sample\/templates\/hook\.yaml/u);

    const templatedName = await renderChart(chart, { nameTemplate: 'preview-{{ "BLUE" | lower }}' });
    assert.match(templatedName.get("sample/templates/normal.yaml") ?? "", /name: preview-blue-service/u);
    assert.equal(await renderNameTemplate('release-{{ b64enc "abc" | lower }}'), "release-ywjj");
    await assert.rejects(
      () => renderChart(chart, { name: "explicit", nameTemplate: "templated" }),
      /cannot set --name-template and also specify a name/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves Helm numeric types in templates while keeping chart values as plain numbers", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-render-numbers-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "values.yaml"), "integer: 1\ndecimal: 1.25\nlarge: 9007199254740993\n");
    await writeFile(path.join(directory, "templates", "numbers.txt"), `{{ typeOf .Values.integer }}|{{ typeOf .Values.decimal }}|{{ typeOf .Values.large }}|{{ printf "%T" (deepCopy .Values.integer) }}|{{ toJson .Values }}`);

    const chart = await loadChart(directory);
    assert.equal(typeof chart.values.integer, "number");
    assert.equal(chart.values.integer instanceof Number, false);
    assert.equal(chart.values.integer, 1);
    assert.equal((await renderChart(chart)).get("sample/templates/numbers.txt"), "float64|float64|float64|float64|{\"decimal\":1.25,\"integer\":1,\"large\":9007199254740992}");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("formats selected manifests with Helm trailing newlines", () => {
  const regular = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular";
  const hook = "apiVersion: v1\nkind: Pod\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: pre-install";
  const rendered = new Map([
    ["sample/templates/regular.yaml", regular],
    ["sample/templates/hook.yaml", hook],
  ]);

  assert.equal(
    formatRenderedChart(rendered, { showOnly: ["templates/regular.yaml"] }),
    "---\n# Source: sample/templates/regular.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular\n\n",
  );
  assert.equal(
    formatRenderedChart(rendered, { showOnly: ["templates/hook.yaml"] }),
    "---\n# Source: sample/templates/hook.yaml\napiVersion: v1\nkind: Pod\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: pre-install\n\n",
  );
  assert.equal(
    formatRenderedChart(new Map([["sample/templates/regular.yaml", `${regular}\n`]])),
    "---\n# Source: sample/templates/regular.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular\n",
  );
  assert.equal(
    formatRenderedChart(new Map([["sample/templates/regular.yaml", `${regular}\n`]]), { releaseManifest: true }),
    "---\n# Source: sample/templates/regular.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular\n\n",
  );

  const multipleDocuments = new Map([[
    "sample/templates/multiple.yaml",
    "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: first\n---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: second",
  ]]);
  assert.equal(
    formatRenderedChart(multipleDocuments, { showOnly: ["templates/multiple.yaml"] }),
    "---\n# Source: sample/templates/multiple.yaml\napiVersion: v1\nkind: Secret\nmetadata:\n  name: second\n\n---\n# Source: sample/templates/multiple.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: first\n\n",
  );
});

test("renders CRDs as chart files only when their templates are selected", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-render-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await mkdir(path.join(directory, "templates"));
    await mkdir(path.join(directory, "crds"));
    await writeFile(path.join(directory, "crds", "example.yaml"), "kind: CustomResourceDefinition\n");
    await writeFile(path.join(directory, "templates", "resource.yaml"), "kind: ConfigMap\nmetadata:\n  name: example\n");
    const chart = await loadChart(directory);
    const rendered = await renderChart(chart);
    assert.equal(rendered.size, 1);
    assert.equal(rendered.get("sample/templates/resource.yaml"), "kind: ConfigMap\nmetadata:\n  name: example\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("matches Helm output for an empty chart and an empty subchart global map", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-empty-chart-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\n");
    const emptyChart = await loadChart(directory);
    assert.equal(formatRenderedChart(await renderChart(emptyChart)), "\n");

    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childDirectory, "templates", "values.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\ndata:\n{{ toYaml .Values | nindent 2 }}\n");

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart);
    assert.match(rendered.get("parent/charts/child/templates/values.yaml") ?? "", /global: \{\}/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("drops null chart defaults before inheriting globals into subcharts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-global-nulls-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n");
    await writeFile(path.join(directory, "values.yaml"), "global:\n  hash:\n    childDefault: null\n");
    await writeFile(path.join(directory, "templates", "parent.yaml"), "{{ .Values | toYaml }}\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childDirectory, "values.yaml"), "global:\n  hash:\n    childDefault: 1\n");
    await writeFile(path.join(childDirectory, "templates", "values.yaml"), "{{ .Values | toYaml }}\n");

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart);
    assert.match(rendered.get("parent/templates/parent.yaml") ?? "", /global:\n  hash: \{\}/u);
    assert.match(rendered.get("parent/charts/child/templates/values.yaml") ?? "", /childDefault: 1/u);
    assert.doesNotMatch(rendered.get("parent/charts/child/templates/values.yaml") ?? "", /null/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("drops nil subchart defaults before template key checks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-subchart-nil-default-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childDirectory, "values.yaml"), "keyMapping:\n  password: null\n");
    await writeFile(path.join(childDirectory, "templates", "test.yaml"), '{{- if hasKey .Values.keyMapping "password" -}}{{- printf "subPath: %s" (index .Values.keyMapping "password") -}}{{- else -}}subPath: fallback{{- end -}}\n');

    const rendered = await renderChart(await loadChart(directory));
    assert.equal(rendered.get("parent/charts/child/templates/test.yaml"), "subPath: fallback");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("null dependency overrides follow Helm's default-key coalescing", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-null-dependency-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childDirectory, "values.yaml"), "value: child-default\n");
    await writeFile(path.join(childDirectory, "templates", "child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\ndata:\n  value: {{ .Values.value | quote }}\n  hasValue: {{ hasKey .Values \"value\" | quote }}\n  values: {{ toJson .Values | quote }}\n");

    const withoutParentDefault = await loadChart(directory);
    await assert.rejects(() => renderChart(withoutParentDefault, { values: { child: null } }), { message: "type mismatch on child: %!t(<nil>)" });

    await writeFile(path.join(directory, "values.yaml"), "child:\n  enabled: true\n");
    const withParentDefault = await loadChart(directory);
    const rendered = await renderChart(withParentDefault, { values: { child: null } });
    const childOutput = rendered.get("parent/charts/child/templates/child.yaml") ?? "";
    assert.match(childOutput, /value: "child-default"/u);
    assert.match(childOutput, /hasValue: "true"/u);

    await writeFile(path.join(directory, "values.yaml"), "child:\n  value: parent-default\n");
    const withNestedDefault = await loadChart(directory);
    const nestedOverride = await renderChart(withNestedDefault, { values: { child: { value: null } } });
    assert.ok(nestedOverride.get("parent/charts/child/templates/child.yaml")?.includes('values: "{\\"global\\":{}}"'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("renders aliased dependencies in Helm source order with inherited globals and conditions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-subchart-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    alias: redis\n    version: '>=1.2.0'\n    condition: redis.enabled\n");
    await writeFile(path.join(directory, "values.yaml"), "redis:\n  enabled: true\n  value: parent-default\nglobal:\n  source: parent\n");
    await writeFile(path.join(directory, "templates", "parent.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: parent\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), 'apiVersion: v2\nname: child\nversion: "1.2"\n');
    await writeFile(path.join(childDirectory, "values.yaml"), "value: child-default\n");
    await writeFile(path.join(childDirectory, "templates", "child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Chart.Name }}\ndata:\n  value: {{ .Values.value | quote }}\n  global: {{ .Values.global.source | quote }}\n");

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart, { name: "demo", values: { redis: { value: "custom" } } });
    assert.equal(rendered.get("parent/charts/redis/templates/child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: redis\ndata:\n  value: \"custom\"\n  global: \"parent\"\n");
    const output = formatRenderedChart(rendered);
    assert.ok(output.indexOf("parent/charts/redis/templates/child.yaml") < output.indexOf("parent/templates/parent.yaml"));

    const disabled = await renderChart(chart, { name: "demo", values: { redis: { enabled: false } } });
    assert.equal(disabled.has("parent/charts/redis/templates/child.yaml"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exposes recursive Helm Subcharts contexts to parent and child templates", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-subcharts-context-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    const deepestDirectory = path.join(childDirectory, "charts", "deepest");
    const disabledDirectory = path.join(directory, "charts", "disabled");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await mkdir(path.join(deepestDirectory, "templates"), { recursive: true });
    await mkdir(path.join(disabledDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), [
      "apiVersion: v2",
      "name: parent",
      "version: 1.0.0",
      "dependencies:",
      "  - name: child",
      "    alias: childAlias",
      "    version: 1.0.0",
      "    repository: file://charts/child",
      "    condition: childAlias.enabled",
      "  - name: disabled",
      "    version: 1.0.0",
      "    repository: file://charts/disabled",
      "    condition: disabled.enabled",
    ].join("\n") + "\n");
    await writeFile(path.join(directory, "values.yaml"), "childAlias:\n  enabled: true\n  value: parent-child\n  deepAlias:\n    where: parent-deep\ndisabled:\n  enabled: false\nglobal:\n  shared: inherited\n");
    await writeFile(path.join(directory, "templates", "context.yaml"), [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: context",
      "data:",
      "  childName: {{ .Subcharts.childAlias.Chart.Name | quote }}",
      "  childRoot: {{ .Subcharts.childAlias.Chart.IsRoot | quote }}",
      "  childValue: {{ .Subcharts.childAlias.Values.value | quote }}",
      "  childFile: {{ .Subcharts.childAlias.Files.author | printf \"%s\" | quote }}",
      "  nestedName: {{ .Subcharts.childAlias.Subcharts.deepAlias.Chart.Name | quote }}",
      "  nestedValue: {{ .Subcharts.childAlias.Subcharts.deepAlias.Values.where | quote }}",
      "  nestedGlobal: {{ .Subcharts.childAlias.Subcharts.deepAlias.Values.global.shared | quote }}",
      "  nestedTemplateName: {{ .Subcharts.childAlias.Subcharts.deepAlias.Template.Name | quote }}",
      "  releaseName: {{ .Subcharts.childAlias.Release.Name | quote }}",
      "  kubeVersion: {{ .Subcharts.childAlias.Capabilities.KubeVersion.Version | quote }}",
      "  rootSubcharts: {{ keys .Subcharts | sortAlpha | join \",\" | quote }}",
      "  childSubcharts: {{ keys .Subcharts.childAlias.Subcharts | sortAlpha | join \",\" | quote }}",
      "  childHasTemplate: {{ hasKey .Subcharts.childAlias \"Template\" | quote }}",
      "  childTemplateName: {{ .Subcharts.childAlias.Template.Name | quote }}",
      "  templateName: {{ .Template.Name | quote }}",
    ].join("\n") + "\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\ndependencies:\n  - name: deepest\n    alias: deepAlias\n    version: 1.0.0\n    repository: file://charts/deepest\n");
    await writeFile(path.join(childDirectory, "values.yaml"), "value: child-default\ndeepAlias:\n  where: child-deep-default\n");
    await writeFile(path.join(childDirectory, "author"), "Ada");
    await writeFile(path.join(childDirectory, "templates", "context.yaml"), [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: child-context",
      "data:",
      "  nestedValue: {{ .Subcharts.deepAlias.Values.where | quote }}",
      "  nestedName: {{ .Subcharts.deepAlias.Chart.Name | quote }}",
      "  childTemplateName: {{ .Template.Name | quote }}",
    ].join("\n") + "\n");
    await writeFile(path.join(childDirectory, "templates", "a.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child-a\n");
    await writeFile(path.join(childDirectory, "templates", "z.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child-z\n");
    await writeFile(path.join(deepestDirectory, "Chart.yaml"), "apiVersion: v2\nname: deepest\nversion: 1.0.0\n");
    await writeFile(path.join(deepestDirectory, "values.yaml"), "where: deepest-default\n");
    await writeFile(path.join(deepestDirectory, "templates", "deepest.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: deepest\ndata:\n  global: {{ .Values.global.shared | quote }}\n");
    await writeFile(path.join(disabledDirectory, "Chart.yaml"), "apiVersion: v2\nname: disabled\nversion: 1.0.0\n");
    await writeFile(path.join(disabledDirectory, "templates", "disabled.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: disabled\n");

    const rendered = await renderChart(await loadChart(directory), { name: "demo" });
    const parent = rendered.get("parent/templates/context.yaml");
    assert.equal(parent, [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: context",
      "data:",
      '  childName: "childAlias"',
      '  childRoot: "false"',
      '  childValue: "parent-child"',
      '  childFile: "Ada"',
      '  nestedName: "deepAlias"',
      '  nestedValue: "parent-deep"',
      '  nestedGlobal: "inherited"',
      '  nestedTemplateName: "parent/charts/childAlias/charts/deepAlias/templates/deepest.yaml"',
      '  releaseName: "demo"',
      '  kubeVersion: "v1.37.0"',
      '  rootSubcharts: "childAlias"',
      '  childSubcharts: "deepAlias"',
      '  childHasTemplate: "true"',
      '  childTemplateName: "parent/charts/childAlias/templates/a.yaml"',
      '  templateName: "parent/templates/context.yaml"',
      "",
    ].join("\n"));
    assert.equal(rendered.has("parent/charts/disabled/templates/disabled.yaml"), false);
    assert.equal(rendered.get("parent/charts/childAlias/templates/context.yaml"), [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: child-context",
      "data:",
      '  nestedValue: "parent-deep"',
      '  nestedName: "deepAlias"',
      '  childTemplateName: "parent/charts/childAlias/templates/context.yaml"',
      "",
    ].join("\n"));
    assert.match(rendered.get("parent/charts/childAlias/charts/deepAlias/templates/deepest.yaml") ?? "", /global: "inherited"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("registers only underscore-prefixed templates from Helm library charts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-library-template-"));
  try {
    const libraryDirectory = path.join(directory, "charts", "library");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(libraryDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), [
      "apiVersion: v2",
      "name: parent",
      "version: 1.0.0",
      "dependencies:",
      "  - name: library",
      "    version: 1.0.0",
      "    repository: file://charts/library",
    ].join("\n") + "\n");
    await writeFile(path.join(directory, "templates", "context.yaml"), [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: library-context",
      "data:",
      '  message: {{ include "library.message" . | quote }}',
    ].join("\n") + "\n");
    await writeFile(path.join(libraryDirectory, "Chart.yaml"), "apiVersion: v2\nname: library\nversion: 1.0.0\ntype: library\n");
    await writeFile(path.join(libraryDirectory, "templates", "_helpers.tpl"), '{{ define "library.message" }}helper{{ end }}');
    await writeFile(path.join(libraryDirectory, "templates", "public.tpl"), '{{ define "library.message" }}public{{ end }}');

    const rendered = await renderChart(await loadChart(directory));
    assert.equal(rendered.get("parent/templates/context.yaml"), [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: library-context",
      "data:",
      '  message: "helper"',
      "",
    ].join("\n"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("renders Helm-shaped enabled dependency metadata in Chart context", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-chart-dependencies-context-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    alias: childalias\n    version: 1.0.0\n    repository: file://charts/child\n    condition: childalias.enabled\n    tags:\n      - ui\n    import-values:\n      - defaults\n      - child: config\n        parent: imported\n");
    await writeFile(path.join(directory, "templates", "dependencies.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: dependencies\ndata:\n  dependencies: {{ toJson .Chart.Dependencies | quote }}\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childDirectory, "templates", "root.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: root\ndata:\n  isRoot: {{ .Chart.IsRoot | quote }}\n");

    const chart = await loadChart(directory);
    const enabled = await renderChart(chart, { values: { childalias: { enabled: true }, tags: { ui: true } } });
    const enabledOutput = enabled.get("parent/templates/dependencies.yaml") ?? "";
    assert.ok(enabledOutput.includes('dependencies: "[{\\"Alias\\":\\"childalias\\",\\"Condition\\":\\"childalias.enabled\\",\\"Enabled\\":true'));
    assert.ok(enabledOutput.includes('\\"ImportValues\\":[{\\"child\\":\\"exports.defaults\\",\\"parent\\":\\".\\"},{\\"child\\":\\"config\\",\\"parent\\":\\"imported\\"}]'));
    assert.match(enabled.get("parent/charts/childalias/templates/root.yaml") ?? "", /isRoot: "false"/u);

    const disabled = await renderChart(chart, { values: { childalias: { enabled: false }, tags: { ui: true } } });
    assert.ok(disabled.get("parent/templates/dependencies.yaml")?.includes('dependencies: "[]"'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exposes complete Helm chart metadata in template context", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-chart-metadata-context-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\nappVersion: 2.0.0\ncondition: sample.enabled\ntags: metadata-tag\nannotations:\n  z: last\n  a: first\nmaintainers:\n  - name: Ada\n    email: ada@example.com\n");
    await writeFile(path.join(directory, "templates", "chart.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: chart\ndata:\n  chart: {{ toJson .Chart | quote }}\n");

    const rendered = await renderChart(await loadChart(directory));
    assert.equal(
      rendered.get("sample/templates/chart.yaml"),
      'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: chart\ndata:\n  chart: "{\\"APIVersion\\":\\"v2\\",\\"Annotations\\":{\\"a\\":\\"first\\",\\"z\\":\\"last\\"},\\"AppVersion\\":\\"2.0.0\\",\\"Condition\\":\\"sample.enabled\\",\\"Dependencies\\":[],\\"Deprecated\\":false,\\"Description\\":\\"\\",\\"Home\\":\\"\\",\\"Icon\\":\\"\\",\\"IsRoot\\":true,\\"Keywords\\":[],\\"KubeVersion\\":\\"\\",\\"Maintainers\\":[{\\"Email\\":\\"ada@example.com\\",\\"Name\\":\\"Ada\\",\\"URL\\":\\"\\"}],\\"Name\\":\\"sample\\",\\"Sources\\":[],\\"Tags\\":\\"metadata-tag\\",\\"Type\\":\\"\\",\\"Version\\":\\"1.0.0\\"}"\n',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("imports dependency defaults into parent values below parent and user values", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-import-values-"));
  try {
    const childDirectory = path.join(directory, "charts", "child");
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(childDirectory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n    condition: child.enabled\n    import-values:\n      - defaults\n      - child: config\n        parent: imported\n");
    await writeFile(path.join(directory, "values.yaml"), "child:\n  enabled: true\nimported:\n  override: parent\n  nested:\n    shared: parent\n");
    await writeFile(path.join(directory, "templates", "imports.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: parent\ndata:\n  exported: {{ .Values.exported | quote }}\n  collide: {{ .Values.collide | quote }}\n  answer: {{ .Values.imported.answer | quote }}\n  override: {{ .Values.imported.override | quote }}\n  shared: {{ .Values.imported.nested.shared | quote }}\n");
    await writeFile(path.join(childDirectory, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childDirectory, "values.yaml"), "exports:\n  defaults:\n    exported: child-export\n    collide: child-collide\nconfig:\n  answer: child-answer\n  override: child-override\n  nested:\n    shared: child\n");
    await writeFile(path.join(childDirectory, "templates", "child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\ndata:\n  answer: {{ .Values.config.answer | quote }}\n");

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart, {
      name: "demo",
      values: { child: { config: { answer: "user-answer" } }, exported: "user-root", imported: { nested: { added: "user" } } },
    });
    assert.equal(rendered.get("parent/templates/imports.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: parent\ndata:\n  exported: \"user-root\"\n  collide: \"child-collide\"\n  answer: \"child-answer\"\n  override: \"parent\"\n  shared: \"parent\"\n");
    assert.equal(rendered.get("parent/charts/child/templates/child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\ndata:\n  answer: \"user-answer\"\n");

    const disabled = await renderChart(chart, { name: "demo", values: { child: { enabled: false } } });
    assert.equal(disabled.has("parent/charts/child/templates/child.yaml"), false);
    assert.match(disabled.get("parent/templates/imports.yaml") ?? "", /collide: \n/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("registers shared template names in Helm path order", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-template-order-"));
  try {
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: alpha\n    version: 1.0.0\n  - name: zeta\n    version: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "item.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ include \"collision.name\" . }}\n");

    for (const dependencyName of ["alpha", "zeta"]) {
      const childDirectory = path.join(directory, "charts", dependencyName);
      await mkdir(path.join(childDirectory, "templates"), { recursive: true });
      await writeFile(path.join(childDirectory, "Chart.yaml"), `apiVersion: v2\nname: ${dependencyName}\nversion: 1.0.0\n`);
      await writeFile(path.join(childDirectory, "templates", "_helpers.tpl"), `{{- define "collision.name" -}}${dependencyName}{{- end -}}\n`);
    }

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart);
    assert.match(rendered.get("parent/templates/item.yaml") ?? "", /name: alpha\n/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("provides Helm Kubernetes API versions and appends explicit versions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-capabilities-"));
  try {
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "caps.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: caps\ndata:\n  count: {{ len .Capabilities.APIVersions | quote }}\n  first: {{ index .Capabilities.APIVersions 0 | quote }}\n  last: {{ index .Capabilities.APIVersions 59 | quote }}\n  resource: {{ .Capabilities.APIVersions.Has \"resource.k8s.io/v1\" | quote }}\n  helmVersion: {{ .Capabilities.HelmVersion.Version | quote }}\n  gitTreeState: {{ .Capabilities.HelmVersion.GitTreeState | quote }}\n  goVersion: {{ .Capabilities.HelmVersion.GoVersion | quote }}\n  kubeClientVersion: {{ .Capabilities.HelmVersion.KubeClientVersion | quote }}\n  gitVersion: {{ .Capabilities.KubeVersion.GitVersion | quote }}\n  normalizedVersion: {{ .Capabilities.KubeVersion.String | quote }}\n");

    const chart = await loadChart(directory);
    const rendered = await renderChart(chart, { apiVersions: ["custom/v1", "custom/v1", "apps/v1"] });
    assert.equal(rendered.get("sample/templates/caps.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: caps\ndata:\n  count: \"60\"\n  first: \"v1\"\n  last: \"apps/v1\"\n  resource: \"true\"\n  helmVersion: \"v4.3.3\"\n  gitTreeState: \"clean\"\n  goVersion: \"go1.27.4\"\n  kubeClientVersion: \"v1.37\"\n  gitVersion: \"v1.37.0\"\n  normalizedVersion: \"v1.37.0\"\n");
    const vendorVersion = (await renderChart(chart, { kubeVersion: "v1.33.4-gke.1245000", apiVersions: ["custom/v1", "custom/v1", "apps/v1"] })).get("sample/templates/caps.yaml");
    assert.match(vendorVersion ?? "", /gitVersion: "v1\.33\.4-gke\.1245000"\n  normalizedVersion: "v1\.33\.4"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("serializes Helm capability structs like Go", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-capabilities-json-"));
  try {
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "caps.yaml"), [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      "  name: caps",
      "data:",
      "  capabilities: {{ .Capabilities | toJson | quote }}",
      "  capabilitiesYaml: {{ .Capabilities | toYaml | quote }}",
      "  capabilitiesYamlPretty: {{ .Capabilities | toYamlPretty | quote }}",
      "  kubeVersion: {{ .Capabilities.KubeVersion | toJson | quote }}",
      "  helmVersion: {{ .Capabilities.HelmVersion | toJson | quote }}",
      "  kubeYaml: {{ .Capabilities.KubeVersion | toYaml | quote }}",
      "  kubeYamlPretty: {{ .Capabilities.KubeVersion | toYamlPretty | quote }}",
      "  helmYaml: {{ .Capabilities.HelmVersion | toYaml | quote }}",
      "  helmYamlPretty: {{ .Capabilities.HelmVersion | toYamlPretty | quote }}",
      "  kubeGitVersion: {{ .Capabilities.KubeVersion.GitVersion | quote }}",
      "  kubeString: {{ .Capabilities.KubeVersion.String | quote }}",
      "  helmVersionValue: {{ .Capabilities.HelmVersion.Version | quote }}",
    ].join("\n"));

    const rendered = (await renderChart(await loadChart(directory))).get("sample/templates/caps.yaml");
    assert.ok(rendered);
    const document = parseYamlDocument(rendered, "rendered capabilities");
    assert.ok(document && typeof document === "object" && !Array.isArray(document));
    const data = (document as Record<string, unknown>).data as Record<string, unknown>;
    assert.equal(data.kubeVersion, '{"Version":"v1.37.0","Major":"1","Minor":"37"}');
    assert.equal(data.helmVersion, '{"version":"v4.3.3","git_commit":"cd79a8946f4c14b5c153fe988f14d0b2fe32f11c","git_tree_state":"clean","go_version":"go1.27.4","kube_client_version":"v1.37"}');
    assert.equal(data.kubeGitVersion, "v1.37.0");
    assert.equal(data.kubeString, "v1.37.0");
    assert.equal(data.helmVersionValue, "v4.3.3");

    const capabilitiesYaml = parseYamlDocument(String(data.capabilitiesYaml), "Helm capabilities YAML");
    const capabilitiesYamlPretty = parseYamlDocument(String(data.capabilitiesYamlPretty), "pretty Helm capabilities YAML");
    const kubeYaml = parseYamlDocument(String(data.kubeYaml), "Kubernetes version YAML");
    const kubeYamlPretty = parseYamlDocument(String(data.kubeYamlPretty), "pretty Kubernetes version YAML");
    const helmYaml = parseYamlDocument(String(data.helmYaml), "Helm version YAML");
    const helmYamlPretty = parseYamlDocument(String(data.helmYamlPretty), "pretty Helm version YAML");
    assert.ok(capabilitiesYaml && typeof capabilitiesYaml === "object" && !Array.isArray(capabilitiesYaml));
    assert.ok(capabilitiesYamlPretty && typeof capabilitiesYamlPretty === "object" && !Array.isArray(capabilitiesYamlPretty));
    assert.ok(kubeYaml && typeof kubeYaml === "object" && !Array.isArray(kubeYaml));
    assert.ok(kubeYamlPretty && typeof kubeYamlPretty === "object" && !Array.isArray(kubeYamlPretty));
    assert.ok(helmYaml && typeof helmYaml === "object" && !Array.isArray(helmYaml));
    assert.ok(helmYamlPretty && typeof helmYamlPretty === "object" && !Array.isArray(helmYamlPretty));
    assert.deepEqual(Object.keys(capabilitiesYaml), ["APIVersions", "HelmVersion", "KubeVersion"]);
    assert.deepEqual(Object.keys(capabilitiesYamlPretty), ["kubeversion", "apiversions", "helmversion"]);
    const prettyCapabilities = capabilitiesYamlPretty as Record<string, unknown>;
    assert.deepEqual(Object.keys(prettyCapabilities.kubeversion as Record<string, unknown>), ["version", "major", "minor"]);
    assert.deepEqual(Object.keys(prettyCapabilities.helmversion as Record<string, unknown>), ["version", "gitcommit", "gittreestate", "goversion", "kubeclientversion"]);
    assert.deepEqual(Object.keys(kubeYaml), ["Major", "Minor", "Version"]);
    assert.deepEqual(Object.keys(kubeYamlPretty), ["version", "major", "minor"]);
    assert.deepEqual(Object.keys(helmYaml), ["git_commit", "git_tree_state", "go_version", "kube_client_version", "version"]);
    assert.deepEqual(Object.keys(helmYamlPretty), ["version", "gitcommit", "gittreestate", "goversion", "kubeclientversion"]);
    assert.deepEqual(kubeYamlPretty, { version: "v1.37.0", major: "1", minor: "37" });
    assert.deepEqual(helmYamlPretty, {
      version: "v4.3.3",
      gitcommit: "cd79a8946f4c14b5c153fe988f14d0b2fe32f11c",
      gittreestate: "clean",
      goversion: "go1.27.4",
      kubeclientversion: "v1.37",
    });

    const capabilities = JSON.parse(String(data.capabilities)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(capabilities), ["KubeVersion", "APIVersions", "HelmVersion"]);
    assert.deepEqual(Object.keys(capabilities.KubeVersion as object), ["Version", "Major", "Minor"]);
    assert.deepEqual(Object.keys(capabilities.HelmVersion as object), ["version", "git_commit", "git_tree_state", "go_version", "kube_client_version"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("renders chart file glob results, config maps, secrets, and lines like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-files-"));
  try {
    await mkdir(path.join(directory, "templates"), { recursive: true });
    await mkdir(path.join(directory, "config", "nested"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "root.txt"), "root-file\n");
    await writeFile(path.join(directory, "config", "a.txt"), "alpha\n");
    await writeFile(path.join(directory, "config", "__proto__"), "prototype\n");
    await writeFile(path.join(directory, "config", "nested", "b.txt"), "beta\n");
    await writeFile(path.join(directory, "templates", "files.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: files\ndata:\n  config: |-\n{{ .Files.Glob \"**/*.txt\" | toYaml | indent 4 }}\n  asConfig: |-\n{{ (.Files.Glob \"config/**\").AsConfig | indent 4 }}\n  asSecrets: |-\n{{ (.Files.Glob \"config/**\").AsSecrets | indent 4 }}\n  rootLines: {{ .Files.Lines \"root.txt\" | toJson }}\n");

    const chart = await loadChart(directory);
    assert.equal((await renderChart(chart)).get("sample/templates/files.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: files\ndata:\n  config: |-\n    config/a.txt: YWxwaGEK\n    config/nested/b.txt: YmV0YQo=\n  asConfig: |-\n    __proto__: |\n      prototype\n    a.txt: |\n      alpha\n    b.txt: |\n      beta\n  asSecrets: |-\n    __proto__: cHJvdG90eXBlCg==\n    a.txt: YWxwaGEK\n    b.txt: YmV0YQo=\n  rootLines: [\"root-file\"]\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
