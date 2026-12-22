import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { loadChart } from "../src/chart.js";
import { formatRenderedChart, renderChart } from "../src/render.js";
import { stringifyHelmYaml, TemplateEngine } from "../src/template-engine.js";

test("matches the Helm 4.3.3 rendered manifest", async () => {
  const fixture = path.resolve("test/fixtures/helm-v4.3.3");
  const chart = await loadChart(path.join(fixture, "compat"));
  const rendered = await renderChart(chart, { name: "demo", namespace: "demo", kubeVersion: "1.28.4" });
  assert.equal(formatRenderedChart(rendered), await readFile(path.join(fixture, "expected.yaml"), "utf8"));
});

test("supports Go time and semantic version methods", async () => {
  const engine = new TemplateEngine();
  engine.add("methods", '{{ (toDate "2006-01-02T15:04:05Z" "2024-03-05T06:07:08Z").Year }}|{{ (toDate "2006-01-02T15:04:05Z" "2024-03-05T06:07:08Z").Format "2006-01-02" }}|{{ (semver "v1.2").Compare (semver "1.3.0") }}|{{ (semver "v1.2.0-alpha.1+build.4").Prerelease }}|{{ toJson (semver "v1.2") }}');
  const expected = '2024|2024-03-05|-1|alpha.1|"1.2.0"';
  assert.equal(engine.render("methods", {}), expected);
  assert.equal(await engine.renderAsync("methods", {}), expected);
  engine.add("large-range", '{{ range 100001 }}{{ if eq . 2 }}{{ break }}{{ end }}{{ . }}{{ end }}');
  assert.equal(engine.render("large-range", {}), "01");
  engine.add("url", '{{ (urlParse "https://User:p%40ss@EXAMPLE.COM:443/path?q=1").host }}|{{ (urlParse "https://User:p%40ss@EXAMPLE.COM:443/path?q=1").hostname }}');
  assert.equal(engine.render("url", {}), "EXAMPLE.COM:443|EXAMPLE.COM");
});

test("matches Helm's YAML scalar formatting", () => {
  assert.equal(stringifyHelmYaml("a\nb"), "|-\n  a\n  b");
  assert.equal(stringifyHelmYaml("  a\nb"), "|2-\n    a\n  b");
  assert.equal(stringifyHelmYaml("\na"), "|2-\n\n  a");
  assert.equal(stringifyHelmYaml("\n"), "|2+\n");
  assert.equal(stringifyHelmYaml("\n\n"), "|2+\n\n");
  assert.equal(stringifyHelmYaml("first\n# comment\n- item\n"), "|\n  first\n  # comment\n  - item");
  assert.equal(stringifyHelmYaml(" \na"), '" \\na"');
  assert.equal(stringifyHelmYaml("a\nb  \n"), '"a\\nb  \\n"');
  assert.equal(stringifyHelmYaml("trailing "), "'trailing '");
  assert.equal(stringifyHelmYaml(" leading"), "' leading'");
  assert.equal(stringifyHelmYaml("a\tb"), '"a\\tb"');
  assert.equal(stringifyHelmYaml("x\u000eY"), '"x\\x0EY"');
  assert.equal(stringifyHelmYaml("a\t\\x0a"), '"a\\t\\\\x0a"');
  assert.equal(stringifyHelmYaml("a' "), "'a'' '");
  assert.equal(stringifyHelmYaml("\u0085start"), "' start'");
  assert.equal(stringifyHelmYaml("a\u0085\u0085b"), "|-\n  a\n  b");
  assert.equal(stringifyHelmYaml("x\u2028y"), "'x\u2028  y'");
  assert.equal(stringifyHelmYaml("x\u2028 y"), '"x\\L y"');
  assert.equal(stringifyHelmYaml("\uFEFFstart"), '"\\uFEFF\\x73\\x74\\x61\\x72\\x74"');
  assert.equal(stringifyHelmYaml("x\uFEFFy"), '"x\\uFEFFy"');
  assert.equal(stringifyHelmYaml("x\u{1fffe}y"), '"x\\U0001FFFEy"');
  assert.equal(stringifyHelmYaml("x\u007fy", false, false), "");
  assert.equal(stringifyHelmYaml("\uFFFE", false, false), "");
  assert.throws(() => stringifyHelmYaml("x\u0080y"), /yaml: control characters are not allowed/u);
  assert.equal(stringifyHelmYaml("a: b's"), "'a: b''s'");
  assert.equal(stringifyHelmYaml("[x]:$1"), "'[x]:$1'");
  assert.equal(stringifyHelmYaml("yes"), '"yes"');
});
