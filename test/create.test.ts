import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import "./isolated-home.js";
import { createChart } from "../src/charts/create.js";
import { loadChart } from "../src/charts/chart.js";
import { createHelmTarball } from "../src/charts/package.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("creates the Helm v2 default scaffold and preserves user files", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-"));
  const chartPath = path.join(parent, "sample-chart");
  try {
    const createdPath = await createChart(chartPath);
    assert.equal(createdPath, chartPath);

    const chart = await loadChart(chartPath);
    assert.equal(chart.metadata.apiVersion, "v2");
    assert.equal(chart.metadata.name, "sample-chart");
    assert.equal(chart.metadata.appVersion, "1.16.0");
    assert.deepEqual((await readdir(path.join(chartPath, "templates"))).sort(), [
      "NOTES.txt",
      "_helpers.tpl",
      "deployment.yaml",
      "hpa.yaml",
      "httproute.yaml",
      "ingress.yaml",
      "service.yaml",
      "serviceaccount.yaml",
      "tests",
    ]);
    const deployment = await readFile(path.join(chartPath, "templates", "deployment.yaml"), "utf8");
    assert.match(deployment, /include "sample-chart\.fullname"/u);
    assert.doesNotMatch(deployment, /<CHARTNAME>/u);
    assert.match(await readFile(path.join(chartPath, "Chart.yaml"), "utf8"), /appVersion: "1\.16\.0"/u);
    assert.equal((await readdir(path.join(chartPath, "charts"))).length, 0);

    await writeFile(path.join(chartPath, "keep.txt"), "preserve me\n");
    const warnings: string[] = [];
    await createChart(chartPath, { onOverwrite: (absolutePath) => warnings.push(absolutePath) });
    assert.equal(await readFile(path.join(chartPath, "keep.txt"), "utf8"), "preserve me\n");
    assert.deepEqual(warnings, [
      path.join(chartPath, "Chart.yaml"),
      path.join(chartPath, "values.yaml"),
      path.join(chartPath, ".helmignore"),
      path.join(chartPath, "templates", "ingress.yaml"),
      path.join(chartPath, "templates", "httproute.yaml"),
      path.join(chartPath, "templates", "deployment.yaml"),
      path.join(chartPath, "templates", "service.yaml"),
      path.join(chartPath, "templates", "serviceaccount.yaml"),
      path.join(chartPath, "templates", "hpa.yaml"),
      path.join(chartPath, "templates", "NOTES.txt"),
      path.join(chartPath, "templates", "_helpers.tpl"),
      path.join(chartPath, "templates", "tests", "test-connection.yaml"),
    ]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("creates starter charts, replacing placeholders and preserving binary assets", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-starter-"));
  const starterPath = path.join(parent, "starter");
  const chartPath = path.join(parent, "new-chart");
  try {
    await mkdir(path.join(starterPath, "templates"), { recursive: true });
    await writeFile(path.join(starterPath, "Chart.yaml"), "apiVersion: v2\nname: starter\nversion: 1.0.0\n");
    await writeFile(path.join(starterPath, "values.yaml"), "# <CHARTNAME> defaults\nname: <CHARTNAME>\n");
    await writeFile(path.join(starterPath, "templates", "example.yaml"), "# <CHARTNAME>\nname: {{ .Values.name }}\n");
    const binaryAsset = Buffer.from([0, 1, 2, 255]);
    await writeFile(path.join(starterPath, "asset.bin"), binaryAsset);

    await createChart(chartPath, { starter: starterPath });
    assert.equal(await readFile(path.join(chartPath, "Chart.yaml"), "utf8"), "apiVersion: v2\nappVersion: 0.1.0\ndescription: A Helm chart for Kubernetes\nname: new-chart\ntype: application\nversion: 0.1.0\n");
    assert.equal(await readFile(path.join(chartPath, "values.yaml"), "utf8"), "# new-chart defaults\nname: new-chart\n");
    assert.equal(await readFile(path.join(chartPath, "templates", "example.yaml"), "utf8"), "# new-chart\nname: {{ .Values.name }}\n");
    assert.deepEqual(await readFile(path.join(chartPath, "asset.bin")), binaryAsset);
    await assert.rejects(readdir(path.join(chartPath, "charts")), { code: "ENOENT" });

    const nestedChartPath = path.join(parent, "new", "nested", "starter-chart");
    await createChart(nestedChartPath, { starter: starterPath });
    assert.equal(await readFile(path.join(nestedChartPath, "Chart.yaml"), "utf8"), "apiVersion: v2\nappVersion: 0.1.0\ndescription: A Helm chart for Kubernetes\nname: starter-chart\ntype: application\nversion: 0.1.0\n");
    assert.equal(await readFile(path.join(nestedChartPath, "templates", "example.yaml"), "utf8"), "# starter-chart\nname: {{ .Values.name }}\n");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("starter creation archives dependencies and follows Helm save behavior", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-save-starter-"));
  const starterPath = path.join(parent, "starter");
  const chartPath = path.join(parent, "created-chart");
  try {
    await mkdir(path.join(starterPath, "templates"), { recursive: true });
    await mkdir(path.join(starterPath, "charts", "dependency", "templates"), { recursive: true });
    await writeFile(path.join(starterPath, "Chart.yaml"), "apiVersion: v2\nname: starter\nversion: 1.0.0\n");
    await writeFile(path.join(starterPath, "Chart.lock"), "generated: 2024-01-01T00:00:00Z\ndigest: sha256:starter\ndependencies: []\n");
    await writeFile(path.join(starterPath, "values.yaml"), "name: <CHARTNAME>\n");
    await writeFile(path.join(starterPath, "values.schema.json"), "{\"type\":\"object\"}\n");
    await writeFile(path.join(starterPath, "README.md"), "# <CHARTNAME>\n");
    await writeFile(path.join(starterPath, "templates", "example.yaml"), "# <CHARTNAME>\n");
    await writeFile(path.join(starterPath, "charts", "dependency", "Chart.yaml"), "apiVersion: v2\nname: dependency\nversion: 1.2.3\n");
    await writeFile(path.join(starterPath, "charts", "dependency", "values.yaml"), "name: <CHARTNAME>\n");
    await writeFile(path.join(starterPath, "charts", "dependency", "templates", "example.yaml"), "# <CHARTNAME>\n");

    await createChart(chartPath, { starter: starterPath });

    assert.deepEqual(await readdir(path.join(chartPath, "charts")), ["dependency-1.2.3.tgz"]);
    await assert.rejects(readdir(path.join(chartPath, "charts", "dependency")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(chartPath, "Chart.lock")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(chartPath, "README.md"), "utf8"), "# <CHARTNAME>\n");
    assert.equal(await readFile(path.join(chartPath, "templates", "example.yaml"), "utf8"), "# created-chart\n");
    assert.equal(await readFile(path.join(chartPath, "values.yaml"), "utf8"), "name: created-chart\n");

    const dependency = await loadChart(path.join(chartPath, "charts", "dependency-1.2.3.tgz"));
    assert.equal(dependency.metadata.name, "dependency");
    assert.equal(dependency.values.name, "<CHARTNAME>");
    assert.equal(dependency.templates[0]?.data.toString("utf8"), "# <CHARTNAME>\n");

    const warnings: string[] = [];
    await createChart(chartPath, { starter: starterPath, onOverwrite: (absolutePath) => warnings.push(absolutePath) });
    assert.deepEqual(warnings, []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("v3 starter dependency archives retain Chart.lock", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-v3-starter-"));
  const starterPath = path.join(parent, "starter");
  const chartPath = path.join(parent, "created-chart");
  const previousGate = process.env.HELM_EXPERIMENTAL_CHART_V3;
  try {
    process.env.HELM_EXPERIMENTAL_CHART_V3 = "1";
    await mkdir(path.join(starterPath, "charts", "dependency"), { recursive: true });
    await writeFile(path.join(starterPath, "Chart.yaml"), "apiVersion: v3\nname: starter\nversion: 1.0.0\n");
    await writeFile(path.join(starterPath, "charts", "dependency", "Chart.yaml"), "apiVersion: v3\nname: dependency\nversion: 1.2.3\n");
    await writeFile(path.join(starterPath, "charts", "dependency", "Chart.lock"), "generated: 2024-02-01T00:00:00Z\ndigest: sha256:dependency\ndependencies: []\n");

    await createChart(chartPath, { starter: starterPath, chartApiVersion: "v3" });

    const dependency = await loadChart(path.join(chartPath, "charts", "dependency-1.2.3.tgz"));
    assert.equal(dependency.metadata.apiVersion, "v3");
    assert.equal(dependency.lock?.digest, "sha256:dependency");
  } finally {
    if (previousGate === undefined) delete process.env.HELM_EXPERIMENTAL_CHART_V3;
    else process.env.HELM_EXPERIMENTAL_CHART_V3 = previousGate;
    await rm(parent, { recursive: true, force: true });
  }
});

test("starter creation accepts packaged chart archives", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-starter-archive-"));
  const archivePath = path.join(parent, "starter-1.0.0.tgz");
  const chartPath = path.join(parent, "created-chart");
  const modTime = new Date("2024-01-01T00:00:00.000Z");
  try {
    const binaryAsset = Buffer.from([0, 1, 2, 255]);
    await writeFile(archivePath, createHelmTarball([
      { name: "starter/Chart.yaml", data: Buffer.from("apiVersion: v2\nname: starter\nversion: 1.0.0\n"), modTime },
      { name: "starter/values.yaml", data: Buffer.from("name: <CHARTNAME>\n"), modTime },
      { name: "starter/templates/example.yaml", data: Buffer.from("# <CHARTNAME>\n"), modTime },
      { name: "starter/asset.bin", data: binaryAsset, modTime },
    ]));

    await createChart(chartPath, { starter: archivePath });

    assert.equal(await readFile(path.join(chartPath, "values.yaml"), "utf8"), "name: created-chart\n");
    assert.equal(await readFile(path.join(chartPath, "templates", "example.yaml"), "utf8"), "# created-chart\n");
    assert.deepEqual(await readFile(path.join(chartPath, "asset.bin")), binaryAsset);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("create CLI supports starter lookup and the experimental v3 chart scaffold", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-cli-"));
  const dataHome = path.join(parent, "helm-data");
  const starterPath = path.join(dataHome, "starters", "basic");
  try {
    await mkdir(path.join(starterPath, "templates"), { recursive: true });
    await mkdir(path.join(parent, "out"));
    await writeFile(path.join(starterPath, "Chart.yaml"), "apiVersion: v2\nname: basic\nversion: 1.0.0\n");
    await writeFile(path.join(starterPath, "templates", "custom.yaml"), "# <CHARTNAME>\n");

    const starter = spawnSync(process.execPath, [cliPath, "create", path.join(parent, "out", "nested", "starter-result"), "--starter=basic"], {
      encoding: "utf8",
      env: { ...process.env, HELM_DATA_HOME: dataHome },
    });
    assert.equal(starter.status, 0);
    assert.equal(starter.stdout, `Creating ${path.join(parent, "out", "nested", "starter-result")}\n`);
    assert.equal(await readFile(path.join(parent, "out", "nested", "starter-result", "templates", "custom.yaml"), "utf8"), "# starter-result\n");

    const gated = spawnSync(process.execPath, [cliPath, "create", path.join(parent, "out", "v3-chart"), "--chart-api-version=v3"], {
      encoding: "utf8",
      env: { ...process.env, HELM_EXPERIMENTAL_CHART_V3: "" },
    });
    assert.equal(gated.status, 1);
    assert.match(gated.stderr, /HELM_EXPERIMENTAL_CHART_V3=1/u);

    const experimental = spawnSync(process.execPath, [cliPath, "create", path.join(parent, "out", "v3-chart"), "--chart-api-version=v3"], {
      encoding: "utf8",
      env: { ...process.env, HELM_EXPERIMENTAL_CHART_V3: "1" },
    });
    assert.equal(experimental.status, 0);
    assert.match(await readFile(path.join(parent, "out", "v3-chart", "Chart.yaml"), "utf8"), /^apiVersion: v3\n/u);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("create validates names and reports destination failures", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-errors-"));
  try {
    await assert.rejects(createChart(path.join(parent, "invalid name")), /chart name must match/u);
    const missingParent = path.join(parent, "missing");
    await assert.rejects(createChart(path.join(missingParent, "child")), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, `stat ${missingParent}: no such file or directory`);
      return true;
    });
    await writeFile(path.join(parent, "blocked"), "file\n");
    const blocked = spawnSync(process.execPath, [cliPath, "create", path.join(parent, "blocked", "child")], { encoding: "utf8" });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /no such directory/u);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("create reports missing flag values like Helm", () => {
  for (const [flag, description] of [["--starter", "--starter"], ["-p", "'p' in -p"], ["--chart-api-version", "--chart-api-version"]] as const) {
    const result = spawnSync(process.execPath, [cliPath, "create", flag], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `Error: flag needs an argument: ${description}\n`);
  }
});

test("create starter failures use Helm chart loader errors", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-create-starter-errors-"));
  try {
    const missingStarter = path.join(parent, "missing-starter");
    await assert.rejects(createChart(path.join(parent, "missing-chart"), { starter: missingStarter }), {
      message: `could not load ${missingStarter}: stat ${missingStarter}: no such file or directory`,
    });

    const starterWithoutChart = path.join(parent, "starter-without-chart");
    await mkdir(starterWithoutChart);
    await assert.rejects(createChart(path.join(parent, "no-chart-result"), { starter: starterWithoutChart }), {
      message: `could not load ${starterWithoutChart}: Chart.yaml file is missing`,
    });

    const starterWithInvalidValues = path.join(parent, "starter-with-invalid-values");
    await mkdir(starterWithInvalidValues);
    await writeFile(path.join(starterWithInvalidValues, "Chart.yaml"), "apiVersion: v2\nname: starter\nversion: 1.0.0\n");
    await writeFile(path.join(starterWithInvalidValues, "values.yaml"), "foo: [\n");
    await assert.rejects(createChart(path.join(parent, "invalid-values-result"), { starter: starterWithInvalidValues }), {
      message: `could not load ${starterWithInvalidValues}: cannot load values.yaml: cannot unmarshal yaml document: error converting YAML to JSON: yaml: line 1: did not find expected node content`,
    });

    await writeFile(path.join(starterWithInvalidValues, "values.yaml"), "foo: [bar\n");
    await assert.rejects(createChart(path.join(parent, "invalid-flow-values-result"), { starter: starterWithInvalidValues }), {
      message: `could not load ${starterWithInvalidValues}: cannot load values.yaml: cannot unmarshal yaml document: error converting YAML to JSON: yaml: line 1: did not find expected ',' or ']'`,
    });

    await writeFile(path.join(starterWithInvalidValues, "values.yaml"), "[]\n");
    await assert.rejects(createChart(path.join(parent, "non-mapping-values-result"), { starter: starterWithInvalidValues }), {
      message: `could not load ${starterWithInvalidValues}: cannot load values.yaml: cannot unmarshal yaml document: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal array into Go value of type map[string]interface {}`,
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
