import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./isolated-home.js";
import { formatLintResult, lintChart } from "../src/charts/lint.js";
import { validateChartSchemas, validateSingleSchema } from "../src/schema/schema.js";
import { loadChart } from "../src/charts/chart.js";

async function withChart(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-lint-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.yaml"), "replicaCount: 2\n");
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample-config\n");
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("lints a valid chart and formats Helm-style findings and summary", async () => {
  await withChart(async (directory) => {
    const result = await lintChart(directory);
    assert.equal(result.totalChartsLinted, 1);
    assert.equal(result.totalChartsFailed, 0);
    assert.deepEqual(result.messages, [{ severity: "INFO", path: "Chart.yaml", message: "icon is recommended" }]);
    assert.equal(formatLintResult(result), `==> Linting ${directory}\n[INFO] Chart.yaml: icon is recommended\n\n1 chart(s) linted, 0 chart(s) failed\n`);
  });
});

test("lints Helm-coercible versions while reporting strict SemVer type and format findings", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2\n");
    const result = await lintChart(directory);
    assert.deepEqual(result.messages.map((message) => [message.severity, message.path, message.message]), [
      ["ERROR", "Chart.yaml", "version should be of type string but it's of type float64"],
      ["INFO", "Chart.yaml", "icon is recommended"],
      ["WARNING", "Chart.yaml", "version '1.2' is not a valid SemVerV2"],
    ]);
    assert.equal(result.totalChartsFailed, 1);
  });
});

test("formats failed lint findings with Helm's separating blank line", () => {
  assert.equal(formatLintResult({
    chartPath: "./broken",
    messages: [{ severity: "ERROR", path: "Chart.yaml", message: "invalid metadata" }],
    totalChartsLinted: 1,
    totalChartsFailed: 1,
  }), `==> Linting ./broken\n[ERROR] Chart.yaml: invalid metadata\n\n`);
});

test("lints dependent charts separately when requested", async () => {
  await withChart(async (directory) => {
    const dependencyPath = path.join(directory, "charts", "dependent");
    await mkdir(path.join(dependencyPath, "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndependencies:\n  - name: dependent\n    version: 1.0.0\n");
    await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: dependent\nversion: 1.0.0\n");
    await writeFile(path.join(dependencyPath, "values.yaml"), "{}\n");
    await writeFile(path.join(dependencyPath, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: dependent-config\n");

    const result = await lintChart(directory, { withSubcharts: true });
    assert.equal(result.totalChartsLinted, 2);
    assert.equal(result.totalChartsFailed, 0);
    assert.deepEqual(result.chartReports?.map((report) => report.chartPath), [directory, dependencyPath]);
    assert.equal(formatLintResult(result, { quiet: true }), "");
  });
});

test("quiet lint prints only charts with warnings or errors", async () => {
  await withChart(async (directory) => {
    const dependencyPath = path.join(directory, "charts", "dependent");
    await mkdir(dependencyPath, { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndependencies:\n  - name: dependent\n    version: 1.0.0\n");
    await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: dependent\nversion: 1.0.0\n");
    await writeFile(path.join(dependencyPath, "values.yaml"), "{}\n");

    const result = await lintChart(directory, { withSubcharts: true });
    assert.equal(formatLintResult(result, { quiet: true }), `==> Linting ${dependencyPath}\n[WARNING] templates/: directory does not exist\n\n2 chart(s) linted, 0 chart(s) failed\n`);
  });
});

test("reports missing Chart.yaml API versions with Helm's required-field wording", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "Chart.yaml"), "name: sample\nversion: 1.2.3\n");
    const result = await lintChart(directory);
    assert.ok(result.messages.some((message) =>
      message.path === "Chart.yaml" && message.message === "apiVersion is required. The value must be either \"v1\" or \"v2\""));
  });
});

test("checks Kubernetes API deprecations against the configured version", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: policy/v1beta1\nkind: PodDisruptionBudget\nmetadata:\n  name: sample\nspec:\n  minAvailable: 1\n  selector:\n    matchLabels:\n      app: sample\n");

    const beforeDeprecation = await lintChart(directory, { kubeVersion: "1.20.0" });
    assert.ok(!beforeDeprecation.messages.some((message) => message.message.includes("is deprecated")));

    const afterDeprecation = await lintChart(directory, { kubeVersion: "1.21.0" });
    assert.ok(afterDeprecation.messages.some((message) =>
      message.message === "policy/v1beta1 PodDisruptionBudget is deprecated in v1.21+, unavailable in v1.25+; use policy/v1 PodDisruptionBudget"));
  });
});

test("validates values schemas and makes warnings fail in strict mode", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "values.schema.json"), JSON.stringify({
      type: "object",
      properties: { replicaCount: { type: "integer", minimum: 1 } },
      required: ["image"],
    }));

    const result = await lintChart(directory);
    assert.equal(result.totalChartsFailed, 1);
    assert.match(result.messages.find((message) => message.path === "values.yaml")?.message ?? "", /missing property 'image'/i);

    await rm(path.join(directory, "values.schema.json"));
    await writeFile(path.join(directory, "templates", "config.yaml"), "  apiVersion: v1\n  kind: ConfigMap\n  metadata:\n    name: sample-config\n");
    const strict = await lintChart(directory, { strict: true });
    assert.equal(strict.totalChartsFailed, 1);
    assert.ok(strict.messages.some((message) => message.severity === "WARNING"));
  });
});

test("rejects external schema references without network access and resolves local references", async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ type: "object" }));
  });
  const endpoint = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("schema test server did not bind"));
      else resolve(`http://127.0.0.1:${address.port}/schema.json`);
    });
  });

  try {
    const external = validateSingleSchema(Buffer.from(JSON.stringify({ $ref: endpoint })), {});
    assert.ok("error" in external);
    assert.equal(external.errorType, "external");
    assert.equal(external.error, `failing loading ${JSON.stringify(endpoint)}: external schema $ref resolution is not supported: ${endpoint}`);
    assert.equal(requests, 0);

    const local = validateSingleSchema(Buffer.from(JSON.stringify({
      definitions: { chartName: { type: "string", minLength: 1 } },
      type: "object",
      properties: { name: { $ref: "#/definitions/chartName" } },
    })), { name: "sample" });
    assert.deepEqual(local, { errors: [] });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("matches Helm schema errors and unresolved URN behavior", async () => {
  await withChart(async (directory) => {
    const externalReference = "file:///etc/passwd";
    await writeFile(path.join(directory, "values.schema.json"), JSON.stringify({ $ref: externalReference }));
    const chart = await loadChart(directory);
    assert.equal(
      validateChartSchemas(chart, chart.values),
      `values don't meet the specifications of the schema(s) in the following chart(s):\nsample:\nfailing loading \"${externalReference}\": external schema $ref resolution is not supported: ${externalReference}`,
    );

    const warnings: string[] = [];
    const urnResult = validateSingleSchema(Buffer.from(JSON.stringify({
      type: "object",
      properties: { value: { $ref: "urn:example:shared-schema", type: "string" } },
    })), { value: 2 }, { onWarning: (message) => warnings.push(message) });
    assert.deepEqual(urnResult, { errors: ["- at '/value': got number, want string"] });
    assert.deepEqual(warnings, ['level=WARN msg="unresolved URN reference ignored; using permissive schema" urn=urn:example:shared-schema\n']);
  });
});

test("lint formats unsupported external schema references with Helm wording", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "values.schema.json"), JSON.stringify({ $ref: "file:///etc/passwd" }));
    const result = await lintChart(directory);
    assert.equal(result.totalChartsFailed, 1);
    const schemaError = result.messages.find((message) => message.path === "templates/");
    assert.equal(schemaError?.message, `values don't meet the specifications of the schema(s) in the following chart(s):\nsample:\nfailing loading \"file:///etc/passwd\": external schema $ref resolution is not supported: file:///etc/passwd`);
  });
});

test("reports invalid template extensions, YAML, workload selectors, and CRDs", async () => {
  await withChart(async (directory) => {
    await writeFile(path.join(directory, "templates", "invalid.gotmpl"), "text\n");
    await writeFile(path.join(directory, "templates", "broken.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata: [\n");
    await writeFile(path.join(directory, "templates", "deployment.yaml"), "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: sample\nspec: {}\n");
    await mkdir(path.join(directory, "crds"));
    await writeFile(path.join(directory, "crds", "bad.yaml"), "apiVersion: v1\nkind: ConfigMap\n");

    const result = await lintChart(directory);
    assert.equal(result.totalChartsFailed, 1);
    assert.ok(result.messages.some((message) => message.path === "templates/broken.yaml" && /unable to parse YAML/u.test(message.message)));
    // Like Helm, lint stops at the first template with broken YAML.
    assert.equal(result.messages.some((message) => message.path === "templates/deployment.yaml"), false);
    await rm(path.join(directory, "templates", "broken.yaml"));
    const { messages } = await lintChart(directory);
    assert.ok(messages.some((message) => message.path === "templates/invalid.gotmpl" && /file extension '\.gotmpl' not valid/u.test(message.message)));
    assert.ok(messages.some((message) => message.path === "templates/deployment.yaml" && /must contain matchLabels/u.test(message.message)));
    assert.ok(result.messages.some((message) => message.path === "crds/bad.yaml" && /CustomResourceDefinition/u.test(message.message)));
  });
});
