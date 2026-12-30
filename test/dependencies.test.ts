import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { formatChartDependencyList, listChartDependencies } from "../src/charts/dependencies.js";
import { packageChart } from "../src/charts/package.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("lists unpacked and missing dependencies and reports undeclared charts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-dependencies-"));
  const chartPath = path.join(directory, "parent");
  try {
    await mkdir(path.join(chartPath, "charts", "local", "templates"), { recursive: true });
    await mkdir(path.join(chartPath, "charts", "extra"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: local\n    version: ^1.0.0\n    repository: file://../local\n  - name: missing\n    version: 2.0.0\n    repository: https://charts.example.test\n");
    await writeFile(path.join(chartPath, "charts", "local", "Chart.yaml"), "apiVersion: v2\nname: local\nversion: 1.2.0\n");
    await writeFile(path.join(chartPath, "charts", "extra", "Chart.yaml"), "apiVersion: v2\nname: extra\nversion: 1.0.0\n");

    const listing = await listChartDependencies(chartPath);
    assert.deepEqual(listing.rows, [
      { name: "local", version: "^1.0.0", repository: "file://../local", status: "unpacked" },
      { name: "missing", version: "2.0.0", repository: "https://charts.example.test", status: "missing" },
    ]);
    assert.equal(listing.hasDependencies, true);
    assert.deepEqual(listing.warnings, [`WARNING: ${JSON.stringify(path.join(chartPath, "charts", "extra"))} is not in Chart.yaml.\n`]);

    const result = spawnSync(process.execPath, [cliPath, "dependency", "list", chartPath], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `NAME   \tVERSION\tREPOSITORY                 \tSTATUS  \nlocal  \t^1.0.0 \tfile://../local            \tunpacked\nmissing\t2.0.0  \thttps://charts.example.test\tmissing \n\nWARNING: ${JSON.stringify(path.join(chartPath, "charts", "extra"))} is not in Chart.yaml.\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports packaged dependencies and preserves the no-dependencies warning", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-dependencies-archive-"));
  const childPath = path.join(directory, "child");
  const parentPath = path.join(directory, "parent");
  try {
    await mkdir(childPath);
    await writeFile(path.join(childPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    const childArchive = await packageChart(childPath, { destination: path.join(directory, "packages") });
    await mkdir(path.join(parentPath, "charts"), { recursive: true });
    await writeFile(path.join(parentPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n    repository: https://charts.example.test\n");
    await writeFile(path.join(parentPath, "charts", path.basename(childArchive)), await readFile(childArchive));

    const listing = await listChartDependencies(parentPath);
    assert.deepEqual(listing.rows, [{ name: "child", version: "1.0.0", repository: "https://charts.example.test", status: "ok" }]);
    assert.equal(listing.hasDependencies, true);
    assert.equal(formatChartDependencyList(parentPath, listing), "NAME \tVERSION\tREPOSITORY                 \tSTATUS\nchild\t1.0.0  \thttps://charts.example.test\tok    \n\n");

    const noDependenciesPath = path.join(directory, "no-dependencies");
    await mkdir(noDependenciesPath);
    await writeFile(path.join(noDependenciesPath, "Chart.yaml"), "apiVersion: v2\nname: plain\nversion: 1.0.0\n");
    const noDependencies = await listChartDependencies(noDependenciesPath);
    assert.equal(noDependencies.hasDependencies, false);
    assert.equal(formatChartDependencyList(noDependenciesPath, noDependencies), `WARNING: no dependencies at ${path.join(noDependenciesPath, "charts")}\n`);

    const explicitEmptyPath = path.join(directory, "empty-dependencies");
    await mkdir(explicitEmptyPath);
    await writeFile(path.join(explicitEmptyPath, "Chart.yaml"), "apiVersion: v2\nname: empty\nversion: 1.0.0\ndependencies: []\n");
    const explicitEmpty = await listChartDependencies(explicitEmptyPath);
    assert.equal(formatChartDependencyList(explicitEmptyPath, explicitEmpty), "NAME\tVERSION\tREPOSITORY\tSTATUS\n\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("supports dependency command aliases and bounded column widths", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-dependencies-width-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: a-long-dependency-name\n    version: 1.0.0\n    repository: https://charts.example.test\n");
    const result = spawnSync(process.execPath, [cliPath, "dep", "ls", directory, "--max-col-width=8"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, "NAME    \tVERSION\tREPOS...\tSTATUS \na-lon...\t1.0.0  \thttps...\tmissing\n\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports missing chart paths with Helm-style stat errors", async () => {
  const missingPath = path.join(os.tmpdir(), `helm-typescript-missing-${process.pid}-${Date.now()}`);
  const result = spawnSync(process.execPath, [cliPath, "dependency", "list", missingPath], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `Error: stat ${missingPath}: no such file or directory\n`);
});
