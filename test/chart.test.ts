import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./isolated-home.js";
import { loadChart, validateChartMetadata, type ChartMetadata } from "../src/charts/chart.js";
import { createHelmTarball } from "../src/charts/package.js";

async function withChart(run: (directory: string) => Promise<void>): Promise<void> {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-"));
  try {
    await writeFile(path.join(temporaryDirectory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(temporaryDirectory, "values.yaml"), "replicas: 1\nimage:\n  tag: stable\n");
    await mkdir(path.join(temporaryDirectory, "templates"));
    await writeFile(path.join(temporaryDirectory, "templates", "deployment.yaml"), "kind: Deployment\n");
    await run(temporaryDirectory);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test("loads chart metadata, default values, templates, and supporting files", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "README.md"), "Sample chart\n");
    await writeFile(path.join(directory, "templates", ".hidden"), "ignored\n");

    const chart = await loadChart(directory);

    assert.equal(chart.metadata.name, "sample");
    assert.equal(chart.metadata.apiVersion, "v2");
    assert.deepEqual(chart.values, { replicas: 1, image: { tag: "stable" } });
    assert.deepEqual(chart.templates.map((file) => file.name), ["templates/deployment.yaml"]);
    assert.deepEqual(chart.files.map((file) => file.name), ["README.md"]);
    assert.equal(chart.raw.has("templates/.hidden"), false);
  });
});

test("limits nested chart archives to 30 dependency levels", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-chart-depth-"));
  try {
    const entry = (name: string, data: Buffer) => ({ name, data, modTime: new Date("2024-01-01T00:00:00Z") });
    const makeNestedArchive = (depth: number): Buffer => {
      let archive = createHelmTarball([entry("chart/Chart.yaml", Buffer.from("apiVersion: v2\nname: level0\nversion: 1.0.0\n"))]);
      for (let index = 1; index <= depth; index += 1) {
        archive = createHelmTarball([
          entry(`chart${index}/Chart.yaml`, Buffer.from(`apiVersion: v2\nname: level${index}\nversion: 1.0.0\n`)),
          entry(`chart${index}/charts/child.tgz`, archive),
        ]);
      }
      return archive;
    };

    const allowedPath = path.join(directory, "allowed.tgz");
    const rejectedPath = path.join(directory, "rejected.tgz");
    await writeFile(allowedPath, makeNestedArchive(30));
    await writeFile(rejectedPath, makeNestedArchive(31));
    let depth = 0;
    let chart = await loadChart(allowedPath);
    while (chart.dependencies[0]) {
      depth += 1;
      chart = chart.dependencies[0];
    }
    assert.equal(depth, 30);
    await assert.rejects(loadChart(rejectedPath), /chart dependency depth exceeds the maximum of 30/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects non-finite chart values that Helm cannot convert to JSON", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "values.yaml"), "number: .nan\n");
    await assert.rejects(
      loadChart(directory),
      /cannot load values\.yaml: cannot unmarshal yaml document: error converting YAML to JSON: json: unsupported value: NaN/u,
    );

    await writeFile(path.join(directory, "values.yaml"), "number: -.inf\n");
    await assert.rejects(
      loadChart(directory),
      /cannot load values\.yaml: cannot unmarshal yaml document: error converting YAML to JSON: json: unsupported value: -Inf/u,
    );
  });
});

test("preserves nanosecond file modification times from local charts", async () => {
  await withChart(async (directory) => {
    const chartStat = await stat(path.join(directory, "Chart.yaml"), { bigint: true });
    const templateStat = await stat(path.join(directory, "templates", "deployment.yaml"), { bigint: true });
    const chart = await loadChart(directory);

    assert.equal(chart.rawModTimesNanoseconds?.get("Chart.yaml"), chartStat.mtimeNs);
    assert.equal(chart.templates[0]?.modTimeNanoseconds, templateStat.mtimeNs);
  });
});

test("accepts BOM-prefixed YAML and defaults an absent apiVersion to v1", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.yaml"), "\uFEFFname: sample\nversion: 1.2.3\n");
    const chart = await loadChart(directory);
    assert.equal(chart.metadata.apiVersion, "v1");
  });
});

test("accepts Helm-coercible chart versions and normalizes numeric YAML versions", async () => {
  validateChartMetadata({ apiVersion: "v2", name: "sample", version: "1.2" });
  validateChartMetadata({ apiVersion: "v2", name: "sample", version: "01.02.003" });
  validateChartMetadata({ apiVersion: "v2", name: "sample", version: "v1.2.3" });

  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2\n");
    const chart = await loadChart(directory);
    assert.equal(chart.metadata.version, "1.2");
  });

  assert.throws(() => validateChartMetadata({ apiVersion: "v2", name: "sample", version: "1.2.3-beta.01" }), /version/);
});

test("loads an empty values file as an empty mapping", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "values.yaml"), "\n");
    const chart = await loadChart(directory);
    assert.deepEqual(chart.values, {});
  });
});

test("loads legacy requirements.yaml dependency declarations", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v1\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "requirements.yaml"), "dependencies:\n  - name: child\n    version: 1.0.0\n");
    const chart = await loadChart(directory);
    assert.deepEqual(chart.metadata.dependencies, [{ name: "child", version: "1.0.0", repository: "", condition: "", enabled: false, alias: "" }]);
  });
});

test("loads chart lock data and applies legacy dependency file rules", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "requirements.yaml"), "dependencies:\n- name: legacy-child\n  version: 2.0.0\n");
    await writeFile(path.join(directory, "Chart.lock"), "generated: 2026-12-20T00:00:00Z\ndigest: sha256:locked\ndependencies:\n- name: locked-child\n  version: 1.2.3\n  repository: https://charts.example.test\n");
    const warnings: string[] = [];
    const chart = await loadChart(directory, { onWarning: (message) => warnings.push(message) });

    assert.equal(chart.metadata.dependencies?.[0]?.name, "legacy-child");
    assert.equal(chart.metadata.dependencies?.[0]?.repository, "");
    assert.equal(chart.lock?.digest, "sha256:locked");
    assert.equal(chart.lock?.dependencies[0]?.name, "locked-child");
    assert.equal(chart.files.some((file) => file.name === "Chart.lock"), false);
    assert.equal(chart.files.some((file) => file.name === "requirements.yaml"), false);
    assert.deepEqual(warnings, ['level=INFO msg="Warning: Dependencies are handled in Chart.yaml since apiVersion \\"v2\\". We recommend migrating dependencies to Chart.yaml."\n']);
  });

  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v1\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "requirements.yaml"), "dependencies:\n- name: legacy-child\n  version: 2.0.0\n");
    await writeFile(path.join(directory, "requirements.lock"), "digest: legacy-lock\ndependencies: []\n");
    const chart = await loadChart(directory);

    assert.equal(chart.lock?.digest, "legacy-lock");
    assert.deepEqual(chart.files.map((file) => file.name), ["requirements.lock", "requirements.yaml"]);
  });

  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.lock"), "dependencies: invalid\n");
    await assert.rejects(loadChart(directory), { message: "cannot load Chart.lock: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal string into Go struct field Lock.dependencies of type []*v2.Dependency" });
  });
});

test("applies .helmignore rules and rejects unsupported recursive glob syntax", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, ".helmignore"), "/README.md\ndocs/\n");
    await mkdir(path.join(directory, "docs"));
    await writeFile(path.join(directory, "docs", "guide.md"), "Guide\n");
    await mkdir(path.join(directory, "docs", "nested"));
    await writeFile(path.join(directory, "docs", "nested", "README.md"), "Nested guide\n");
    await writeFile(path.join(directory, "README.md"), "Root guide\n");
    const chart = await loadChart(directory);
    assert.equal(chart.raw.has("docs/guide.md"), false);
    assert.equal(chart.raw.has("docs/nested/README.md"), false);
    assert.equal(chart.raw.has("README.md"), false);

    await writeFile(path.join(directory, ".helmignore"), "**/private\n");
    await assert.rejects(loadChart(directory), /double-star/);
  });
});

test("follows chart symlinks while enforcing cycle and size limits", async () => {
  await withChart(async (directory) => {
    await symlink(path.join(directory, "Chart.yaml"), path.join(directory, "templates", "link.yaml"));
    const chart = await loadChart(directory, { onWarning: () => {} });
    assert.deepEqual(chart.raw.get("templates/link.yaml"), chart.raw.get("Chart.yaml"));
    await rm(path.join(directory, "templates", "link.yaml"));
    await symlink(directory, path.join(directory, "templates", "cycle"));
    await assert.rejects(loadChart(directory, { onWarning: () => {} }), /symbolic link cycle/);
    await rm(path.join(directory, "templates", "cycle"));
    await assert.rejects(loadChart(directory, { maxFiles: 1 }), /chart contains more than 1 files/);
    await assert.rejects(loadChart(directory, { maxBytes: 1 }), /chart exceeds maximum decompressed size of 1 bytes/);
  });
});

test("validates chart metadata versions, dependencies, and maintainer records", () => {
  validateChartMetadata({
    apiVersion: "v2",
    name: "sample",
    version: "1.2.3",
    dependencies: [{ name: "database", version: ">=1.0.0", alias: "db" }],
    maintainers: [{ name: "Team" }],
  });

  validateChartMetadata({
    apiVersion: "v2",
    name: "sample",
    version: "1.2.3",
    dependencies: [{ name: "database", version: "^1.0.0", alias: "" }],
  });

  validateChartMetadata({ apiVersion: "v9", name: "sample", version: "1.2.3" });
  assert.throws(() => validateChartMetadata({ apiVersion: "", name: "sample", version: "1.2.3" }), /apiVersion/);
  assert.throws(() => validateChartMetadata({ apiVersion: "v2", name: "../sample", version: "1.2.3" }), /invalid/);
  assert.throws(() => validateChartMetadata({ apiVersion: "v2", name: "sample", version: "latest" }), /version/);
  assert.throws(
    () => validateChartMetadata({ apiVersion: "v2", name: "sample", version: "1.2.3", type: "plugin" } as unknown as ChartMetadata),
    /type/,
  );
  assert.throws(() => validateChartMetadata({
    apiVersion: "v2",
    name: "sample",
    version: "1.2.3",
    dependencies: [{ name: "db", version: "1.0.0" }, { name: "other", version: "1.0.0", alias: "db" }],
  }), /more than one dependency/);
  assert.throws(() => validateChartMetadata({
    apiVersion: "v2",
    name: "sample",
    version: "1.2.3",
    maintainers: [null as never],
  }), /maintainers/);
});

test("normalizes Helm metadata strings and validates typed metadata fields", () => {
  const metadata: ChartMetadata = {
    apiVersion: "v2",
    name: "sa\u200B mple",
    version: "1.2.3",
    description: "one\u00A0two\u0001",
    sources: ["https://example.test/so\u200Burce"],
    keywords: ["sample\u200Bkey"],
    maintainers: [{ name: "Helm\u200B Team", email: "team\u200B@example.test" }],
    dependencies: [{ name: "child\u200B", version: "1.0.0\u200B", repository: "repo\u200B", tags: ["group\u200B"] }],
  };

  validateChartMetadata(metadata);

  assert.equal(metadata.name, "sa mple");
  assert.equal(metadata.description, "one two");
  assert.deepEqual(metadata.sources, ["https://example.test/source"]);
  assert.deepEqual(metadata.keywords, ["samplekey"]);
  assert.deepEqual(metadata.maintainers, [{ name: "Helm Team", email: "team@example.test" }]);
  assert.deepEqual(metadata.dependencies, [{ name: "child", version: "1.0.0", repository: "repo", tags: ["group"] }]);
  assert.throws(() => validateChartMetadata({
    apiVersion: "v2",
    name: "sample",
    version: "1.2.3",
    deprecated: "no",
  } as unknown as ChartMetadata), /deprecated must be a boolean/u);
});

test("requires a chart directory with a Chart.yaml mapping", async () => {
  await withChart(async (directory) => {
    const valuesPath = path.join(directory, "values.yaml");
    await assert.rejects(loadChart(valuesPath), { message: `file '${valuesPath}' seems to be a YAML file, but expected a gzipped archive` });
    await writeFile(path.join(directory, "Chart.yaml"), "- invalid\n");
    await assert.rejects(loadChart(directory), { message: "cannot load Chart.yaml: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal array into Go value of type loader.chartBase" });
  });
});

test("reports a missing Chart.yaml with Helm's directory loader error", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-chart-missing-metadata-"));
  const chartMetadataPath = path.join(directory, "Chart.yaml");
  try {
    await assert.rejects(
      loadChart(directory),
      (error: unknown) => error instanceof Error && error.message ===
        `unable to detect chart at ${chartMetadataPath}: open ${chartMetadataPath}: no such file or directory`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
