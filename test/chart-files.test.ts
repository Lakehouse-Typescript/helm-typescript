import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./isolated-home.js";
import { createHelmTarball } from "../src/charts/package.js";
import { loadChart, loadChartFiles, renderChart, renderedResources } from "../src/render-api.js";

const metadata = "apiVersion: v2\nname: receipts\nversion: 1.0.0\n";

test("an in-memory Git tree renders like a chart directory, including ignored paths and subcharts", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-tree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = new Uint8Array([12, 0, 255, 18]);
  const files = new Map<string, string | Uint8Array>([
    ["templates/chart.yaml", `apiVersion: v1
kind: ConfigMap
metadata: { name: {{ .Release.Name }} }
data:
  id: {{ .Values.id | quote }}
  blob: {{ .Files.Get "a/blob" | b64enc | quote }}
`],
    ["values.yaml", "\uFEFFid: '9007199254740993'\n"],
    ["a.txt", "comes after the a directory"],
    ["charts/label/Chart.yaml", metadata.replace("receipts", "label")],
    ["charts/label/templates/labels.yaml", "apiVersion: v1\nkind: Service\nmetadata: { name: label }\n"],
    ["Chart.yaml", Buffer.from(metadata)],
    ["a/blob", bytes.subarray(1, 3)],
    ["docs/draft/example.md", "ignored"],
    ["templates/.hidden.yaml", "ignored"],
    ["templates/draft.bak", "ignored"],
    [".helmignore", "\uFEFFdocs/\n*.bak\n"],
  ]);
  for (const [name, data] of files) {
    const filename = path.join(root, name);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  }
  const disk = await loadChart(root);
  const total = [...files].reduce((n, [name, data]) => n + (disk.raw.has(name) ? Buffer.byteLength(data) : 0), 0);
  const memory = await loadChartFiles(files, { maxFiles: disk.raw.size, maxBytes: total });
  await assert.rejects(loadChartFiles(files, { maxBytes: total - 1 }), /maximum decompressed size/u);
  await assert.rejects(loadChartFiles(files, { maxFiles: disk.raw.size - 1 }), /more than/u);
  bytes.fill(1);
  assert.deepEqual([...memory.raw], [...disk.raw]);
  assert.deepEqual(memory.dependencies.map((d) => d.metadata.name), ["label"]);
  const options = { name: "sales" };
  const output = await renderChart(memory, options);
  assert.deepEqual([...output], [...await renderChart(disk, options)]);
  assert.deepEqual(renderedResources(output).map(({ object }) => object.kind), ["ConfigMap", "Service"]);
  assert.deepEqual(renderedResources(output)[0]?.object.data, { id: "9007199254740993", blob: "AP8=" });
});

test("chart files and expanded archives share one file and byte budget", async () => {
  const child = Buffer.from(metadata.replace("receipts", "child"));
  const archive = createHelmTarball([{ name: "child/Chart.yaml", data: child, modTime: new Date("2024-01-01T00:00:00Z") }]);
  const files = new Map<string, string | Uint8Array>([["Chart.yaml", metadata], ["charts/child.tgz", archive]]);
  const maxBytes = Buffer.byteLength(metadata) + archive.byteLength + child.byteLength;
  const chart = await loadChartFiles(files, { maxFiles: 3, maxBytes });
  assert.equal(chart.dependencies[0]?.metadata.name, "child");
  await assert.rejects(loadChartFiles(files, { maxFiles: 2 }), /more than 2|maximum number of files/u);
  await assert.rejects(loadChartFiles(files, { maxBytes: maxBytes - 1 }), /maximum decompressed size/u);
});

test("chart file paths describe a single tree and metadata follows directory rules", async () => {
  for (const name of ["", "/Chart.yaml", "C:/Chart.yaml", "a/../b", "./a", "a//b", "a\\b", "a\0b", "a/"]) {
    await assert.rejects(loadChartFiles(new Map([[name, ""]])), /chart-relative/u);
  }
  await assert.rejects(loadChartFiles(new Map([["Chart.yaml", metadata], ["a", ""], ["a/b", ""]])), /both a file and a directory/u);
  await assert.rejects(loadChartFiles(new Map()), /Chart.yaml file is missing/u);
  const future = new Map([["Chart.yaml", metadata.replace("v2", "v99")]]);
  await assert.rejects(loadChartFiles(future), /unsupported chart version/u);
  assert.equal((await loadChartFiles(future, { anyApiVersion: true })).metadata.apiVersion, "v99");
});
