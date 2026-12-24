import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { generateCompletionScript } from "../src/completion-script.js";
import { formatCompletions, getCompletions } from "../src/completion.js";
import { encodeHelmReleaseRecord } from "../src/release-storage.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function complete(args: readonly string[]): Promise<string> {
  const { suggestions, directive } = await getCompletions(args);
  return formatCompletions(suggestions, directive);
}

test("generates completion scripts for the supported shells", () => {
  const bash = generateCompletionScript("bash");
  const fish = generateCompletionScript("fish");
  const powershell = generateCompletionScript("powershell");
  const zsh = generateCompletionScript("zsh");
  assert.match(bash, /requestComp=.* __complete /u);
  assert.match(bash, /complete -o default -F __start_helm helm-typescript/u);
  assert.doesNotMatch(bash, /__start_helm helm(?:\s|$)/u);
  assert.match(fish, /commandline -opc/u);
  assert.match(fish, /set -l __helm_command helm-typescript/u);
  assert.match(fish, /complete -c "\$__helm_command" -e/u);
  assert.doesNotMatch(fish, /complete -c helm(?:\s|$)/u);
  assert.match(powershell, /Register-ArgumentCompleter -CommandName 'helm-typescript'/u);
  assert.doesNotMatch(powershell, /Register-ArgumentCompleter -CommandName 'helm'/u);
  assert.match(zsh, /#compdef helm-typescript/u);
  assert.match(zsh, /compdef _helm helm-typescript/u);
  assert.doesNotMatch(zsh, /compdef _helm helm(?:\s|$)/u);
  assert.match(generateCompletionScript("bash", "helm-typescript", true), /__completeNoDesc/u);
  assert.match(generateCompletionScript("fish", "helm-typescript", true), /__completeNoDesc/u);
  assert.match(generateCompletionScript("powershell", "helm-typescript", true), /__completeNoDesc/u);
  assert.match(generateCompletionScript("zsh", "helm-typescript", true), /__completeNoDesc/u);
  assert.match(bash, /__helm_get_completion_results/u);
  const aliasBash = generateCompletionScript("bash", "helm-typescript", false, "/usr/local/bin/helm");
  assert.match(aliasBash, /complete -o default -F __start_helm helm-typescript/u);
  assert.match(aliasBash, /complete -o default -F __start_helm helm\n/u);
  const aliasZsh = generateCompletionScript("zsh", "helm-typescript", false, "/usr/local/bin/helm");
  assert.match(aliasZsh, /compdef _helm helm-typescript/u);
  assert.match(aliasZsh, /compdef _helm helm\n/u);
});

test("completion scripts register a symlink invocation as an alias", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-completion-alias-"));
  try {
    const alias = path.join(directory, "helm");
    await symlink(cliPath, alias);
    const bash = execFileSync(process.execPath, [alias, "completion", "bash"], { encoding: "utf8" });
    const zsh = execFileSync(process.execPath, [alias, "completion", "zsh"], { encoding: "utf8" });
    assert.match(bash, /complete -o default -F __start_helm helm-typescript/u);
    assert.match(bash, /complete -o default -F __start_helm helm\n/u);
    assert.match(zsh, /compdef _helm helm-typescript/u);
    assert.match(zsh, /compdef _helm helm\n/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("completes Kubernetes namespaces through the configured API", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-completion-kube-"));
  const server = createServer((_request, response) => {
    const body = JSON.stringify({
      apiVersion: "v1",
      kind: "NamespaceList",
      metadata: { resourceVersion: "1" },
      items: [
        { apiVersion: "v1", kind: "Namespace", metadata: { name: "default" } },
        { apiVersion: "v1", kind: "Namespace", metadata: { name: "platform" } },
      ],
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(body);
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const kubeConfigPath = path.join(directory, "config");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\ncurrent-context: local\nclusters:\n- name: local-cluster\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\ncontexts:\n- name: local\n  context:\n    cluster: local-cluster\n    user: local-user\nusers:\n- name: local-user\n  user: {}\n`);

    const previousEnvironment = {
      KUBECONFIG: process.env.KUBECONFIG,
      HELM_REPOSITORY_CONFIG: process.env.HELM_REPOSITORY_CONFIG,
      HELM_REPOSITORY_CACHE: process.env.HELM_REPOSITORY_CACHE,
    };
    process.env.KUBECONFIG = kubeConfigPath;
    process.env.HELM_REPOSITORY_CONFIG = path.join(directory, "repositories.yaml");
    process.env.HELM_REPOSITORY_CACHE = path.join(directory, "repository");
    try {
      const result = await complete(["install", "--namespace", ""]);
      assert.equal(result, "default\nplatform\n:4\n");
    } finally {
      if (previousEnvironment.KUBECONFIG === undefined) delete process.env.KUBECONFIG;
      else process.env.KUBECONFIG = previousEnvironment.KUBECONFIG;
      if (previousEnvironment.HELM_REPOSITORY_CONFIG === undefined) delete process.env.HELM_REPOSITORY_CONFIG;
      else process.env.HELM_REPOSITORY_CONFIG = previousEnvironment.HELM_REPOSITORY_CONFIG;
      if (previousEnvironment.HELM_REPOSITORY_CACHE === undefined) delete process.env.HELM_REPOSITORY_CACHE;
      else process.env.HELM_REPOSITORY_CACHE = previousEnvironment.HELM_REPOSITORY_CACHE;
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("completes cached chart references, chart versions, and repository names", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-completion-repo-"));
  const originalDirectory = process.cwd();
  const previousEnvironment = {
    HELM_REPOSITORY_CONFIG: process.env.HELM_REPOSITORY_CONFIG,
    HELM_REPOSITORY_CACHE: process.env.HELM_REPOSITORY_CACHE,
  };
  try {
    const cacheDirectory = path.join(directory, "repository");
    await mkdir(cacheDirectory);
    await writeFile(path.join(directory, "repositories.yaml"), "apiVersion: v1\nrepositories:\n- name: demo\n  url: https://charts.example.test\n");
    await writeFile(path.join(cacheDirectory, "demo-charts.txt"), "alpha\nbeta\n");
    await writeFile(path.join(cacheDirectory, "demo-index.yaml"), "apiVersion: v1\nentries:\n  alpha:\n  - name: alpha\n    version: 2.0.0\n    appVersion: \"3.1\"\n    created: 2024-01-02T03:04:05Z\n  - name: alpha\n    version: 1.0.0\n    appVersion: \"2.0\"\n    created: 2023-01-02T03:04:05Z\n    deprecated: true\n  beta:\n  - name: beta\n    version: 1.0.0\n");
    process.env.HELM_REPOSITORY_CONFIG = path.join(directory, "repositories.yaml");
    process.env.HELM_REPOSITORY_CACHE = cacheDirectory;
    process.chdir(directory);

    const chartRoots = await complete(["show", "all", ""]);
    assert.equal(chartRoots, "demo/\thttps://charts.example.test\noci://\tChart OCI prefix\nhttps://\tChart URL prefix\nhttp://\tChart URL prefix\nfile://\tChart local URL prefix\n./\tRelative path prefix to local chart\n/\tAbsolute path prefix to local chart\n:2\n");
    const chartNames = await complete(["show", "all", "demo/"]);
    assert.equal(chartNames, "demo/alpha\ndemo/beta\n:0\n");
    const versions = await complete(["show", "all", "demo/alpha", "--version", ""]);
    assert.equal(versions, "2.0.0\tApp: 3.1, Created: January 2, 2024\n1.0.0\tApp: 2.0, Created: January 2, 2023 (deprecated)\n:4\n");
    const repositories = await complete(["repo", "remove", ""]);
    assert.equal(repositories, "demo\thttps://charts.example.test\n:4\n");
  } finally {
    process.chdir(originalDirectory);
    if (previousEnvironment.HELM_REPOSITORY_CONFIG === undefined) delete process.env.HELM_REPOSITORY_CONFIG;
    else process.env.HELM_REPOSITORY_CONFIG = previousEnvironment.HELM_REPOSITORY_CONFIG;
    if (previousEnvironment.HELM_REPOSITORY_CACHE === undefined) delete process.env.HELM_REPOSITORY_CACHE;
    else process.env.HELM_REPOSITORY_CACHE = previousEnvironment.HELM_REPOSITORY_CACHE;
    await rm(directory, { recursive: true, force: true });
  }
});

test("completes installed plugin names and describes them", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-completion-plugin-"));
  const previousPluginsDirectory = process.env.HELM_PLUGINS;
  try {
    const pluginDirectory = path.join(directory, "sample");
    await mkdir(pluginDirectory);
    await writeFile(path.join(pluginDirectory, "plugin.yaml"), "name: sample\nversion: 1.0.0\nusage: sample\ndescription: Sample plugin\ncommand: echo\n");
    process.env.HELM_PLUGINS = directory;
    const result = await complete(["plugin", "uninstall", ""]);
    assert.equal(result, "sample\tsample\n:4\n");

    const root = await complete([""]);
    assert.match(root, /repo\tadd, list, remove, update, and index chart repositories\nrollback\troll back a release to a previous revision\nsample\tsample\nsearch\tsearch for a keyword in charts\n/u);
    const sample = await complete(["sample", ""]);
    assert.equal(sample, ":0\n");

    const sampleCommand = spawnSync(process.execPath, [cliPath, "__complete", "sample", ""], { encoding: "utf8" });
    assert.equal(sampleCommand.status, 0);
    assert.equal(sampleCommand.stdout, ":0\n");
    assert.equal(sampleCommand.stderr, "Completion ended with directive: ShellCompDirectiveDefault\n");
  } finally {
    if (previousPluginsDirectory === undefined) delete process.env.HELM_PLUGINS;
    else process.env.HELM_PLUGINS = previousPluginsDirectory;
    await rm(directory, { recursive: true, force: true });
  }
});

test("completes release names and revisions from Helm release storage", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-completion-releases-"));
  const revisions = [
    { revision: 1, chartVersion: "1.0.0", status: "superseded" },
    { revision: 3, chartVersion: "1.2.3", status: "deployed" },
  ];
  const items = revisions.map((revision) => {
    const release = encodeHelmReleaseRecord({
      name: "sample",
      namespace: "demo",
      revision: revision.revision,
      status: revision.status,
      chart: { metadata: { name: "sample", version: revision.chartVersion, appVersion: "4.5.6" }, values: {}, dependencies: [] },
      labels: { owner: "helm", name: "sample", version: String(revision.revision) },
    });
    return {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: `sh.helm.release.v1.sample.v${revision.revision}`,
        namespace: "demo",
        labels: { owner: "helm", name: "sample", version: String(revision.revision) },
      },
      data: { release: Buffer.from(release).toString("base64") },
      type: "helm.sh/release.v1",
    };
  });
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ apiVersion: "v1", kind: "SecretList", metadata: { resourceVersion: "1" }, items }));
  });
  const previousEnvironment = {
    KUBECONFIG: process.env.KUBECONFIG,
    HELM_NAMESPACE: process.env.HELM_NAMESPACE,
    HELM_DRIVER: process.env.HELM_DRIVER,
  };
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const kubeConfigPath = path.join(directory, "config");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: local\n  cluster:\n    server: http://127.0.0.1:${address.port}\n    insecure-skip-tls-verify: true\ncontexts:\n- name: local\n  context:\n    cluster: local\n    user: local\n    namespace: demo\nusers:\n- name: local\n  user: {}\ncurrent-context: local\n`);
    process.env.KUBECONFIG = kubeConfigPath;
    process.env.HELM_NAMESPACE = "demo";
    process.env.HELM_DRIVER = "secret";

    const names = await complete(["rollback", ""]);
    assert.equal(names, "sample\tsample-1.2.3 -> deployed\n:4\n");
    const versions = await complete(["rollback", "sample", ""]);
    assert.equal(versions, "1\tApp: 4.5.6, Chart: sample-1.0.0\n3\tApp: 4.5.6, Chart: sample-1.2.3\n:4\n");
  } finally {
    if (previousEnvironment.KUBECONFIG === undefined) delete process.env.KUBECONFIG;
    else process.env.KUBECONFIG = previousEnvironment.KUBECONFIG;
    if (previousEnvironment.HELM_NAMESPACE === undefined) delete process.env.HELM_NAMESPACE;
    else process.env.HELM_NAMESPACE = previousEnvironment.HELM_NAMESPACE;
    if (previousEnvironment.HELM_DRIVER === undefined) delete process.env.HELM_DRIVER;
    else process.env.HELM_DRIVER = previousEnvironment.HELM_DRIVER;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI emits completion scripts and accepts hidden completion requests", () => {
  const script = execFileSync(process.execPath, [cliPath, "completion", "bash"], { encoding: "utf8" });
  assert.match(script, /complete -o default/u);
  assert.doesNotMatch(script, /__HELM_BINARY__/u, "generated completion templates should not leave their executable placeholder in place");
  assert.doesNotMatch(script, /__start_helm cli\.js/u);

  const candidates = spawnSync(process.execPath, [cliPath, "__complete", "repo", ""], { encoding: "utf8" });
  assert.equal(candidates.status, 0);
  assert.deepEqual(candidates.stdout.trim().split("\n"), [
    "add\tadd a chart repository",
    "index\tgenerate an index file given a directory containing packaged charts",
    "list\tlist chart repositories",
    "remove\tremove one or more chart repositories",
    "update\tupdate information of available charts locally from chart repositories",
    ":4",
  ]);
  assert.equal(candidates.stderr, "Completion ended with directive: ShellCompDirectiveNoFileComp\n");
  const candidatesWithoutDescriptions = spawnSync(process.execPath, [cliPath, "__completeNoDesc", "repo", ""], { encoding: "utf8" });
  assert.equal(candidatesWithoutDescriptions.status, 0);
  assert.deepEqual(candidatesWithoutDescriptions.stdout.trim().split("\n"), ["add", "index", "list", "remove", "update", ":4"]);
  assert.equal(candidatesWithoutDescriptions.stderr, "Completion ended with directive: ShellCompDirectiveNoFileComp\n");

  const invalidColor = spawnSync(process.execPath, [cliPath, "__complete", "--color", ""], {
    encoding: "utf8",
    env: { ...process.env, HELM_COLOR: "never" },
  });
  assert.equal(invalidColor.status, 1);
  assert.equal(invalidColor.stdout, "");
  assert.equal(invalidColor.stderr, 'level=WARN msg="command failed" error="invalid color mode \\\"\\\": must be one of: never, auto, always"\n');

  const colorValues = spawnSync(process.execPath, [cliPath, "__complete", "--color", "auto"], {
    encoding: "utf8",
    env: { ...process.env, HELM_COLOR: "never" },
  });
  assert.equal(colorValues.status, 0);
  assert.equal(colorValues.stdout, "never\nauto\nalways\n:4\n");

});
