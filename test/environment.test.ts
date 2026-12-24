import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("env prints sorted Helm settings and resolves XDG paths", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-env-home-"));
  const cacheRoot = path.join(home, "xdg-cache");
  const configRoot = path.join(home, "xdg-config");
  const dataRoot = path.join(home, "xdg-data");
  try {
    const result = spawnSync(process.execPath, [cliPath, "env"], {
      encoding: "utf8",
      env: cleanEnvironment({
        HOME: home,
        XDG_CACHE_HOME: cacheRoot,
        XDG_CONFIG_HOME: configRoot,
        XDG_DATA_HOME: dataRoot,
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trimEnd().split("\n");
    assert.deepEqual(lines.map((line) => line.slice(0, line.indexOf("="))), [...lines.map((line) => line.slice(0, line.indexOf("=")))].sort());
    assert.ok(lines.includes(`HELM_BIN="${cliPath}"`));
    assert.ok(lines.includes(`HELM_CACHE_HOME="${path.join(cacheRoot, "helm")}"`));
    assert.ok(lines.includes(`HELM_CONFIG_HOME="${path.join(configRoot, "helm")}"`));
    assert.ok(lines.includes(`HELM_DATA_HOME="${path.join(dataRoot, "helm")}"`));
    assert.ok(lines.includes(`HELM_REPOSITORY_CACHE="${path.join(cacheRoot, "helm", "repository")}"`));
    assert.ok(lines.includes(`HELM_REPOSITORY_CONFIG="${path.join(configRoot, "helm", "repositories.yaml")}"`));
    assert.ok(lines.includes(`HELM_CONTENT_CACHE="${path.join(cacheRoot, "helm", "content")}"`));
    assert.ok(lines.includes(`HELM_PLUGINS="${path.join(dataRoot, "helm", "plugins")}"`));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("env parses HELM_QPS with Go float32 syntax and rounding", () => {
  const cases = [
    ["0x1p2", "4.00\n"],
    ["1_000.0", "1000.00\n"],
    ["nan", "NaN\n"],
    ["+Infinity", "+Inf\n"],
    ["0.125", "0.12\n"],
    ["-1.125", "-1.12\n"],
    ["3.4028235e38", "340282346638528859811704183484516925440.00\n"],
  ] as const;
  for (const [qps, expected] of cases) {
    const result = spawnSync(process.execPath, [cliPath, "env", "HELM_QPS"], {
      encoding: "utf8",
      env: cleanEnvironment({ HELM_QPS: qps }),
    });
    assert.equal(result.status, 0, qps);
    assert.equal(result.stdout, expected, qps);
    assert.equal(result.stderr, "", qps);
  }
});

test("env supports setting lookup, environment overrides, and Helm global flags", () => {
  const environment = cleanEnvironment({
    HOME: os.tmpdir(),
    HELM_CACHE_HOME: "/helm-cache",
    HELM_CONFIG_HOME: "/helm-config",
    HELM_DATA_HOME: "/helm-data",
    HELM_NAMESPACE: "from-env",
    HELM_DEBUG: "TRUE",
    HELM_MAX_HISTORY: "invalid",
    HELM_BURST_LIMIT: "12",
    HELM_QPS: "2.5",
    HELM_KUBECONTEXT: "from-env-context",
    HELM_KUBEASGROUPS: "ops,dev",
    KUBECONFIG: "/tmp/kubeconfig",
    HELM_REPOSITORY_CONFIG: "",
  });

  const namespace = spawnSync(process.execPath, [cliPath, "env", "HELM_NAMESPACE"], { encoding: "utf8", env: environment });
  assert.equal(namespace.status, 0, namespace.stderr);
  assert.equal(namespace.stdout, "from-env\n");

  const unknown = spawnSync(process.execPath, [cliPath, "env", "HELM_NOT_A_SETTING"], { encoding: "utf8", env: environment });
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(unknown.stdout, "\n");

  const kubeConfigFromEnvironment = spawnSync(process.execPath, [cliPath, "env", "KUBECONFIG"], { encoding: "utf8", env: environment });
  assert.equal(kubeConfigFromEnvironment.status, 0, kubeConfigFromEnvironment.stderr);
  assert.equal(kubeConfigFromEnvironment.stdout, "\n");

  const output = spawnSync(process.execPath, [
    cliPath,
    "env",
    "--namespace=preview",
    "--kube-context",
    "preview-context",
    "--kubeconfig=/tmp/preview-config",
    "--kube-as-group=deployers",
    "--kube-as-group",
    "operators",
    "--burst-limit",
    "200",
    "--qps=1.25",
    "--debug=false",
  ], { encoding: "utf8", env: environment });
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /^HELM_BURST_LIMIT="200"$/mu);
  assert.match(output.stdout, /^HELM_DEBUG="false"$/mu);
  assert.match(output.stdout, /^HELM_KUBECONTEXT="preview-context"$/mu);
  assert.match(output.stdout, /^HELM_KUBEASGROUPS="deployers,operators,deployers,operators"$/mu);
  assert.match(output.stdout, /^HELM_NAMESPACE="preview"$/mu);
  assert.match(output.stdout, /^HELM_QPS="1\.25"$/mu);
  assert.match(output.stdout, /^KUBECONFIG="\/tmp\/preview-config"$/mu);
});

test("env derives the namespace from the selected kubeconfig context", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-env-kubeconfig-"));
  const kubeConfigPath = path.join(home, "config");
  try {
    await writeFile(kubeConfigPath, `apiVersion: v1
kind: Config
clusters:
- name: local
  cluster:
    server: https://127.0.0.1:6443
contexts:
- name: development
  context:
    cluster: local
    user: local
    namespace: development-space
- name: staging
  context:
    cluster: local
    user: local
    namespace: staging-space
current-context: development
users:
- name: local
  user:
    token: local
`);
    const environment = cleanEnvironment({ HOME: home, KUBECONFIG: kubeConfigPath });
    const currentContext = spawnSync(process.execPath, [cliPath, "env", "HELM_NAMESPACE"], { encoding: "utf8", env: environment });
    assert.equal(currentContext.status, 0, currentContext.stderr);
    assert.equal(currentContext.stdout, "development-space\n");

    const selectedContext = spawnSync(process.execPath, [cliPath, "env", "--kube-context", "staging", "HELM_NAMESPACE"], { encoding: "utf8", env: environment });
    assert.equal(selectedContext.status, 0, selectedContext.stderr);
    assert.equal(selectedContext.stdout, "staging-space\n");

    const namespaceOverride = spawnSync(process.execPath, [cliPath, "env", "--namespace=preview", "--kube-context", "staging", "HELM_NAMESPACE"], {
      encoding: "utf8",
      env: { ...environment, HELM_NAMESPACE: "from-environment" },
    });
    assert.equal(namespaceOverride.status, 0, namespaceOverride.stderr);
    assert.equal(namespaceOverride.stdout, "preview\n");

    const environmentOverride = spawnSync(process.execPath, [cliPath, "env", "HELM_NAMESPACE"], {
      encoding: "utf8",
      env: { ...environment, HELM_NAMESPACE: "from-environment" },
    });
    assert.equal(environmentOverride.status, 0, environmentOverride.stderr);
    assert.equal(environmentOverride.stdout, "from-environment\n");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("env reports command usage for extra arguments and command-specific help", () => {
  const tooMany = spawnSync(process.execPath, [cliPath, "env", "HELM_BIN", "HELM_DEBUG"], { encoding: "utf8" });
  assert.equal(tooMany.status, 1);
  assert.match(tooMany.stderr, /accepts at most 1 argument/u);

  const help = spawnSync(process.execPath, [cliPath, "env", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Env prints out all the environment information/u);
  assert.match(help.stdout, /helm env \[flags\]/u);
  assert.match(help.stdout, /Global Flags:/u);
  assert.match(help.stdout, /--repository-config string/u);
  assert.match(help.stdout, /--kube-insecure-skip-tls-verify/u);
});

function cleanEnvironment(values: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    ...values,
  };
}
