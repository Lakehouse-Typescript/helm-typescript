import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { loadChart } from "../src/chart.js";
import { formatRenderedChart, renderChart } from "../src/render.js";
import { TemplateEngine } from "../src/template-engine.js";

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
