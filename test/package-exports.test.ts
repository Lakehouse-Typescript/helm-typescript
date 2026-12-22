import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import {
  HelmOperationError,
  loadChart,
  renderChart,
  renderNameTemplate,
  renderNameTemplateAsync,
  type HelmReleaseOperation,
} from "helm-typescript";
import { TemplateExecutionError } from "helm-typescript/errors";

test("public SDK and errors entry points resolve", () => {
  const operation: HelmReleaseOperation = "install";
  const operationError = new HelmOperationError(operation, new Error("release failed"));

  assert.equal(typeof loadChart, "function");
  assert.equal(typeof renderChart, "function");
  assert.equal(typeof renderNameTemplate, "function");
  assert.equal(typeof renderNameTemplateAsync, "function");
  assert.equal(operationError.name, "HelmOperationError");
  assert.equal(operationError.operation, "install");
  assert.equal(operationError.message, "release failed");

  const error = new TemplateExecutionError("chart/templates/deployment.yaml", 4, 8, "include", "template failed");

  assert.equal(error.name, "TemplateExecutionError");
  assert.equal(error.templateName, "chart/templates/deployment.yaml");
  assert.equal(error.line, 4);
  assert.equal(error.column, 8);
  assert.equal(error.operation, "include");
  assert.equal(error.detail, "template failed");
});

test("published package includes documentation linked from README", async () => {
  const packageManifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { readonly files?: readonly string[] };
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const documentationPaths = [...readme.matchAll(/\]\((docs\/[^)#]+)\)/gu)]
    .map((match) => match[1])
    .filter((filePath): filePath is string => filePath !== undefined);

  assert.ok(packageManifest.files?.includes("docs"));
  assert.ok(documentationPaths.length > 0);
  for (const filePath of documentationPaths) await readFile(new URL(`../../${filePath}`, import.meta.url));
});

test("published package includes the TypeScript sources referenced by source maps", async () => {
  const packageManifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { readonly files?: readonly string[] };
  const buildDirectory = new URL("../../dist/src/", import.meta.url);
  const sourceMapNames = (await readdir(buildDirectory)).filter((fileName) => fileName.endsWith(".js.map"));

  assert.ok(packageManifest.files?.includes("src/**/*.ts"));
  assert.ok(sourceMapNames.length > 0);
  for (const sourceMapName of sourceMapNames) {
    const sourceMapUrl = new URL(sourceMapName, buildDirectory);
    const sourceMap = JSON.parse(await readFile(sourceMapUrl, "utf8")) as { readonly sources?: readonly string[] };
    assert.ok(sourceMap.sources?.length, sourceMapName);
    for (const source of sourceMap.sources ?? []) await readFile(new URL(source, sourceMapUrl));
  }
});

test("published package includes the Helm gzip runtime and Go license", async () => {
  const packageManifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { readonly files?: readonly string[] };

  assert.ok(packageManifest.files?.includes("dist/src"));
  assert.ok(packageManifest.files?.includes("LICENSES"));
  await readFile(new URL("../../dist/src/helm-gzip/helm-gzip.wasm", import.meta.url));
  await readFile(new URL("../../dist/src/helm-gzip/wasm_exec.cjs", import.meta.url));
  await readFile(new URL("../../LICENSES/Go.txt", import.meta.url));
});
