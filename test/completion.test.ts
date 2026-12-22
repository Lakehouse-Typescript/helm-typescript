import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { generateCompletionScript, getCompletionCandidates, getCompletionResponseAsync } from "../src/completion.js";
import { encodeHelmReleaseRecord } from "../src/release-storage.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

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

test("suggests root commands, nested commands, flags, and flag values", () => {
  assert.deepEqual(getCompletionCandidates([""]), [
    "completion", "create", "dependency", "env", "get", "help", "history", "install", "lint", "list", "package", "plugin",
    "pull", "push", "registry", "repo", "rollback", "search", "show", "status", "template", "test", "uninstall", "upgrade",
    "verify", "version",
  ]);
  assert.deepEqual(getCompletionCandidates(["li"]), ["lint", "list"]);
  assert.deepEqual(getCompletionCandidates(["repo", ""]), ["add", "index", "list", "remove", "update"]);
  assert.deepEqual(getCompletionCandidates(["dependencies", ""]), ["build", "list", "update"]);
  assert.deepEqual(getCompletionCandidates(["inspect", ""]), ["all", "chart", "crds", "readme", "values"]);
  assert.deepEqual(getCompletionCandidates(["docs", "--type", ""]), ["bash", "man", "markdown"]);
  assert.deepEqual(getCompletionCandidates(["docs", "--type=m"]), ["bash", "man", "markdown"]);
  assert.deepEqual(getCompletionCandidates(["docs", "--ge"]), ["--generate-headers"]);
  assert.deepEqual(getCompletionCandidates(["search", ""]), ["hub", "repo"]);
  assert.ok(getCompletionCandidates(["search", "hub", "--"]).includes("--list-repo-url"));
  assert.deepEqual(getCompletionCandidates(["upgrade", "--rollback"]), ["--rollback-on-failure"]);
  assert.deepEqual(getCompletionCandidates(["upgrade", "--dry-run", ""]), []);
  assert.deepEqual(getCompletionCandidates(["install", "--output", ""]), ["json", "table", "yaml"]);
  assert.deepEqual(getCompletionCandidates(["install", "--output=tab"]), ["json", "table", "yaml"]);
  assert.deepEqual(getCompletionCandidates(["get", "all", "--output", ""]), []);
  assert.deepEqual(getCompletionCandidates(["plugin", "package", "--type", ""]), []);
  assert.deepEqual(getCompletionCandidates(["show", "all", "--jsonpath", ""]), []);
  assert.deepEqual(getCompletionCandidates(["upgrade", "--server-side=au"]), []);
  assert.deepEqual(getCompletionCandidates(["template", "--post-"]), [
    "--post-renderer", "--post-renderer-args",
  ]);
  assert.ok(getCompletionCandidates(["install", "--post-"]).includes("--post-renderer"));
  assert.ok(getCompletionCandidates(["upgrade", "--post-"]).includes("--post-renderer-args"));
  assert.deepEqual(getCompletionCandidates(["install", "--render-sub"]), ["--render-subchart-notes"]);
  assert.deepEqual(getCompletionCandidates(["upgrade", "--render-sub"]), ["--render-subchart-notes"]);
  assert.deepEqual(getCompletionCandidates(["template", "--enable-"]), ["--enable-dns"]);
  assert.deepEqual(getCompletionCandidates(["template", "--disable-openapi-"]), ["--disable-openapi-validation"]);
  assert.deepEqual(getCompletionCandidates(["install", "--disable-openapi-"]), ["--disable-openapi-validation"]);
  assert.deepEqual(getCompletionCandidates(["install", "--out"]), ["--output"]);
  assert.deepEqual(getCompletionCandidates(["upgrade", "--disable-openapi-"]), ["--disable-openapi-validation"]);
  assert.deepEqual(getCompletionCandidates(["install", "--force-rep"]), ["--force-replace"]);
  assert.deepEqual(getCompletionCandidates(["install", "--pass-credentials-a"]), ["--pass-credentials-all"]);
  assert.deepEqual(getCompletionCandidates(["upgrade", "--pass-credentials-a"]), ["--pass-credentials-all"]);
  assert.deepEqual(getCompletionCandidates(["install", "--enable-"]), ["--enable-dns"]);
  assert.deepEqual(getCompletionCandidates(["upgrade", "--enable-"]), ["--enable-dns"]);
});

test("suggests root global flags with Helm descriptions", async () => {
  assert.deepEqual(getCompletionCandidates(["--"]), [
    "--burst-limit", "--color", "--colour", "--content-cache", "--debug", "--help", "--kube-apiserver", "--kube-as-group",
    "--kube-as-user", "--kube-ca-file", "--kube-context", "--kube-insecure-skip-tls-verify", "--kube-tls-server-name",
    "--kube-token", "--kubeconfig", "--namespace", "--qps", "--registry-config", "--repository-cache", "--repository-config",
  ]);
  const response = await getCompletionResponseAsync(["--"]);
  assert.match(response.output, /^--burst-limit\tclient-side default throttling limit\n/u);
  assert.match(response.output, /--content-cache\tpath to the directory containing cached content \(e\.g\. charts\)\n/u);
  assert.match(response.output, /--help\thelp for helm\n/u);
  assert.match(response.output, /--namespace\tnamespace scope for this request\n/u);
  assert.equal(response.output.split("\n").at(-2), ":4");

  const shorthandResponse = await getCompletionResponseAsync(["-"]);
  assert.match(shorthandResponse.output, /--help\thelp for helm\n-h\thelp for helm\n/u);
  assert.match(shorthandResponse.output, /--namespace\tnamespace scope for this request\n-n\tnamespace scope for this request\n/u);
});

test("resolves commands after Helm global flags", async () => {
  assert.deepEqual(getCompletionCandidates(["--debug", "r"]), ["registry", "repo", "rollback"]);
  assert.deepEqual(getCompletionCandidates(["--namespace", "demo", "repo", ""]), ["add", "index", "list", "remove", "update"]);
  assert.deepEqual(getCompletionCandidates(["--", "--"]), []);

  const rootCommandsResponse = await getCompletionResponseAsync(["--debug", ""]);
  assert.match(rootCommandsResponse.output, /^completion\tgenerate autocompletion scripts for the specified shell\n/u);
  assert.equal(rootCommandsResponse.output.split("\n").at(-2), ":4");

  const verifyResponse = await getCompletionResponseAsync(["--namespace", "demo", "verify", "sample", ""]);
  assert.equal(verifyResponse.output, "_activeHelp_ This command does not take any more arguments (but may accept flags).\n:4\n");

  const repositoryResponse = await getCompletionResponseAsync(["--namespace", "demo", "repo", ""]);
  assert.equal(repositoryResponse.output, [
    "add\tadd a chart repository",
    "index\tgenerate an index file given a directory containing packaged charts",
    "list\tlist chart repositories",
    "remove\tremove one or more chart repositories",
    "update\tupdate information of available charts locally from chart repositories",
    ":4",
    "",
  ].join("\n"));
  assert.equal((await getCompletionResponseAsync(["--", "--"])).output, ":4\n");

  const flagsAfterDebug = getCompletionCandidates(["--debug", "--"]);
  assert.ok(!flagsAfterDebug.includes("--debug"));
  const flagsAfterNamespace = getCompletionCandidates(["--namespace", "demo", "--"]);
  assert.ok(!flagsAfterNamespace.includes("--namespace"));
  assert.ok(!flagsAfterNamespace.includes("-n"));
  assert.deepEqual(getCompletionCandidates(["does-not-exist", "--"]), []);

  assert.equal((await getCompletionResponseAsync(["install", "--dry-run=s"])).output, ":0\n");
  assert.equal((await getCompletionResponseAsync(["get", "all", "--output"])).output, ":4\n");
  assert.equal((await getCompletionResponseAsync(["plugin", "package", "--type"])).output, ":4\n");
});

test("uses Helm command flags and file-completion directives", async () => {
  const flags = getCompletionCandidates(["install", "--"]);
  assert.equal(flags[0], "--burst-limit");
  assert.ok(flags.includes("--insecure-skip-tls-verify"));
  assert.ok(flags.includes("--help"));
  assert.ok(!flags.includes("--post-renderer-plugin"));

  const response = await getCompletionResponseAsync(["install", "--"]);
  assert.match(response.output, /^--burst-limit\tclient-side default throttling limit\n/u);
  assert.match(response.output, /--help\thelp for install\n/u);

  const noMoreArguments = await getCompletionResponseAsync(["repo", "list", ""]);
  assert.equal(noMoreArguments.output, "_activeHelp_ This command does not take any more arguments (but may accept flags).\n:4\n");
  assert.equal(noMoreArguments.directiveName, "ShellCompDirectiveNoFileComp");

  const pull = await getCompletionResponseAsync(["pull", ""]);
  assert.match(pull.output, /oci:\/\/\tChart OCI prefix/u);
  assert.equal(pull.output.split("\n").at(-2), ":6");
  assert.equal(pull.directiveName, "ShellCompDirectiveNoSpace, ShellCompDirectiveNoFileComp");

  const outputFormats = await getCompletionResponseAsync(["install", "--output", ""]);
  assert.equal(outputFormats.output, [
    "json\tOutput result in JSON format",
    "table\tOutput result in human-readable format",
    "yaml\tOutput result in YAML format",
    ":4",
    "",
  ].join("\n"));
  assert.equal((await getCompletionResponseAsync(["install", "--dry-run", ""])).output, ":4\n");
});

test("matches Helm positional completion for chart packaging, verification, and pushing", async () => {
  for (const args of [["plugin", "package", ""], ["plugin", "package", "sample", ""], ["plugin", "verify", ""], ["plugin", "verify", "sample", ""]]) {
    const result = await getCompletionResponseAsync(args);
    assert.equal(result.output, ":0\n", args.join(" "));
    assert.equal(result.directiveName, "ShellCompDirectiveDefault", args.join(" "));
  }

  const verifyAfterPath = await getCompletionResponseAsync(["verify", "sample", ""]);
  assert.equal(verifyAfterPath.output, "_activeHelp_ This command does not take any more arguments (but may accept flags).\n:4\n");

  const pushPath = await getCompletionResponseAsync(["push", "sample.tgz", ""]);
  assert.equal(pushPath.output, "oci://\n:6\n");
  const pushAfterDestination = await getCompletionResponseAsync(["push", "sample.tgz", "oci://registry.example.test", ""]);
  assert.equal(pushAfterDestination.output, "_activeHelp_ This command does not take any more arguments (but may accept flags).\n:4\n");

  const pluginInstallAfterPath = await getCompletionResponseAsync(["plugin", "install", "sample", ""]);
  assert.equal(pluginInstallAfterPath.output, "_activeHelp_ This command does not take any more arguments (but may accept flags).\n:4\n");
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
      const result = await getCompletionResponseAsync(["install", "--namespace", ""]);
      assert.equal(result.output, "default\nplatform\n:4\n");
      assert.equal(result.directiveName, "ShellCompDirectiveNoFileComp");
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

    const chartRoots = await getCompletionResponseAsync(["show", "all", ""]);
    assert.equal(chartRoots.output, "demo/\thttps://charts.example.test\noci://\tChart OCI prefix\nhttps://\tChart URL prefix\nhttp://\tChart URL prefix\nfile://\tChart local URL prefix\n./\tRelative path prefix to local chart\n/\tAbsolute path prefix to local chart\n:2\n");
    const chartNames = await getCompletionResponseAsync(["show", "all", "demo/"]);
    assert.equal(chartNames.output, "demo/alpha\ndemo/beta\n:0\n");
    const versions = await getCompletionResponseAsync(["show", "all", "demo/alpha", "--version", ""]);
    assert.equal(versions.output, "2.0.0\tApp: 3.1, Created: January 2, 2024\n1.0.0\tApp: 2.0, Created: January 2, 2023 (deprecated)\n:4\n");
    const repositories = await getCompletionResponseAsync(["repo", "remove", ""]);
    assert.equal(repositories.output, "demo\thttps://charts.example.test\n:4\n");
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
    const result = await getCompletionResponseAsync(["plugin", "uninstall", ""]);
    assert.equal(result.output, "sample\tsample\n:4\n");

    const root = await getCompletionResponseAsync([""]);
    assert.match(root.output, /repo\tadd, list, remove, update, and index chart repositories\nrollback\troll back a release to a previous revision\nsample\tsample\nsearch\tsearch for a keyword in charts\n/u);
    const sample = await getCompletionResponseAsync(["sample", ""]);
    assert.equal(sample.output, ":0\n");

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

    const names = await getCompletionResponseAsync(["rollback", ""]);
    assert.equal(names.output, "sample\tsample-1.2.3 -> deployed\n:4\n");
    const versions = await getCompletionResponseAsync(["rollback", "sample", ""]);
    assert.equal(versions.output, "1\tApp: 4.5.6, Chart: sample-1.0.0\n3\tApp: 4.5.6, Chart: sample-1.2.3\n:4\n");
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

  const unknownFlag = spawnSync(process.execPath, [cliPath, "__complete", "show", "all", "--jsonpath", ""], { encoding: "utf8" });
  assert.equal(unknownFlag.status, 0);
  assert.equal(unknownFlag.stdout, ":0\n");
  assert.equal(unknownFlag.stderr, "[Debug] [Error] Error while parsing flags from args [--jsonpath]: unknown flag: --jsonpath\nCompletion ended with directive: ShellCompDirectiveDefault\n");

  const unknownCommand = spawnSync(process.execPath, [cliPath, "__complete", "does-not-exist", "--"], { encoding: "utf8" });
  assert.equal(unknownCommand.status, 0);
  assert.equal(unknownCommand.stdout, ":0\n");
  assert.equal(unknownCommand.stderr, "[Debug] [Error] unable to find a command for arguments: [does-not-exist]\nCompletion ended with directive: ShellCompDirectiveDefault\n");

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

  const invalidShell = spawnSync(process.execPath, [cliPath, "completion", "powershell-core"], { encoding: "utf8" });
  assert.equal(invalidShell.status, 1);
  assert.equal(invalidShell.stderr, 'Error: unknown completion shell "powershell-core"\n');
});
