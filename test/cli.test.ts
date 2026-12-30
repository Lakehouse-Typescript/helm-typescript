import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { packageChart } from "../src/charts/package.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const { version: packageVersion } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { readonly version: string };
const provenanceFixtureDirectory = fileURLToPath(new URL("../../test/fixtures/provenance/", import.meta.url));

test("prints command help and version information", () => {
  const help = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.match(help, /The Kubernetes package manager/u);
  assert.match(help, /Usage:\n  helm \[command\]/u);
  assert.match(help, /Available Commands:\n  completion\s+generate autocompletion scripts/u);
  assert.match(help, /dependency\s+manage a chart's dependencies/u);
  assert.match(help, /template\s+locally render templates/u);
  assert.match(help, /\$HELM_DRIVER_SQL_CONNECTION_STRING/u);
  assert.match(help, /\$SOURCE_DATE_EPOCH/u);
  assert.match(help, /\$HOME\/\.local\/share\/helm/u);
  assert.match(help, /Flags:\n      --burst-limit int/u);
  assert.match(help, /--kubeconfig string/u);
  assert.match(help, /Use "helm \[command\] --help"/u);
  assert.doesNotMatch(help, /\n  docs\s/u);
  const pluginHelp = execFileSync(process.execPath, [cliPath, "plugin"], { encoding: "utf8" });
  assert.equal(pluginHelp, execFileSync(process.execPath, [cliPath, "plugin", "--help"], { encoding: "utf8" }));
  const dependencyHelp = execFileSync(process.execPath, [cliPath, "dependency", "build", "--help"], { encoding: "utf8" });
  assert.match(dependencyHelp, /--verify/u);
  assert.match(dependencyHelp, /--keyring string/u);
  assert.match(dependencyHelp, /--pass-credentials-all/u);

  const version = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
  assert.equal(version, `helm-typescript v${packageVersion} (Helm compatibility v4.3.3)\n`);

  const helpCommand = execFileSync(process.execPath, [cliPath, "help", "help"], { encoding: "utf8" });
  assert.match(helpCommand, /^Help provides help for any command/u);
  assert.equal(execFileSync(process.execPath, [cliPath, "help", "--help"], { encoding: "utf8" }), helpCommand);
  assert.equal(execFileSync(process.execPath, [cliPath, "help", "help", "--help"], { encoding: "utf8" }), helpCommand);
});

test("prints root help successfully when a global flag consumes the remaining token", () => {
  const expectedHelp = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  for (const args of [[], ["--"], ["--", "version"], ["--kube-as-group", "list"], ["--kubeconfig", "list"], ["--namespace", "list"]]) {
    const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, args.join(" "));
    assert.equal(result.stdout, expectedHelp, args.join(" "));
    assert.equal(result.stderr, "", args.join(" "));
  }
});

test("handles the end-of-options marker with root commands and global flag values", () => {
  const version = execFileSync(process.execPath, [cliPath, "version"], { encoding: "utf8" });
  assert.equal(execFileSync(process.execPath, [cliPath, "version", "--"], { encoding: "utf8" }), version);
  assert.equal(execFileSync(process.execPath, [cliPath, "version", "--namespace", "--"], { encoding: "utf8" }), version);
  assert.equal(execFileSync(process.execPath, [cliPath, "version", "--kubeconfig", "--help"], { encoding: "utf8" }), version);
  assert.equal(execFileSync(process.execPath, [cliPath, "version", "--kube-as-group", "--help"], { encoding: "utf8" }), version);
  assert.equal(execFileSync(process.execPath, [cliPath, "env", "HELM_KUBEASGROUPS", "--kube-as-group", "--help"], { encoding: "utf8" }), "--help,--help\n");
  assert.equal(execFileSync(process.execPath, [cliPath, "--kube-as-group", "first", "env", "HELM_KUBEASGROUPS", "--kube-as-group", "--help"], { encoding: "utf8" }), "first,--help,first,--help\n");

  const colorError = spawnSync(process.execPath, [cliPath, "version", "--color", "--help"], { encoding: "utf8" });
  assert.equal(colorError.status, 1);
  assert.equal(colorError.stderr, 'level=WARN msg="command failed" error="invalid color mode \\"--help\\": must be one of: never, auto, always"\n');

  const qpsError = spawnSync(process.execPath, [cliPath, "version", "--qps", "--help"], { encoding: "utf8" });
  assert.equal(qpsError.status, 1);
  assert.equal(qpsError.stderr, 'Error: invalid argument "--help" for "--qps" flag: strconv.ParseFloat: parsing "--help": invalid syntax\n');

  const positionalVersionArgument = spawnSync(process.execPath, [cliPath, "version", "--", "--short"], { encoding: "utf8" });
  assert.equal(positionalVersionArgument.status, 1);
  assert.equal(positionalVersionArgument.stderr, 'Error: "helm version" accepts no arguments\n\nUsage:  helm version [flags]\n');

  const missingInstallArgument = spawnSync(process.execPath, [cliPath, "install", "--"], { encoding: "utf8" });
  assert.equal(missingInstallArgument.status, 1);
  assert.equal(missingInstallArgument.stderr, 'Error: "helm install" requires at least 1 argument\n\nUsage:  helm install [NAME] [CHART] [flags]\n');
});

test("hidden docs command writes requested Markdown files and exposes its command help", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-docs-"));
  try {
    execFileSync(process.execPath, [cliPath, "docs", "--dir", directory, "--type=md", "--generate-headers"]);
    const root = await readFile(path.join(directory, "helm.md"), "utf8");
    const command = await readFile(path.join(directory, "helm_create.md"), "utf8");
    const completion = await readFile(path.join(directory, "helm_completion_bash.md"), "utf8");
    assert.match(root, /^---\ntitle: "Helm"\n---/u);
    assert.match(command, /helm create NAME/u);
    assert.match(completion, /helm completion bash \[flags\]/u);

    const help = execFileSync(process.execPath, [cliPath, "help", "docs"], { encoding: "utf8" });
    assert.match(help, /helm docs \[flags\]/u);
    assert.match(help, /--generate-headers/u);
    assert.match(help, /-h, --help\s+help for docs/u);

    const completionHelp = execFileSync(process.execPath, [cliPath, "completion", "--help"], { encoding: "utf8" });
    assert.match(completionHelp, /helm completion \[command\]/u);
    assert.match(completionHelp, /Available Commands:\n  bash/u);
    assert.doesNotMatch(completionHelp, /--no-descriptions/u);

    const bashHelp = execFileSync(process.execPath, [cliPath, "completion", "bash", "--help"], { encoding: "utf8" });
    assert.match(bashHelp, /helm completion bash \[flags\]/u);
    assert.match(bashHelp, /--no-descriptions\s+disable completion descriptions/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("command and subcommand help expose usage and implemented flags", () => {
  const helpCases: readonly { readonly args: readonly string[]; readonly usage: RegExp; readonly flag?: RegExp }[] = [
    { args: ["create", "--help"], usage: /helm create NAME/u, flag: /--starter/u },
    { args: ["dependency", "list", "--help"], usage: /helm dependency list/u, flag: /--max-col-width/u },
    { args: ["dep", "build", "--help"], usage: /helm dependency build/u, flag: /--skip-refresh/u },
    { args: ["lint", "--help"], usage: /helm lint PATH/u, flag: /--with-subcharts/u },
    { args: ["package", "--help"], usage: /helm package \[CHART_PATH\]/u, flag: /--app-version/u },
    { args: ["fetch", "--help"], usage: /helm pull \[chart URL \| repo\/chartname\]/u, flag: /Aliases:\n  pull, fetch/u },
    { args: ["push", "--help"], usage: /helm push \[chart\] \[remote\]/u, flag: /--password string/u },
    { args: ["registry", "login", "--help"], usage: /helm registry login \[host\]/u, flag: /--registry-config/u },
    { args: ["repo", "add", "--help"], usage: /helm repo add \[NAME\] \[URL\]/u, flag: /--allow-deprecated-repos/u },
    { args: ["repo", "update", "--help"], usage: /helm repo update/u, flag: /--repository-cache/u },
    { args: ["search", "repo", "--help"], usage: /helm search repo/u, flag: /--versions/u },
    { args: ["help", "search", "hub"], usage: /helm search hub/u, flag: /--endpoint string/u },
    { args: ["inspect", "values", "--help"], usage: /helm show values \[CHART\]/u, flag: /--jsonpath string/u },
    { args: ["template", "--help"], usage: /helm template \[NAME\] \[CHART\]/u, flag: /--repo string/u },
    { args: ["verify", "--help"], usage: /helm verify PATH/u, flag: /--keyring string/u },
    { args: ["version", "--help"], usage: /helm version \[flags\]/u, flag: /--template string/u },
  ];
  for (const helpCase of helpCases) {
    const output = execFileSync(process.execPath, [cliPath, ...helpCase.args], { encoding: "utf8" });
    assert.match(output, helpCase.usage, helpCase.args.join(" "));
    if (helpCase.flag) assert.match(output, helpCase.flag, helpCase.args.join(" "));
    assert.doesNotMatch(output, /Helm TypeScript chart tooling/u, helpCase.args.join(" "));
  }
});

test("reports Helm usage errors when commands are missing required arguments", () => {
  const cases: readonly { readonly args: readonly string[]; readonly error: string }[] = [
    { args: ["create"], error: 'Error: "helm create" requires 1 argument\n\nUsage:  helm create NAME [flags]\n' },
    { args: ["lint"], error: 'Error: "helm lint" requires at least 1 argument\n\nUsage:  helm lint PATH [flags]\n' },
    { args: ["pull"], error: 'Error: "helm pull" requires at least 1 argument\n\nUsage:  helm pull [chart URL | repo/chartname] [...] [flags]\n' },
    { args: ["push"], error: 'Error: "helm push" requires at least 2 arguments\n\nUsage:  helm push [chart] [remote] [flags]\n' },
    { args: ["template"], error: 'Error: "helm template" requires at least 1 argument\n\nUsage:  helm template [NAME] [CHART] [flags]\n' },
    { args: ["verify"], error: 'Error: "helm verify" requires 1 argument\n\nUsage:  helm verify PATH [flags]\n' },
    { args: ["show", "all"], error: 'Error: "helm show all" requires 1 argument\n\nUsage:  helm show all [CHART] [flags]\n' },
    { args: ["show", "values"], error: 'Error: "helm show values" requires 1 argument\n\nUsage:  helm show values [CHART] [flags]\n' },
    { args: ["show", "chart"], error: 'Error: "helm show chart" requires 1 argument\n\nUsage:  helm show chart [CHART] [flags]\n' },
    { args: ["show", "readme"], error: 'Error: "helm show readme" requires 1 argument\n\nUsage:  helm show readme [CHART] [flags]\n' },
    { args: ["show", "crds"], error: 'Error: "helm show crds" requires 1 argument\n\nUsage:  helm show crds [CHART] [flags]\n' },
    { args: ["plugin", "install"], error: 'Error: "helm plugin install" requires 1 argument\n\nUsage:  helm plugin install [options] <path|url> [flags]\n' },
    { args: ["plugin", "package"], error: 'Error: "helm plugin package" requires 1 argument\n\nUsage:  helm plugin package [PATH] [flags]\n' },
    { args: ["plugin", "verify"], error: 'Error: "helm plugin verify" requires 1 argument\n\nUsage:  helm plugin verify [PATH] [flags]\n' },
    { args: ["registry", "login"], error: 'Error: "helm registry login" requires at least 1 argument\n\nUsage:  helm registry login [host] [flags]\n' },
    { args: ["registry", "logout"], error: 'Error: "helm registry logout" requires at least 1 argument\n\nUsage:  helm registry logout [host] [flags]\n' },
    { args: ["repo", "add"], error: 'Error: "helm repo add" requires 2 arguments\n\nUsage:  helm repo add [NAME] [URL] [flags]\n' },
    { args: ["repo", "index"], error: 'Error: "helm repo index" requires 1 argument\n\nUsage:  helm repo index [DIR] [flags]\n' },
    { args: ["repo", "remove"], error: 'Error: "helm repo remove" requires at least 1 argument\n\nUsage:  helm repo remove [REPO1 [REPO2 ...]] [flags]\n' },
  ];
  for (const item of cases) {
    const result = spawnSync(process.execPath, [cliPath, ...item.args], { encoding: "utf8" });
    assert.equal(result.status, 1, item.args.join(" "));
    assert.equal(result.stderr, item.error, item.args.join(" "));
  }
});

test("reports excessive dependency chart arguments with Helm usage", () => {
  const cases: readonly { readonly args: readonly string[]; readonly expected: string }[] = [
    {
      args: ["dependency", "build", "chart", "extra"],
      expected: 'Error: "helm dependency build" accepts at most 1 argument\n\nUsage:  helm dependency build CHART [flags]\n',
    },
    {
      args: ["dependency", "list", "chart", "extra"],
      expected: 'Error: "helm dependency list" accepts at most 1 argument\n\nUsage:  helm dependency list CHART [flags]\n',
    },
    {
      args: ["dependency", "update", "chart", "extra"],
      expected: 'Error: "helm dependency update" accepts at most 1 argument\n\nUsage:  helm dependency update CHART [flags]\n',
    },
  ];
  for (const item of cases) {
    const result = spawnSync(process.execPath, [cliPath, ...item.args], { encoding: "utf8" });
    assert.equal(result.status, 1, item.args.join(" "));
    assert.equal(result.stderr, item.expected, item.args.join(" "));
  }
});

test("reports missing explicitly selected kubeconfig paths with Helm errors", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-missing-kubeconfig-"));
  const missingPath = path.join(directory, "missing-config");
  try {
    for (const args of [
      ["--kubeconfig", missingPath, "list"],
      ["list", "--kubeconfig", missingPath],
    ]) {
      const result = spawnSync(process.execPath, [cliPath, ...args], {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, HOME: directory, HELM_NO_PLUGINS: "1" },
      });
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stderr, `Error: kubernetes cluster unreachable: stat ${missingPath}: no such file or directory\n`, args.join(" "));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports unknown flags with Helm's standard error", () => {
  const cases: readonly (readonly string[])[] = [
    ["--not-a-real-flag", "version"],
    ["create", "--not-a-real-flag"],
    ["dependency", "--not-a-real-flag"],
    ["dependency", "list", "--not-a-real-flag"],
    ["get", "--not-a-real-flag"],
    ["plugin", "--not-a-real-flag"],
    ["plugin", "list", "--not-a-real-flag"],
    ["plugin", "update", "--not-a-real-flag"],
    ["repo", "index", "--not-a-real-flag"],
    ["search", "repo", "--not-a-real-flag"],
    ["show", "--not-a-real-flag"],
    ["lint", "--not-a-real-flag"],
    ["template", "--not-a-real-flag"],
    ["version", "--not-a-real-flag"],
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stderr, "Error: unknown flag: --not-a-real-flag\n", args.join(" "));
  }
});

test("command groups print help successfully when no subcommand is provided", () => {
  const commandGroups: readonly { readonly args: readonly string[]; readonly helpArgs: readonly string[]; readonly usage: RegExp }[] = [
    { args: ["completion"], helpArgs: ["completion", "--help"], usage: /helm completion \[command\]/u },
    { args: ["dependency"], helpArgs: ["dependency", "--help"], usage: /helm dependency \[command\]/u },
    { args: ["dep"], helpArgs: ["dep", "--help"], usage: /helm dependency \[command\]/u },
    { args: ["dependencies"], helpArgs: ["dependencies", "--help"], usage: /helm dependency \[command\]/u },
    { args: ["registry"], helpArgs: ["registry", "--help"], usage: /helm registry \[command\]/u },
    { args: ["repo"], helpArgs: ["repo", "--help"], usage: /helm repo \[command\]/u },
    { args: ["search"], helpArgs: ["search", "--help"], usage: /helm search \[command\]/u },
    { args: ["show"], helpArgs: ["show", "--help"], usage: /helm show \[command\]/u },
    { args: ["inspect"], helpArgs: ["inspect", "--help"], usage: /helm show \[command\]/u },
  ];
  for (const commandGroup of commandGroups) {
    const result = spawnSync(process.execPath, [cliPath, ...commandGroup.args], { encoding: "utf8" });
    const expectedHelp = execFileSync(process.execPath, [cliPath, ...commandGroup.helpArgs], { encoding: "utf8" });
    assert.equal(result.status, 0, commandGroup.args.join(" "));
    assert.equal(result.stderr, "", commandGroup.args.join(" "));
    assert.equal(result.stdout, expectedHelp, commandGroup.args.join(" "));
    assert.match(result.stdout, commandGroup.usage, commandGroup.args.join(" "));
  }
});

test("version reports the package and Helm compatibility versions", () => {
  assert.equal(execFileSync(process.execPath, [cliPath, "version", "--short"], { encoding: "utf8" }), `v${packageVersion}\n`);
  assert.equal(
    execFileSync(process.execPath, [cliPath, "version", "--template", "{{.Version}}|{{.GitCommit}}|{{.GitTreeState}}|{{.GoVersion}}|{{.KubeClientVersion}}"], { encoding: "utf8" }),
    `v${packageVersion}||||`,
  );
  assert.equal(
    execFileSync(process.execPath, [cliPath, "version", "--template", "{{.HelmVersion}} {{.NodeVersion}}"], { encoding: "utf8" }),
    `v4.3.3 ${process.version}`,
  );
  assert.equal(
    execFileSync(process.execPath, [cliPath, "version", "--short", "--template={{.Version}}"], { encoding: "utf8" }),
    `v${packageVersion}`,
  );

  const missingTemplate = spawnSync(process.execPath, [cliPath, "version", "--template"], { encoding: "utf8" });
  assert.equal(missingTemplate.status, 1);
  assert.match(missingTemplate.stderr, /flag needs an argument: --template/u);
});

test("reports missing chart paths and invalid command arguments with Helm errors", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-helm-errors-"));
  const missingChart = path.join(directory, "missing-chart");
  const missingCaFile = path.join(directory, "missing-ca.pem");
  try {
    const cases: readonly { readonly args: readonly string[]; readonly stderr: string }[] = [
      { args: ["show", "chart", missingChart], stderr: `Error: path "${missingChart}" not found\n` },
      { args: ["template", "preview", missingChart], stderr: `Error: path "${missingChart}" not found\n` },
      { args: ["install", "preview", missingChart], stderr: `Error: INSTALLATION FAILED: path "${missingChart}" not found\n` },
      { args: ["upgrade", "preview", missingChart], stderr: `Error: path "${missingChart}" not found\n` },
      { args: ["install"], stderr: 'Error: "helm install" requires at least 1 argument\n\nUsage:  helm install [NAME] [CHART] [flags]\n' },
      { args: ["install", "preview"], stderr: "Error: INSTALLATION FAILED: must either provide a name or specify --generate-name\n" },
      { args: ["install", "one", "two", "three"], stderr: "Error: INSTALLATION FAILED: expected at most two arguments, unexpected arguments: three\n" },
      { args: ["upgrade"], stderr: 'Error: "helm upgrade" requires 2 arguments\n\nUsage:  helm upgrade [RELEASE] [CHART] [flags]\n' },
      { args: ["upgrade", "preview"], stderr: 'Error: "helm upgrade" requires 2 arguments\n\nUsage:  helm upgrade [RELEASE] [CHART] [flags]\n' },
      { args: ["rollback"], stderr: 'Error: "helm rollback" requires at least 1 argument\n\nUsage:  helm rollback <RELEASE> [REVISION] [flags]\n' },
      { args: ["uninstall"], stderr: 'Error: "helm uninstall" requires at least 1 argument\n\nUsage:  helm uninstall RELEASE_NAME [...] [flags]\n' },
      { args: ["test"], stderr: 'Error: "helm test" requires 1 argument\n\nUsage:  helm test [RELEASE] [flags]\n' },
      { args: ["status"], stderr: 'Error: "helm status" requires 1 argument\n\nUsage:  helm status RELEASE_NAME [flags]\n' },
      { args: ["history"], stderr: 'Error: "helm history" requires 1 argument\n\nUsage:  helm history RELEASE_NAME [flags]\n' },
      { args: ["get", "values"], stderr: 'Error: "helm get values" requires 1 argument\n\nUsage:  helm get values RELEASE_NAME [flags]\n' },
      { args: ["history", "one", "two"], stderr: 'Error: "helm history" requires 1 argument\n\nUsage:  helm history RELEASE_NAME [flags]\n' },
      { args: ["get", "all", "one", "two"], stderr: 'Error: "helm get all" requires 1 argument\n\nUsage:  helm get all RELEASE_NAME [flags]\n' },
      { args: ["install", "one", "--timeout", "invalid"], stderr: 'Error: invalid argument "invalid" for "--timeout" flag: time: invalid duration "invalid"\n' },
      { args: ["install", "one", "--timeout", "1x"], stderr: 'Error: invalid argument "1x" for "--timeout" flag: time: unknown unit "x" in duration "1x"\n' },
      { args: ["upgrade", "--history-max", "invalid"], stderr: 'Error: invalid argument "invalid" for "--history-max" flag: strconv.ParseInt: parsing "invalid": invalid syntax\n' },
      { args: ["package", missingChart], stderr: `Error: stat ${missingChart}: no such file or directory\n` },
      { args: ["package", missingChart, "--app-version", "--namespace"], stderr: `Error: stat ${missingChart}: no such file or directory\n` },
      { args: ["package", missingChart, "--dependency-update"], stderr: `Error: stat ${missingChart}: no such file or directory\n` },
      { args: ["pull", "chart"], stderr: "Error: non-absolute URLs should be in form of repo_name/path_to_chart, got: chart\n" },
      { args: ["package", missingChart, "--destination"], stderr: "Error: flag needs an argument: --destination\n" },
      { args: ["pull", "chart", "--destination"], stderr: "Error: flag needs an argument: --destination\n" },
      { args: ["push", missingChart, "oci://example.test/charts", "--ca-file"], stderr: "Error: flag needs an argument: --ca-file\n" },
      { args: ["verify", missingChart, "--keyring"], stderr: "Error: flag needs an argument: --keyring\n" },
      { args: ["dependency", "update", missingChart, "--ca-file"], stderr: "Error: flag needs an argument: --ca-file\n" },
      { args: ["repo", "add", "example", "https://example.test", "--ca-file"], stderr: "Error: flag needs an argument: --ca-file\n" },
      { args: ["repo", "index", directory, "--url"], stderr: "Error: flag needs an argument: --url\n" },
      { args: ["repo", "list", "--output"], stderr: "Error: flag needs an argument: --output\n" },
      { args: ["registry", "login", "example.test", "--username"], stderr: "Error: flag needs an argument: --username\n" },
      { args: ["registry", "logout", "--registry-config"], stderr: "Error: flag needs an argument: --registry-config\n" },
      { args: ["search", "repo", "query", "--version"], stderr: "Error: flag needs an argument: --version\n" },
      { args: ["search", "hub", "query", "--max-col-width"], stderr: "Error: flag needs an argument: --max-col-width\n" },
      { args: ["lint", missingChart, "--kube-version"], stderr: "Error: flag needs an argument: --kube-version\n" },
      { args: ["template", "preview", missingChart, "--values"], stderr: "Error: flag needs an argument: --values\n" },
      { args: ["dependency", "build", missingChart], stderr: `Error: could not find ${missingChart}: stat ${missingChart}: no such file or directory\n` },
      { args: ["dependency", "update", missingChart], stderr: `Error: could not find ${missingChart}: stat ${missingChart}: no such file or directory\n` },
      { args: ["dependency", "build", missingChart, "--ca-file", missingCaFile], stderr: `Error: missing registry client: can't create TLS config for client: can't read CA file: "${missingCaFile}": open ${missingCaFile}: no such file or directory\n` },
      { args: ["dependency", "build", missingChart, "--ca-file", "--namespace"], stderr: 'Error: missing registry client: can\'t create TLS config for client: can\'t read CA file: "--namespace": open --namespace: no such file or directory\n' },
      { args: ["list", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["history", "missing", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["status", "missing", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["get", "values", "missing", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["install", "preview", missingChart, "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["upgrade", "preview", missingChart, "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["repo", "list", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["search", "repo", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["search", "hub", "--output", "bad-format"], stderr: 'Error: invalid argument "bad-format" for "-o, --output" flag: invalid format type\n' },
      { args: ["version", "extra"], stderr: 'Error: "helm version" accepts no arguments\n\nUsage:  helm version [flags]\n' },
    ];
    for (const testCase of cases) {
      const result = spawnSync(process.execPath, [cliPath, ...testCase.args], { encoding: "utf8" });
      assert.equal(result.status, 1, testCase.args.join(" "));
      assert.equal(result.stderr, testCase.stderr, testCase.args.join(" "));
      assert.equal(result.stdout, "", testCase.args.join(" "));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("show uses Helm's loader error when Chart.yaml is missing", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-show-missing-chart-yaml-"));
  try {
    for (const subcommand of ["all", "chart", "values"]) {
      const result = spawnSync(process.execPath, [cliPath, "show", subcommand, directory], { encoding: "utf8" });
      assert.equal(result.status, 1, subcommand);
      assert.equal(result.stdout, "", subcommand);
      assert.equal(result.stderr, "Error: Chart.yaml file is missing\n", subcommand);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("repo index reports a missing output directory during the index write", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-repo-index-"));
  try {
    for (const args of [[], ["--url", "--namespace"]]) {
      const result = spawnSync(process.execPath, [cliPath, "repo", "index", path.join(directory, "missing"), ...args], { encoding: "utf8" });
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assert.match(result.stderr, /^Error: open .*\/index\.yaml\d+: no such file or directory\n$/u, args.join(" "));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("command option values keep flag-like tokens before trailing global flags", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-flag-value-order-"));
  const chartDirectory = path.join(directory, "demo");
  try {
    await mkdir(path.join(chartDirectory, "templates"), { recursive: true });
    await writeFile(path.join(chartDirectory, "Chart.yaml"), "apiVersion: v2\nname: demo\nversion: 0.1.0\n");
    await writeFile(path.join(chartDirectory, "templates", "name.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\n");

    const template = spawnSync(process.execPath, [cliPath, "template", "preview", chartDirectory, "--values", "--namespace"], { encoding: "utf8" });
    assert.equal(template.status, 1);
    assert.equal(template.stdout, "");
    assert.equal(template.stderr, "Error: open --namespace: no such file or directory\n");

    const lint = spawnSync(process.execPath, [cliPath, "lint", chartDirectory, "--kube-version", "--namespace"], { encoding: "utf8" });
    assert.equal(lint.status, 1);
    assert.equal(lint.stdout, "");
    assert.equal(lint.stderr, 'Error: invalid kube version \'--namespace\': could not parse "--namespace" as version\n');

    const install = spawnSync(process.execPath, [cliPath, "install", "preview", chartDirectory, "--timeout", "--namespace"], { encoding: "utf8" });
    assert.equal(install.status, 1);
    assert.equal(install.stdout, "");
    assert.equal(install.stderr, 'Error: invalid argument "--namespace" for "--timeout" flag: time: invalid duration "--namespace"\n');

    const templateWithGlobalFlag = spawnSync(process.execPath, [
      cliPath,
      "template",
      "preview",
      chartDirectory,
      "--server-side",
      "--kubeconfig",
      path.join(directory, "missing-config"),
    ], { encoding: "utf8" });
    assert.equal(templateWithGlobalFlag.status, 0);
    assert.equal(templateWithGlobalFlag.stderr, "");
    assert.match(templateWithGlobalFlag.stdout, /name: preview/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("applies Helm global flags before and after a command", () => {
  const environmentCases: readonly { readonly args: readonly string[]; readonly expected: string }[] = [
    { args: ["--namespace", "demo", "env", "HELM_NAMESPACE"], expected: "demo\n" },
    { args: ["--kubeconfig=/tmp/sample-kubeconfig", "env", "KUBECONFIG"], expected: "/tmp/sample-kubeconfig\n" },
    { args: ["--kube-context", "sample", "env", "HELM_KUBECONTEXT"], expected: "sample\n" },
    { args: ["--kube-token", "sample-token", "env", "HELM_KUBETOKEN"], expected: "sample-token\n" },
    { args: ["--kube-as-user", "sample-user", "env", "HELM_KUBEASUSER"], expected: "sample-user\n" },
    { args: ["--kube-as-group", "developers", "--kube-as-group=platform", "env", "HELM_KUBEASGROUPS"], expected: "developers,platform,developers,platform\n" },
    { args: ["--kube-apiserver", "https://cluster.example", "env", "HELM_KUBEAPISERVER"], expected: "https://cluster.example\n" },
    { args: ["--kube-ca-file", "/tmp/ca.pem", "env", "HELM_KUBECAFILE"], expected: "/tmp/ca.pem\n" },
    { args: ["--kube-tls-server-name", "api.example", "env", "HELM_KUBETLS_SERVER_NAME"], expected: "api.example\n" },
    { args: ["--kube-insecure-skip-tls-verify=false", "env", "HELM_KUBEINSECURE_SKIP_TLS_VERIFY"], expected: "false\n" },
    { args: ["--registry-config", "/tmp/registry.json", "env", "HELM_REGISTRY_CONFIG"], expected: "/tmp/registry.json\n" },
    { args: ["--repository-config", "/tmp/repositories.yaml", "env", "HELM_REPOSITORY_CONFIG"], expected: "/tmp/repositories.yaml\n" },
    { args: ["--repository-cache", "/tmp/repository-cache", "env", "HELM_REPOSITORY_CACHE"], expected: "/tmp/repository-cache\n" },
    { args: ["--content-cache", "/tmp/content-cache", "env", "HELM_CONTENT_CACHE"], expected: "/tmp/content-cache\n" },
    { args: ["--qps", "2.5", "--burst-limit=17", "env", "HELM_QPS"], expected: "2.50\n" },
    { args: ["--burst-limit", "17", "env", "HELM_BURST_LIMIT"], expected: "17\n" },
    { args: ["env", "HELM_QPS", "--qps=2.5"], expected: "2.50\n" },
    { args: ["env", "HELM_BURST_LIMIT", "--burst-limit", "17"], expected: "17\n" },
    { args: ["env", "HELM_NAMESPACE", "--namespace", "demo"], expected: "demo\n" },
    { args: ["env", "KUBECONFIG", "--kubeconfig=/tmp/after-kubeconfig"], expected: "/tmp/after-kubeconfig\n" },
    { args: ["env", "HELM_KUBECONTEXT", "--kube-context", "after-context"], expected: "after-context\n" },
    { args: ["env", "HELM_KUBETOKEN", "--kube-token=after-token"], expected: "after-token\n" },
    { args: ["env", "HELM_KUBEASUSER", "--kube-as-user", "after-user"], expected: "after-user\n" },
    { args: ["env", "HELM_KUBEASGROUPS", "--kube-as-group", "platform"], expected: "platform,platform\n" },
    { args: ["env", "HELM_KUBEAPISERVER", "--kube-apiserver=https://after.example"], expected: "https://after.example\n" },
    { args: ["env", "HELM_KUBECAFILE", "--kube-ca-file", "/tmp/after-ca.pem"], expected: "/tmp/after-ca.pem\n" },
    { args: ["env", "HELM_KUBETLS_SERVER_NAME", "--kube-tls-server-name", "after.example"], expected: "after.example\n" },
    { args: ["env", "HELM_KUBEINSECURE_SKIP_TLS_VERIFY", "--kube-insecure-skip-tls-verify=false"], expected: "false\n" },
    { args: ["env", "HELM_REGISTRY_CONFIG", "--registry-config", "/tmp/after-registry.json"], expected: "/tmp/after-registry.json\n" },
    { args: ["env", "HELM_REPOSITORY_CONFIG", "--repository-config=/tmp/after-repositories.yaml"], expected: "/tmp/after-repositories.yaml\n" },
    { args: ["env", "HELM_REPOSITORY_CACHE", "--repository-cache", "/tmp/after-repository-cache"], expected: "/tmp/after-repository-cache\n" },
    { args: ["env", "HELM_CONTENT_CACHE", "--content-cache=/tmp/after-content-cache"], expected: "/tmp/after-content-cache\n" },
    { args: ["env", "HELM_DEBUG", "--debug=false"], expected: "false\n" },
    { args: ["--debug", "env", "HELM_DEBUG"], expected: "true\n" },
    { args: ["--kube-insecure-skip-tls-verify", "env", "HELM_KUBEINSECURE_SKIP_TLS_VERIFY"], expected: "true\n" },
    { args: ["--namespace", "demo", "version", "--short"], expected: `v${packageVersion}\n` },
  ];
  for (const environmentCase of environmentCases) {
    assert.equal(execFileSync(process.execPath, [cliPath, ...environmentCase.args], { encoding: "utf8" }), environmentCase.expected);
  }

  const invalidColor = spawnSync(process.execPath, [cliPath, "--color", "ultraviolet", "version"], { encoding: "utf8" });
  assert.equal(invalidColor.status, 1);
  assert.equal(invalidColor.stderr, 'level=WARN msg="command failed" error="invalid color mode \\"ultraviolet\\": must be one of: never, auto, always"\n');

  const invalidQps = spawnSync(process.execPath, [cliPath, "env", "HELM_QPS", "--qps="], { encoding: "utf8" });
  assert.equal(invalidQps.status, 1);
  assert.equal(invalidQps.stderr, 'Error: invalid argument "" for "--qps" flag: strconv.ParseFloat: parsing "": invalid syntax\n');

  const invalidTrailingColor = spawnSync(process.execPath, [cliPath, "version", "--color=ultraviolet"], { encoding: "utf8" });
  assert.equal(invalidTrailingColor.status, 1);
  assert.equal(invalidTrailingColor.stderr, invalidColor.stderr);

  const invalidQpsRange = spawnSync(process.execPath, [cliPath, "--qps=1e100", "version"], { encoding: "utf8" });
  assert.equal(invalidQpsRange.status, 1);
  assert.equal(invalidQpsRange.stderr, 'Error: invalid argument "1e100" for "--qps" flag: strconv.ParseFloat: parsing "1e100": value out of range\n');

  const invalidBurst = spawnSync(process.execPath, [cliPath, "version", "--burst-limit=wat"], { encoding: "utf8" });
  assert.equal(invalidBurst.status, 1);
  assert.equal(invalidBurst.stderr, 'Error: invalid argument "wat" for "--burst-limit" flag: strconv.ParseInt: parsing "wat": invalid syntax\n');

  const invalidBurstRange = spawnSync(process.execPath, [cliPath, "--burst-limit=9223372036854775808", "version"], { encoding: "utf8" });
  assert.equal(invalidBurstRange.status, 1);
  assert.equal(invalidBurstRange.stderr, 'Error: invalid argument "9223372036854775808" for "--burst-limit" flag: strconv.ParseInt: parsing "9223372036854775808": value out of range\n');

  const invalidBoolean = spawnSync(process.execPath, [cliPath, "version", "--kube-insecure-skip-tls-verify=maybe"], { encoding: "utf8" });
  assert.equal(invalidBoolean.status, 1);
  assert.equal(invalidBoolean.stderr, 'Error: invalid argument "maybe" for "--kube-insecure-skip-tls-verify" flag: strconv.ParseBool: parsing "maybe": invalid syntax\n');

  assert.equal(execFileSync(process.execPath, [cliPath, "env", "HELM_QPS", "--qps=0x1p2"], { encoding: "utf8" }), "4.00\n");
  assert.equal(execFileSync(process.execPath, [cliPath, "env", "HELM_BURST_LIMIT", "--burst-limit=0x10"], { encoding: "utf8" }), "16\n");
  assert.equal(execFileSync(process.execPath, [cliPath, "env", "HELM_BURST_LIMIT", "--burst-limit=1_000"], { encoding: "utf8" }), "1000\n");
  assert.equal(execFileSync(process.execPath, [cliPath, "env", "HELM_BURST_LIMIT", "--burst-limit=9223372036854775807"], { encoding: "utf8" }), "9223372036854775807\n");

});

test("lint help and parsing are limited to options used by lint", () => {
  const help = execFileSync(process.execPath, [cliPath, "lint", "--help"], { encoding: "utf8" });
  assert.match(help, /--with-subcharts/u);
  assert.match(help, /--set-json/u);
  assert.doesNotMatch(help, /--show-only/u);

  const ignoredTemplateFlag = spawnSync(process.execPath, [cliPath, "lint", "--show-only=templates/config.yaml", "missing-chart"], { encoding: "utf8" });
  assert.equal(ignoredTemplateFlag.status, 1);
  assert.match(ignoredTemplateFlag.stderr, /^Error: unknown flag: --show-only\n/u);

  const supportedValueFlag = spawnSync(process.execPath, [cliPath, "lint", "--namespace", "demo"], { encoding: "utf8" });
  assert.equal(supportedValueFlag.status, 1);
  assert.equal(supportedValueFlag.stderr, 'Error: "helm lint" requires at least 1 argument\n\nUsage:  helm lint PATH [flags]\n');
});

test("list help exposes Helm release filters, output modes, and Kubernetes flags", () => {
  const help = execFileSync(process.execPath, [cliPath, "list", "--help"], { encoding: "utf8" });
  assert.match(help, /helm list \[flags\]/u);
  assert.match(help, /--selector string/u);
  assert.match(help, /--time-format string/u);
  assert.match(help, /--no-headers/u);
  assert.match(help, /--kube-as-group stringArray/u);
  assert.match(help, /--all-namespaces/u);
  assert.match(help, /--output format/u);
});

test("list validates color and output flags before opening a Kubernetes connection", () => {
  const invalidColor = spawnSync(process.execPath, [cliPath, "list", "--color=bright"], { encoding: "utf8" });
  assert.equal(invalidColor.status, 1);
  assert.equal(invalidColor.stderr, 'level=WARN msg="command failed" error="invalid color mode \\"bright\\": must be one of: never, auto, always"\n');

  const invalidOutput = spawnSync(process.execPath, [cliPath, "list", "--output=csv"], { encoding: "utf8" });
  assert.equal(invalidOutput.status, 1);
  assert.match(invalidOutput.stderr, /invalid argument "csv" for "-o, --output" flag: invalid format type/u);
});

test("history help and aliases expose the release history options", () => {
  const help = execFileSync(process.execPath, [cliPath, "history", "--help"], { encoding: "utf8" });
  assert.match(help, /helm history RELEASE_NAME \[flags\]/u);
  assert.match(help, /--show-rollback-revision/u);
  assert.match(help, /--max int/u);
  assert.match(help, /--kubeconfig string/u);
  assert.match(execFileSync(process.execPath, [cliPath, "help", "hist"], { encoding: "utf8" }), /history, hist/u);
  assert.match(execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" }), /history\s+fetch release history/u);
});

test("status help exposes revision and output options", () => {
  const help = execFileSync(process.execPath, [cliPath, "status", "--help"], { encoding: "utf8" });
  assert.match(help, /helm status RELEASE_NAME \[flags\]/u);
  assert.match(help, /--revision int/u);
  assert.match(help, /Allowed values: table, json, yaml/u);
  assert.match(execFileSync(process.execPath, [cliPath, "help", "status"], { encoding: "utf8" }), /helm status RELEASE_NAME/u);
});

test("status validates arguments and output before opening a Kubernetes connection", () => {
  const missingName = spawnSync(process.execPath, [cliPath, "status"], { encoding: "utf8" });
  assert.equal(missingName.status, 1);
  assert.equal(missingName.stderr, 'Error: "helm status" requires 1 argument\n\nUsage:  helm status RELEASE_NAME [flags]\n');
  const invalidOutput = spawnSync(process.execPath, [cliPath, "status", "sample", "--output=csv"], { encoding: "utf8" });
  assert.equal(invalidOutput.status, 1);
  assert.match(invalidOutput.stderr, /invalid argument "csv" for "-o, --output" flag: invalid format type/u);
});

test("history validates arguments and output before opening a Kubernetes connection", () => {
  const missingName = spawnSync(process.execPath, [cliPath, "history"], { encoding: "utf8" });
  assert.equal(missingName.status, 1);
  assert.equal(missingName.stderr, 'Error: "helm history" requires 1 argument\n\nUsage:  helm history RELEASE_NAME [flags]\n');

  const invalidOutput = spawnSync(process.execPath, [cliPath, "history", "sample", "--output=csv"], { encoding: "utf8" });
  assert.equal(invalidOutput.status, 1);
  assert.match(invalidOutput.stderr, /invalid argument "csv" for "-o, --output" flag: invalid format type/u);
});

test("get help describes release value, manifest, notes, and hook commands", () => {
  const help = execFileSync(process.execPath, [cliPath, "get", "--help"], { encoding: "utf8" });
  assert.match(help, /helm get \[command\]/u);
  assert.match(help, /-h, --help\s+help for get/u);
  assert.match(help, /values\s+download the values file/u);
  assert.match(help, /all\s+download all information/u);
  assert.match(help, /manifest\s+download the manifest/u);
  assert.match(help, /notes\s+download the notes/u);
  assert.match(help, /hooks\s+download all hooks/u);
  assert.match(help, /metadata\s+This command fetches metadata for a given release/u);
  assert.match(execFileSync(process.execPath, [cliPath, "get", "values", "--help"], { encoding: "utf8" }), /--all/u);
  assert.match(execFileSync(process.execPath, [cliPath, "get", "all", "--help"], { encoding: "utf8" }), /--template string/u);
  assert.match(execFileSync(process.execPath, [cliPath, "help", "get", "manifest"], { encoding: "utf8" }), /--revision int/u);

  const noSubcommand = spawnSync(process.execPath, [cliPath, "get"], { encoding: "utf8" });
  assert.equal(noSubcommand.status, 0);
  assert.equal(noSubcommand.stderr, "");
  assert.match(noSubcommand.stdout, /helm get \[command\]/u);
});

test("get validates command flags and release arguments before opening a Kubernetes connection", () => {
  const missingName = spawnSync(process.execPath, [cliPath, "get", "values"], { encoding: "utf8" });
  assert.equal(missingName.status, 1);
  assert.equal(missingName.stderr, 'Error: "helm get values" requires 1 argument\n\nUsage:  helm get values RELEASE_NAME [flags]\n');

  const invalidOutput = spawnSync(process.execPath, [cliPath, "get", "values", "sample", "--output=csv"], { encoding: "utf8" });
  assert.equal(invalidOutput.status, 1);
  assert.match(invalidOutput.stderr, /invalid argument "csv" for "-o, --output" flag: invalid format type/u);

  const wrongFlag = spawnSync(process.execPath, [cliPath, "get", "manifest", "sample", "--all"], { encoding: "utf8" });
  assert.equal(wrongFlag.status, 1);
  assert.match(wrongFlag.stderr, /unknown flag: --all/u);
});

test("release commands check Kubernetes reachability before storage and chart loading", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-release-reachability-"));
  const kubeConfigPath = path.join(directory, "kubeconfig");
  try {
    await writeFile(kubeConfigPath, [
      "apiVersion: v1",
      "kind: Config",
      "clusters:",
      "- name: test",
      "  cluster:",
      "    server: https://127.0.0.1:1",
      "    insecure-skip-tls-verify: true",
      "users:",
      "- name: test",
      "  user: {}",
      "contexts:",
      "- name: test",
      "  context:",
      "    cluster: test",
      "    user: test",
      "current-context: test",
      "",
    ].join("\n"));

    const expected = 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": dial tcp 127.0.0.1:1: connect: connection refused\n';
    const commandCases: readonly (readonly string[])[] = [
      ["list"],
      ["history", "sample"],
      ["get", "values", "sample"],
      ["upgrade", "--install", "sample", "/definitely-missing"],
    ];
    for (const args of commandCases) {
      const result = spawnSync(process.execPath, [cliPath, ...args, "--kubeconfig", kubeConfigPath], { encoding: "utf8" });
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stderr, expected, args.join(" "));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("matches Helm exec plugin failures during Kubernetes reachability checks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-kube-exec-errors-"));
  const kubeConfigPath = path.join(directory, "kubeconfig");
  const missingPluginPath = path.join(directory, "missing-exec-plugin");
  try {
    const outputPluginCase = (output: string, expectedDetail: string) => ({
      command: process.execPath,
      args: ["-e", `process.stdout.write(${JSON.stringify(output)})`],
      expectedDetail,
    });
    const pluginCases = [
      {
        command: process.execPath,
        args: ["-e", "process.stderr.write('plugin failed detail\\n'); process.exit(42)"],
        expectedDetail: `plugin failed detail\nError: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec: executable ${process.execPath} failed with exit code 42\n`,
      },
      {
        command: process.execPath,
        args: ["-e", "process.kill(process.pid, 'SIGTERM')"],
        expectedDetail: `Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec: executable ${process.execPath} failed with exit code -1\n`,
      },
      {
        command: missingPluginPath,
        args: [],
        expectedDetail: `Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec: fork/exec ${missingPluginPath}: no such file or directory\n`,
      },
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('')"],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec plugin is configured to use API version client.authentication.k8s.io/v1, plugin returned version client.authentication.k8s.io/__internal\n',
      },
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('not json')"],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: couldn\'t get version/kind; json parse error: json: cannot unmarshal string into Go value of type struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }\n',
      },
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('[]')"],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: couldn\'t get version/kind; json parse error: json: cannot unmarshal array into Go value of type struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }\n',
      },
      outputPluginCase(
        "42",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: couldn\'t get version/kind; json parse error: json: cannot unmarshal number into Go value of type struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }\n',
      ),
      outputPluginCase(
        "true",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: couldn\'t get version/kind; json parse error: json: cannot unmarshal bool into Go value of type struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }\n',
      ),
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('{')"],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: couldn\'t get version/kind; json parse error: unexpected end of JSON input\n',
      },
      {
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify("apiVersion: client.authentication.k8s.io/v1\nkind: ExecCredential\nstatus:\n  token: test-token\n")})`],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": dial tcp 127.0.0.1:1: connect: connection refused\n',
      },
      {
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify("{\"apiVersion\":\"wrong/v1\",\"kind\":\"ExecCredential\",\"status\":{}}")})`],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: no kind "ExecCredential" is registered for version "wrong/v1" in scheme "pkg/runtime/scheme.go:111"\n',
      },
      {
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify("{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\"}")})`],
        expectedDetail: 'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec plugin didn\'t return a status field\n',
      },
      outputPluginCase(
        "{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":\"bad\"}",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: json: cannot unmarshal string into Go struct field ExecCredential.status of type v1.ExecCredentialStatus\n',
      ),
      outputPluginCase(
        "{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":[]}",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: json: cannot unmarshal array into Go struct field ExecCredential.status of type v1.ExecCredentialStatus\n',
      ),
      outputPluginCase(
        "{\"apiVersion\":1,\"kind\":\"ExecCredential\",\"status\":{}}",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: couldn\'t get version/kind; json parse error: json: cannot unmarshal number into Go struct field .apiVersion of type string\n',
      ),
      outputPluginCase(
        "{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{\"token\":123}}",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: decoding stdout: json: cannot unmarshal number into Go struct field ExecCredentialStatus.status.token of type string\n',
      ),
      outputPluginCase(
        "{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{}}",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec plugin didn\'t return a token or cert/key pair\n',
      ),
      outputPluginCase(
        "{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{\"clientCertificateData\":\"cert\"}}",
        'Error: kubernetes cluster unreachable: Get "https://127.0.0.1:1/version": getting credentials: exec plugin returned only certificate or key, not both\n',
      ),
    ] as const;

    for (const { command, args, expectedDetail } of pluginCases) {
      await writeFile(kubeConfigPath, [
        "apiVersion: v1",
        "kind: Config",
        "clusters:",
        "- name: test",
        "  cluster:",
        "    server: https://127.0.0.1:1",
        "    insecure-skip-tls-verify: true",
        "users:",
        "- name: test",
        "  user:",
        "    exec:",
        "      apiVersion: client.authentication.k8s.io/v1",
        `      command: ${JSON.stringify(command)}`,
        "      args:",
        ...args.map((argument) => `      - ${JSON.stringify(argument)}`),
        "      interactiveMode: Never",
        "contexts:",
        "- name: test",
        "  context:",
        "    cluster: test",
        "    user: test",
        "current-context: test",
        "",
      ].join("\n"));

      const result = spawnSync(process.execPath, [cliPath, "list", "--kubeconfig", kubeConfigPath], { encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.equal(result.stderr, expectedDetail);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("lint accepts quiet and with-subcharts flags", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-lint-flags-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndependencies:\n  - name: dependent\n    version: 1.0.0\n");
    await writeFile(path.join(directory, "values.yaml"), "{}\n");
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample-config\n");
    const dependencyPath = path.join(directory, "charts", "dependent");
    await mkdir(dependencyPath, { recursive: true });
    await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: dependent\nversion: 1.0.0\n");
    await writeFile(path.join(dependencyPath, "values.yaml"), "{}\n");

    const result = spawnSync(process.execPath, [cliPath, "lint", directory, "--with-subcharts", "--quiet"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `==> Linting ${path.join(directory, "charts", "dependent")}\n[WARNING] templates/: directory does not exist\n\n2 chart(s) linted, 0 chart(s) failed\n`);

    const disabledFlags = spawnSync(process.execPath, [cliPath, "lint", "--quiet=false", "--with-subcharts=false", directory], { encoding: "utf8" });
    assert.equal(disabledFlags.status, 0);
    assert.equal(disabledFlags.stderr, "");
    assert.equal(disabledFlags.stdout, `==> Linting ${directory}\n[INFO] Chart.yaml: icon is recommended\n\n1 chart(s) linted, 0 chart(s) failed\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("lint renders charts for the selected namespace", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-lint-namespace-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "a.yaml"), '{{ fail (printf "%s in %s" .Release.Name .Release.Namespace) }}');
    const lint = (args: readonly string[], env: Readonly<Record<string, string>> = {}): string =>
      spawnSync(process.execPath, [cliPath, "lint", directory, ...args], { encoding: "utf8", env: { ...process.env, ...env } }).stderr;
    assert.match(lint([]), /message="test-release in default"/u);
    assert.match(lint(["--namespace", "one"], { HELM_NAMESPACE: "two" }), /message="test-release in one"/u);
    assert.match(lint([], { HELM_NAMESPACE: "two" }), /message="test-release in two"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("lint accepts multiple chart paths and aggregates strict failures", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-lint-multiple-"));
  const cleanChart = path.join(parent, "clean");
  const warningChart = path.join(parent, "warning");
  try {
    await mkdir(path.join(cleanChart, "templates"), { recursive: true });
    await writeFile(path.join(cleanChart, "Chart.yaml"), "apiVersion: v2\nname: clean\nversion: 1.2.3\n");
    await writeFile(path.join(cleanChart, "values.yaml"), "{}\n");
    await writeFile(path.join(cleanChart, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: clean-config\n");

    await mkdir(warningChart, { recursive: true });
    await writeFile(path.join(warningChart, "Chart.yaml"), "apiVersion: v2\nname: warning\nversion: 1.2.3\n");
    await writeFile(path.join(warningChart, "values.yaml"), "{}\n");

    const result = spawnSync(process.execPath, [cliPath, "lint", "--quiet", "--strict", cleanChart, warningChart], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, `==> Linting ${warningChart}\n[WARNING] templates/: directory does not exist\n\n`);
    assert.equal(result.stderr, "Error: 2 chart(s) linted, 1 chart(s) failed\n");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("lint reports missing charts with Helm-style loader errors", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-lint-missing-"));
  const missingChart = path.join(parent, "missing-chart");
  try {
    const result = spawnSync(process.execPath, [cliPath, "lint", "--quiet", missingChart], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, `==> Linting ${missingChart}\nError unable to check Chart.yaml file in chart: stat ${path.join(missingChart, "Chart.yaml")}: no such file or directory\n\n`);
    assert.equal(result.stderr, "Error: 1 chart(s) linted, 1 chart(s) failed\n");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("dependency commands use Helm's loader error when Chart.yaml is missing", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-dependency-missing-chart-yaml-"));
  try {
    for (const subcommand of ["list", "build", "update"]) {
      const result = spawnSync(process.execPath, [cliPath, "dependency", subcommand, directory], { encoding: "utf8" });
      assert.equal(result.status, 1, subcommand);
      assert.equal(result.stdout, "", subcommand);
      assert.equal(result.stderr, "Error: Chart.yaml file is missing\n", subcommand);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("show values preserves comments and the source YAML layout", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    const values = "# Preserve this comment\nsecond: 2\nfirst: 1\n";
    await writeFile(path.join(directory, "values.yaml"), values);

    const output = execFileSync(process.execPath, [cliPath, "show", "values", directory], { encoding: "utf8" });
    assert.equal(output, `${values}\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("show chart prints Helm metadata fields in sorted order", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndescription: Sample chart\nappVersion: 2.0.0\nkeywords:\n  - one\n  - two\nmaintainers:\n  - name: Alice\n    email: alice@example.test\nsources:\n  - https://source.test\ndependencies:\n  - name: child\n    version: \">=0.1.0\"\nunknownField: omit-me\n");
    await mkdir(path.join(directory, "templates"));

    const output = execFileSync(process.execPath, [cliPath, "show", "chart", directory], { encoding: "utf8" });
    assert.equal(output, "apiVersion: v2\nappVersion: 2.0.0\ndependencies:\n- name: child\n  repository: \"\"\n  version: '>=0.1.0'\ndescription: Sample chart\nkeywords:\n- one\n- two\nmaintainers:\n- email: alice@example.test\n  name: Alice\nname: sample\nsources:\n- https://source.test\nversion: 1.2.3\n\n");
    const missingValues = spawnSync(process.execPath, [cliPath, "show", "values", directory], { encoding: "utf8" });
    assert.equal(missingValues.status, 0);
    assert.equal(missingValues.stdout, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("show commands load remote charts and verify signed archives", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-show-remote-"));
  const chartArchive = await readFile(path.join(provenanceFixtureDirectory, "hashtest-1.2.3.tgz"));
  const provenance = await readFile(path.join(provenanceFixtureDirectory, "hashtest-1.2.3.tgz.prov"));
  const server = createServer((request, response) => {
    if (request.url === "/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end("apiVersion: v1\nentries:\n  hashtest:\n    - name: hashtest\n      version: 1.2.3\n      urls:\n        - hashtest-1.2.3.tgz\n");
    } else if (request.url === "/hashtest-1.2.3.tgz") response.writeHead(200).end(chartArchive);
    else if (request.url === "/hashtest-1.2.3.tgz.prov") response.writeHead(200).end(provenance);
    else response.writeHead(404).end("not found");
  });
  try {
    const repositoryUrl = await listen(server);
    const commonArguments = ["hashtest", "--repo", repositoryUrl, "--version", "1.2.3", "--repository-cache", path.join(root, "cache")];
    const chart = await runCli([cliPath, "show", "chart", ...commonArguments, "--verify", "--keyring", path.join(provenanceFixtureDirectory, "helm-test-key.pub")]);
    assert.equal(chart.status, 0);
    assert.match(chart.stdout, /name: hashtest/u);

    for (const subcommand of ["all", "crds", "readme", "values"]) {
      const result = await runCli([cliPath, "show", subcommand, ...commonArguments]);
      assert.equal(result.status, 0, result.stderr);
      if (subcommand === "values") assert.notEqual(result.stdout, "");
    }
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("template renders a chart from an HTTP repository", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-remote-"));
  const chartDirectory = path.join(root, "sample");
  await mkdir(path.join(chartDirectory, "templates"), { recursive: true });
  await writeFile(path.join(chartDirectory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
  await writeFile(path.join(chartDirectory, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n  source: remote\n");
  const archivePath = await packageChart(chartDirectory, { destination: root });
  const chartArchive = await readFile(archivePath);
  const digest = createHash("sha256").update(chartArchive).digest("hex");
  let chartArchiveRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/index.yaml") {
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end(`apiVersion: v1\nentries:\n  sample:\n    - name: sample\n      version: 1.2.3\n      digest: ${digest}\n      urls:\n        - sample-1.2.3.tgz\n`);
    } else if (request.url === "/sample-1.2.3.tgz") {
      chartArchiveRequests += 1;
      response.writeHead(200).end(chartArchive);
    } else response.writeHead(404).end("not found");
  });
  try {
    const repositoryUrl = await listen(server);
    const contentCache = path.join(root, "content-cache");
    const repositoryCache = path.join(root, "cache");
    const result = await runCli([
      cliPath,
      "template",
      "preview",
      "sample",
      "--repo",
      repositoryUrl,
      "--version",
      "1.2.3",
      "--repository-cache",
      repositoryCache,
      "--content-cache",
      contentCache,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /name: preview/u);
    assert.match(result.stdout, /source: remote/u);
    assert.equal(chartArchiveRequests, 1);

    const repeatedResult = await runCli([
      cliPath,
      "template",
      "preview",
      "sample",
      "--repo",
      repositoryUrl,
      "--version",
      "1.2.3",
      "--repository-cache",
      repositoryCache,
      "--content-cache",
      contentCache,
    ]);
    assert.equal(repeatedResult.status, 0, repeatedResult.stderr);
    assert.match(repeatedResult.stdout, /source: remote/u);
    // Like Helm, "--repo" does not look for the digest of the index in the cache.
    assert.equal(chartArchiveRequests, 2);

    const directUrl = await runCli([cliPath, "template", "preview", `${repositoryUrl}/sample-1.2.3.tgz`, "--content-cache", contentCache]);
    assert.equal(directUrl.status, 0, directUrl.stderr);
    assert.match(directUrl.stdout, /source: remote/u);
    assert.equal(chartArchiveRequests, 3);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("template accepts Helm install flags", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-flags-"));
  const chartDirectory = path.join(root, "sample");
  const apiRequests: string[] = [];
  const server = createServer((request, response) => {
    const requestPath = new URL(request.url ?? "/", "http://localhost").pathname;
    apiRequests.push(requestPath);
    if (requestPath === "/version") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ major: "1", minor: "31", gitVersion: "v1.31.0" }));
    } else if (requestPath === "/api") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ versions: ["v1"] }));
    } else if (requestPath === "/apis") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ groups: [] }));
    } else if (requestPath === "/openapi/v2") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        swagger: "2.0",
        definitions: {
          "io.k8s.api.core.v1.ConfigMap": {
            type: "object",
            "x-kubernetes-group-version-kind": [{ group: "", version: "v1", kind: "ConfigMap" }],
            properties: { apiVersion: { type: "string" }, kind: { type: "string" }, metadata: { type: "object" } },
          },
        },
      }));
    } else if (requestPath === "/api/v1") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        apiVersion: "v1",
        kind: "APIResourceList",
        groupVersion: "v1",
        resources: [{ name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", verbs: ["get"] }],
      }));
    } else {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "NotFound", code: 404 }));
    }
  });
  try {
    await mkdir(path.join(chartDirectory, "templates"), { recursive: true });
    await writeFile(path.join(chartDirectory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(chartDirectory, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\n");
    const apiServer = await listen(server);
    const kubeConfigPath = path.join(root, "kubeconfig");
    await writeFile(kubeConfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: ${apiServer}\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user: {}\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n`);

    const result = await runCli([
      cliPath,
      "template",
      "--generate-name",
      chartDirectory,
      "--dry-run=server",
      "--create-namespace",
      "--description",
      "preview",
      "--force-conflicts",
      "--labels",
      "team=platform",
      "--replace",
      "--rollback-on-failure",
      "--server-side=false",
      "--skip-crds",
      "--take-ownership",
      "--wait=legacy",
      "--wait-for-jobs",
      "--kubeconfig",
      kubeConfigPath,
    ]);
    assert.equal(result.status, 0, result.stderr);
    // Helm ignores the generated name when it renders templates.
    assert.match(result.stdout, /name: release-name/u);

    const requestsBeforeValidate = apiRequests.length;
    const validated = await runCli([cliPath, "template", chartDirectory, "--validate", "--kubeconfig", kubeConfigPath]);
    assert.equal(validated.status, 0, validated.stderr);
    assert.match(validated.stderr, /^Flag --validate has been deprecated, use '--dry-run=server' instead\n/u);
    assert.ok(apiRequests.length > requestsBeforeValidate);

    const disabledValidate = await runCli([cliPath, "template", chartDirectory, "--validate=false"]);
    assert.equal(disabledValidate.status, 0, disabledValidate.stderr);
    assert.match(disabledValidate.stderr, /^Flag --validate has been deprecated, use '--dry-run=server' instead\n/u);

    const conflictingDryRun = await runCli([
      cliPath, "template", chartDirectory, "--validate", "--dry-run=client", "--kubeconfig", kubeConfigPath,
    ]);
    assert.equal(conflictingDryRun.status, 1);
    assert.match(conflictingDryRun.stderr, /Flag --validate has been deprecated/u);
    assert.match(conflictingDryRun.stderr, /if any flags in the group \[validate dry-run\] are set none of the others can be; \[dry-run validate\] were all set/u);

    const bareDryRun = await runCli([cliPath, "template", chartDirectory, "--dry-run"]);
    assert.equal(bareDryRun.status, 0, bareDryRun.stderr);
    assert.match(bareDryRun.stderr, /^level=WARN msg="--dry-run is deprecated and should be replaced with '--dry-run=client'"\n/u);
    const numericDryRun = await runCli([cliPath, "template", chartDirectory, "--dry-run=1"]);
    assert.equal(numericDryRun.status, 0, numericDryRun.stderr);
    assert.match(numericDryRun.stderr, /^level=WARN msg="boolean '--dry-run=1' flag is deprecated and must be replaced with '--dry-run=client'"\n/u);
    const falseDryRun = await runCli([cliPath, "template", chartDirectory, "--dry-run=0"]);
    assert.equal(falseDryRun.status, 1);
    assert.match(falseDryRun.stderr, /invalid dry-run value \("0"\). Must be "server" or "client"/u);

    const conflictingName = await runCli([cliPath, "template", "explicit", chartDirectory, "--generate-name"]);
    assert.equal(conflictingName.status, 1);
    assert.match(conflictingName.stderr, /cannot set --generate-name and also specify a name/u);
  } finally {
    if (server.listening) await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("template updates missing local dependencies before rendering", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-dependencies-"));
  const chartPath = path.join(root, "parent");
  const dependencyPath = path.join(root, "dependency");
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await mkdir(dependencyPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: ^1.0.0\n    repository: file://../dependency\n");
    await writeFile(path.join(chartPath, "templates", "configmap.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: parent\n");
    await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.2.3\n");

    const withoutUpdate = await runCli([cliPath, "template", "parent", chartPath]);
    assert.equal(withoutUpdate.status, 1);
    assert.match(withoutUpdate.stderr, /missing in charts\/ directory: child/u);

    const withUpdate = await runCli([cliPath, "template", "parent", chartPath, "--dependency-update"]);
    assert.equal(withUpdate.status, 0, withUpdate.stderr);
    assert.match(withUpdate.stdout, /name: parent/u);
    assert.equal((await readFile(path.join(chartPath, "Chart.lock"), "utf8")).includes("child"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("template help lists chart and install flags", () => {
  const help = execFileSync(process.execPath, [cliPath, "template", "--help"], { encoding: "utf8" });
  for (const flag of [
    "--create-namespace",
    "--dependency-update",
    "--description",
    "--dry-run",
    "--force-conflicts",
    "--force-replace",
    "--generate-name",
    "--labels",
    "--rollback-on-failure",
    "--server-side",
    "--skip-crds",
    "--take-ownership",
    "--wait-for-jobs",
    "--repo",
    "--verify",
  ]) assert.match(help, new RegExp(flag, "u"));
  assert.match(help, /--pass-credentials-all\s+pass --username\/--password credentials across all registries\/repositories/u);
});

test("command and subcommand help include inherited Helm global flags", () => {
  const helpCases: readonly (readonly string[])[] = [
    ["pull", "--help"],
    ["push", "--help"],
    ["verify", "--help"],
    ["repo", "add", "--help"],
    ["search", "repo", "--help"],
    ["registry", "login", "--help"],
    ["get", "all", "--help"],
    ["plugin", "list", "--help"],
  ];
  for (const args of helpCases) {
    const help = execFileSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
    assert.match(help, /Global Flags/u, args.join(" "));
    assert.match(help, /--qps float32/u, args.join(" "));
  }
});

test("show prints chart readmes, CRDs, and combined chart content", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-show-all-"));
  try {
    await mkdir(path.join(directory, "crds"));
    await mkdir(path.join(directory, "charts", "child", "crds"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.yaml"), "default: true\n");
    await writeFile(path.join(directory, "README.MD"), "# Overview\n");
    await writeFile(path.join(directory, "crds", "root.yaml"), "---\napiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\n");
    await writeFile(path.join(directory, "crds", "ignored.txt"), "ignored\n");
    await writeFile(path.join(directory, "charts", "child", "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "charts", "child", "crds", "child.json"), "{\"apiVersion\":\"example/v1\",\"kind\":\"Child\"}\n");

    const readme = spawnSync(process.execPath, [cliPath, "show", "readme", directory], { encoding: "utf8" });
    assert.equal(readme.status, 0);
    assert.equal(readme.stdout, "# Overview\n\n");

    const crds = spawnSync(process.execPath, [cliPath, "show", "crds", directory], { encoding: "utf8" });
    assert.equal(crds.status, 0);
    assert.equal(crds.stdout, "---\napiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\n\n---\n{\"apiVersion\":\"example/v1\",\"kind\":\"Child\"}\n\n");

    const all = spawnSync(process.execPath, [cliPath, "show", "all", directory], { encoding: "utf8" });
    assert.equal(all.status, 0);
    assert.equal(all.stdout, "apiVersion: v2\nname: sample\nversion: 1.2.3\n\n---\ndefault: true\n\n---\n# Overview\n\n---\napiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\n\n---\n{\"apiVersion\":\"example/v1\",\"kind\":\"Child\"}\n\n");

    const alias = spawnSync(process.execPath, [cliPath, "inspect", "readme", directory], { encoding: "utf8" });
    assert.equal(alias.status, 0);
    assert.equal(alias.stdout, readme.stdout);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template accepts comma-separated API versions and keeps duplicates", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "caps.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: caps\ndata:\n  has: {{ .Capabilities.APIVersions.Has \"custom/v1\" | quote }}\n  count: {{ len .Capabilities.APIVersions | quote }}\n");

    const output = execFileSync(process.execPath, [cliPath, "template", "demo", directory, "--api-versions=custom/v1,custom/v1", "--disable-openapi-validation"], { encoding: "utf8" });
    assert.match(output, /has: "true"/u);
    assert.match(output, /count: "59"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template merges value flags in Helm precedence order", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-values-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.yaml"), "value: from-file\n");
    const contentPath = path.join(directory, "content.txt");
    await writeFile(contentPath, "file contents\n");
    await writeFile(path.join(directory, "templates", "values.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: values\ndata:\n  value: {{ .Values.value | quote }}\n  stringValue: {{ .Values.stringValue | quote }}\n  jsonValue: {{ .Values.object.enabled | quote }}\n  fileValue: {{ .Values.fileValue | quote }}\n  literalValue: {{ .Values.literalValue | quote }}\n");

    const output = execFileSync(process.execPath, [
      cliPath,
      "template",
      "demo",
      directory,
      "--set",
      "value=from-set",
      "-f",
      path.join(directory, "values.yaml"),
      "--set-string",
      "stringValue=001",
      "--set-json",
      'object={"enabled":true}',
      "--set-file",
      `fileValue=${contentPath}`,
      "--set-literal",
      "literalValue=plain-value",
    ], { encoding: "utf8" });
    assert.match(output, /value: "from-set"/u);
    assert.match(output, /stringValue: "001"/u);
    assert.match(output, /jsonValue: "true"/u);
    assert.match(output, /fileValue: "file contents\\n"/u);
    assert.match(output, /literalValue: "plain-value"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template keeps a terminal empty set-file value like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-set-file-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "values.yaml"), "{{ toJson .Values }}\n");
    const result = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--set-file", "empty="], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /\{"empty":""\}/u);
    assert.equal(result.stderr, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template preserves prototype-shaped chart values like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-proto-values-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.yaml"), '{"__proto__":{"polluted":true,"nested":{"before":1}}}\n');
    await writeFile(path.join(directory, "override.yaml"), '{"__proto__":{"also":true,"nested":{"after":2}}}\n');
    await writeFile(path.join(directory, "templates", "values.yaml"), "{{ toJson .Values }}\n");
    const result = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "-f", path.join(directory, "values.yaml"), "-f", path.join(directory, "override.yaml")], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /\{"__proto__":\{"also":true,"nested":\{"after":2,"before":1\},"polluted":true\}\}/u);
    assert.equal(result.stderr, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template reports overflowing --set-json numbers like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-set-json-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    const assignment = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--set-json", "overflow=1e309"], { encoding: "utf8" });
    assert.equal(assignment.status, 1);
    assert.equal(assignment.stdout, "");
    assert.equal(assignment.stderr, "Error: failed parsing --set-json data overflow=1e309\n");

    const object = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--set-json", '{"overflow":1e309}'], { encoding: "utf8" });
    assert.equal(object.status, 1);
    assert.equal(object.stdout, "");
    assert.equal(object.stderr, 'Error: failed parsing --set-json data JSON: {"overflow":1e309}\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template validates rendered documents and debug prints invalid YAML", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-debug-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: broken\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "plain.tpl"), "Hello world\n");
    const debugLogs = `level=DEBUG msg="Original chart version" version=""\nlevel=DEBUG msg="Chart path" path=${directory}\nlevel=DEBUG msg="number of dependencies in the chart" chart=broken dependencies=0\n`;

    const failed = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.equal(failed.stderr, "Error: YAML parse error on broken/templates/plain.tpl: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal string into Go value of type util.SimpleHead\n\nUse --debug flag to render out invalid YAML\n");

    const debug = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--debug"], { encoding: "utf8" });
    assert.equal(debug.status, 1);
    assert.equal(debug.stdout, "---\n# Source: broken/templates/plain.tpl\nHello world\n");
    assert.equal(debug.stderr, `${debugLogs}Error: YAML parse error on broken/templates/plain.tpl: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal string into Go value of type util.SimpleHead\n`);

    const debugBeforeCommand = spawnSync(process.execPath, [cliPath, "--debug", "template", "demo", directory], { encoding: "utf8" });
    assert.equal(debugBeforeCommand.status, 1);
    assert.equal(debugBeforeCommand.stdout, "---\n# Source: broken/templates/plain.tpl\nHello world\n");
    assert.equal(debugBeforeCommand.stderr, `${debugLogs}Error: YAML parse error on broken/templates/plain.tpl: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal string into Go value of type util.SimpleHead\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template debug output includes schema validation details", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-debug-schema-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: debug-schema\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "values.schema.json"), "{}\n");
    await writeFile(path.join(directory, "values.yaml"), "{}\n");
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: debug-schema\n");

    const result = spawnSync(process.execPath, [cliPath, "template", directory, "--debug"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, `level=DEBUG msg="Original chart version" version=""\nlevel=DEBUG msg="Chart path" path=${directory}\nlevel=DEBUG msg="chart name" chart-name=debug-schema\nlevel=DEBUG msg="unmarshalled JSON schema" schema=${JSON.stringify("{}\n")}\nlevel=DEBUG msg="number of dependencies in the chart" chart=debug-schema dependencies=0\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template reports parser failures with Helm source locations", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-parse-errors-"));
  const templateName = "broken/templates/error.yaml";
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: broken\nversion: 1.2.3\n");
    await writeFile(
      path.join(directory, "templates", "error.yaml"),
      "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ if false }}{{$missing}}{{ end }}\n",
    );
    const debugLogs = `level=DEBUG msg="Original chart version" version=""\nlevel=DEBUG msg="Chart path" path=${directory}\nlevel=DEBUG msg="number of dependencies in the chart" chart=broken dependencies=0\n`;

    const failed = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.equal(failed.stderr, `Error: parse error at (${templateName}:4): undefined variable "$missing"\n\nUse --debug flag to render out invalid YAML\n`);

    const debug = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--debug"], { encoding: "utf8" });
    assert.equal(debug.status, 1);
    assert.equal(debug.stdout, "\n");
    assert.equal(debug.stderr, `${debugLogs}Error: parse error at (${templateName}:4): undefined variable "$missing"\n`);

    await writeFile(path.join(directory, "templates", "error.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ if false }}{{ missingFunction }}{{ end }}\n");
    const unknownFunction = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(unknownFunction.status, 1);
    assert.equal(unknownFunction.stdout, "");
    assert.equal(
      unknownFunction.stderr,
      `Error: parse error at (${templateName}:4): function "missingFunction" not defined\n\nUse --debug flag to render out invalid YAML\n`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template reports tpl parse failures like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-tpl-parse-errors-"));
  const templateName = "demo/templates/test.yaml";
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: demo\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "values.yaml"), 'dynamic: "{{ missingFunction }}"\n');
    await writeFile(
      path.join(directory, "templates", "test.yaml"),
      "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\ndata:\n  value: {{ tpl .Values.dynamic . | quote }}\n",
    );

    const result = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      `Error: template: ${templateName}:6:12: executing "${templateName}" at <tpl .Values.dynamic .>: error calling tpl: cannot parse template "{{ missingFunction }}": template: gotpl:1: function "missingFunction" not defined\n\nUse --debug flag to render out invalid YAML\n`,
    );

    await writeFile(path.join(directory, "values.yaml"), 'dynamic: "{{ if true }}"\n');
    const missingEnd = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(missingEnd.status, 1);
    assert.equal(missingEnd.stdout, "");
    assert.equal(
      missingEnd.stderr,
      `Error: template: ${templateName}:6:12: executing "${templateName}" at <tpl .Values.dynamic .>: error calling tpl: cannot parse template "{{ if true }}": template: gotpl:1: unexpected EOF\n\nUse --debug flag to render out invalid YAML\n`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template command formats execution failures like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-errors-"));
  const templatePath = path.join(directory, "templates", "error.yaml");
  const templateName = "broken/templates/error.yaml";
  try {
    await mkdir(path.dirname(templatePath));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: broken\nversion: 1.2.3\n");

    const cases = [
      {
        source: '{{ fail "broken" }}',
        stderr: `Error: execution error at (${templateName}:1:3): broken\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{ fail "a" "b" }}',
        stderr: `Error: ${templateName}:1:3\n  executing "${templateName}" at <fail>:\n    wrong number of args for fail: want 1 got 2\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{ required "value is required" .Values.missing }}',
        stderr: `Error: execution error at (${templateName}:1:3): value is required\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{ required "broken" .Values.value | repeat 0 }}',
        stderr: `Error: execution error at (${templateName}:1:3): broken\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{ repeat 1 "ok" | repeat -1 }}',
        stderr: `Error: template: ${templateName}:1:19: executing "${templateName}" at <repeat -1>: error calling repeat: strings: negative Repeat count\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{ repeat 1 "ok" | repeat 0 "x" }}',
        stderr: `Error: ${templateName}:1:19\n  executing "${templateName}" at <repeat>:\n    wrong number of args for repeat: want 2 got 3\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{ indent -1 "x" }}',
        stderr: `Error: template: ${templateName}:1:3: executing "${templateName}" at <indent -1 "x">: error calling indent: strings: negative Repeat count\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: '{{- $value := dict -}}{{- $_ := set $value "self" $value -}}{{ mustToYaml $value }}',
        stderr: `Error: template: ${templateName}:1:63: executing "${templateName}" at <mustToYaml $value>: error calling mustToYaml: error marshaling into JSON: json: unsupported value: encountered a cycle via map[string]interface {}\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ .Values.missing.child }}",
        stderr: `Error: ${templateName}:1:10\n  executing "${templateName}" at <.Values.missing.child>:\n    nil pointer evaluating interface {}.child\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ 1 | b64enc }}",
        stderr: `Error: ${templateName}:1:7\n  executing "${templateName}" at <b64enc>:\n    wrong type for value; expected string; got int\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ 1 | b64enc | upper }}",
        stderr: `Error: ${templateName}:1:7\n  executing "${templateName}" at <b64enc>:\n    wrong type for value; expected string; got int\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ b64enc 1 }}",
        stderr: `Error: ${templateName}:1:10\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ upper (b64enc 1) | trim }}",
        stderr: `Error: ${templateName}:1:17\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ if b64enc 1 }}x{{ end }}",
        stderr: `Error: ${templateName}:1:13\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ if false }}x{{ else if b64enc 1 }}y{{ end }}",
        stderr: `Error: ${templateName}:1:33\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ with b64enc 1 }}x{{ end }}",
        stderr: `Error: ${templateName}:1:15\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ range b64enc 1 }}x{{ end }}",
        stderr: `Error: ${templateName}:1:16\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
      {
        source: "{{ $value := b64enc 1 }}",
        stderr: `Error: ${templateName}:1:20\n  executing "${templateName}" at <1>:\n    expected string; found 1\n\nUse --debug flag to render out invalid YAML\n`,
      },
    ];

    for (const { source, stderr } of cases) {
      await writeFile(templatePath, source);
      const result = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
      assert.equal(result.status, 1, source);
      assert.equal(result.stdout, "", source);
      assert.equal(result.stderr, stderr, source);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template command preserves nested include traces like Helm", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-nested-errors-"));
  const templateName = "nested-helper-functions/templates/svc.yaml";
  try {
    await mkdir(path.join(directory, "templates"));
    await mkdir(path.join(directory, "charts", "common", "templates"), { recursive: true });
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: nested-helper-functions\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "charts", "common", "Chart.yaml"), "apiVersion: v2\nname: common\nversion: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "svc.yaml"), 'name: {{ include "nested_helper.name" . }}\n');
    await writeFile(
      path.join(directory, "templates", "_helpers_1.tpl"),
      '{{- define "nested_helper.name" -}}{{- include "common.names.get_name" . -}}{{- end -}}\n',
    );
    await writeFile(
      path.join(directory, "charts", "common", "templates", "_helpers_2.tpl"),
      '{{- define "common.names.get_name" -}}{{- .Values.nonexistant.key | trunc 63 | trimSuffix "-" -}}{{- end -}}\n',
    );

    const nested = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(nested.status, 1);
    assert.equal(nested.stdout, "");
    const nestedExpected = [
      `Error: ${templateName}:1:9`,
      `  executing "${templateName}" at <include "nested_helper.name" .>:`,
      "    error calling include:",
      "nested-helper-functions/templates/_helpers_1.tpl:1:39",
      '  executing "nested_helper.name" at <include "common.names.get_name" .>:',
      "    error calling include:",
      "nested-helper-functions/charts/common/templates/_helpers_2.tpl:1:49",
      '  executing "common.names.get_name" at <.Values.nonexistant.key>:',
      "    nil pointer evaluating interface {}.key",
      "",
      "Use --debug flag to render out invalid YAML",
      "",
    ].join("\n");
    assert.equal(nested.stderr, nestedExpected);

    await writeFile(path.join(directory, "templates", "svc.yaml"), 'name: {{ include "helper.missing" . }}\n');
    const missing = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    const missingExpected = [
      `Error: ${templateName}:1:9`,
      `  executing "${templateName}" at <include "helper.missing" .>:`,
      "    error calling include:",
      'template: no template "helper.missing" associated with template "gotpl"',
      "",
      "Use --debug flag to render out invalid YAML",
      "",
    ].join("\n");
    assert.equal(missing.stderr, missingExpected);

    await writeFile(path.join(directory, "templates", "svc.yaml"), 'name: {{ include "nested_helper.name" . }}\n');
    await writeFile(
      path.join(directory, "templates", "_helpers_1.tpl"),
      '{{- define "nested_helper.name" -}}{{ fail "bad" }}{{- end -}}\n',
    );
    const failed = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.equal(
      failed.stderr,
      `Error: execution error at (${templateName}:1:9): bad\n\nUse --debug flag to render out invalid YAML\n`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template uses an inherited namespace before or after the command name", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-namespace-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: namespace-check\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: namespace-check\n  namespace: {{ .Release.Namespace }}\n");

    const before = execFileSync(process.execPath, [cliPath, "--namespace", "before", "template", "demo", directory], { encoding: "utf8" });
    const after = execFileSync(process.execPath, [cliPath, "template", "demo", directory, "--namespace=after"], { encoding: "utf8" });
    assert.match(before, /namespace: before/u);
    assert.match(after, /namespace: after/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template checks dependencies and values schemas before rendering", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-preflight-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndependencies:\n  - name: missing-child\n    version: 1.0.0\n");
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n");

    const missing = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /missing in charts\/ directory: missing-child/u);

    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.schema.json"), JSON.stringify({ type: "object", required: ["replicas"] }));
    const invalid = spawnSync(process.execPath, [cliPath, "template", "demo", directory], { encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(invalid.stderr, "Error: values don't meet the specifications of the schema(s) in the following chart(s):\nsample:\n- at '': missing property 'replicas'\n\n");

    const skipped = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--skip-schema-validation"], { encoding: "utf8" });
    assert.equal(skipped.status, 0);
    assert.match(skipped.stdout, /# Source: sample\/templates\/config.yaml/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template includes CRDs, selects paths, skips tests, and exposes upgrade mode", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-template-flags-"));
  try {
    await mkdir(path.join(directory, "crds"));
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "crds", "example.yaml"), "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: examples.test.io\n");
    await writeFile(path.join(directory, "templates", "upgrade.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: upgrade\ndata:\n  install: {{ .Release.IsInstall | quote }}\n  upgrade: {{ .Release.IsUpgrade | quote }}\n");
    await writeFile(path.join(directory, "templates", "test-hook.yaml"), "apiVersion: v1\nkind: Pod\nmetadata:\n  name: test-hook\n  annotations:\n    helm.sh/hook: test\n");
    await writeFile(path.join(directory, "templates", "pre-install-hook.yaml"), "apiVersion: v1\nkind: Pod\nmetadata:\n  name: pre-install-hook\n  annotations:\n    helm.sh/hook: pre-install\n");

    const included = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--include-crds"], { encoding: "utf8" });
    assert.equal(included.status, 0);
    assert.ok(included.stdout.indexOf("sample/crds/example.yaml") < included.stdout.indexOf("sample/templates/upgrade.yaml"));
    assert.match(included.stdout, /sample\/templates\/test-hook.yaml/u);

    const selected = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--include-crds", "--skip-tests", "--is-upgrade", "--show-only", "templates/upgrade.yaml"], { encoding: "utf8" });
    assert.equal(selected.status, 0);
    assert.match(selected.stdout, /install: "false"/u);
    assert.match(selected.stdout, /upgrade: "true"/u);
    assert.ok(selected.stdout.endsWith("\n\n"));
    assert.doesNotMatch(selected.stdout, /crds\/example.yaml|test-hook/u);

    const selectedTestHook = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--show-only", "templates/test-hook.yaml"], { encoding: "utf8" });
    assert.equal(selectedTestHook.status, 0);
    assert.equal(selectedTestHook.stdout, "---\n# Source: sample/templates/test-hook.yaml\napiVersion: v1\nkind: Pod\nmetadata:\n  name: test-hook\n  annotations:\n    helm.sh/hook: test\n\n\n");

    const noHooks = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--no-hooks"], { encoding: "utf8" });
    assert.equal(noHooks.status, 0);
    assert.match(noHooks.stdout, /name: upgrade/u);
    assert.doesNotMatch(noHooks.stdout, /test-hook|pre-install-hook/u);

    const selectedHook = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--no-hooks", "--show-only", "templates/pre-install-hook.yaml"], { encoding: "utf8" });
    assert.equal(selectedHook.status, 1);
    assert.equal(selectedHook.stderr, "Error: could not find template templates/pre-install-hook.yaml in chart\n");

    const missing = spawnSync(process.execPath, [cliPath, "template", "demo", directory, "--show-only", "templates/absent.yaml"], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.equal(missing.stderr, "Error: could not find template templates/absent.yaml in chart\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template derives the release name from a Sprig name template", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-name-template-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "release.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name | quote }}\n");

    const templated = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", 'preview-{{ b64enc "ABC" | lower }}'], { encoding: "utf8" });
    assert.equal(templated.status, 0);
    assert.match(templated.stdout, /name: "preview-qujd"/u);

    const inline = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template=inline-preview"], { encoding: "utf8" });
    assert.equal(inline.status, 0);
    assert.match(inline.stdout, /name: "inline-preview"/u);

    const invalidName = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", '{{ "UPPER" }}'], { encoding: "utf8" });
    const invalidNameDetail = 'release name "UPPER": invalid release name, must match regex ^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$ and the length must not be longer than 53';
    assert.equal(invalidName.status, 1);
    assert.equal(invalidName.stderr, `level=ERROR msg="release name check failed" error=${JSON.stringify(invalidNameDetail)}\nError: release name check failed: ${invalidNameDetail}\n`);

    const missingNameFields = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", "{{ .Chart.Name }}"], { encoding: "utf8" });
    const missingNameFieldsDetail = 'release name "<no value>": invalid release name, must match regex ^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$ and the length must not be longer than 53';
    assert.equal(missingNameFields.status, 1);
    assert.equal(missingNameFields.stderr, `level=ERROR msg="release name check failed" error=${JSON.stringify(missingNameFieldsDetail)}\nError: release name check failed: ${missingNameFieldsDetail}\n`);

    const emptyName = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", '{{ "" }}'], { encoding: "utf8" });
    assert.equal(emptyName.status, 1);
    assert.equal(emptyName.stderr, 'level=ERROR msg="release name check failed" error="release name \\\"\\\": no name provided"\nError: release name check failed: release name "": no name provided\n');

    const pluginsDirectory = path.join(directory, "plugins");
    await mkdir(pluginsDirectory);
    const missingRenderer = spawnSync(process.execPath, [cliPath, "template", path.join(directory, "missing-chart"), "--post-renderer", "absent"], {
      encoding: "utf8",
      env: { ...process.env, HELM_PLUGINS: pluginsDirectory },
    });
    assert.equal(missingRenderer.status, 1);
    assert.equal(missingRenderer.stderr, 'Error: invalid argument "absent" for "--post-renderer" flag: plugin: {Name:absent Type:postrenderer/v1} not found\n');

    // A localhost lookup may return ::1. Colons are invalid in release names.
    const dnsTemplate = 'dns-{{ getHostByName "localhost" | replace ":" "x" }}';
    const dns = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", dnsTemplate, "--enable-dns"], { encoding: "utf8" });
    assert.equal(dns.status, 0);
    assert.match(dns.stdout, /name: "dns-(?:127\.0\.0\.1|xx1)"/u);

    const defaultDns = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", dnsTemplate], { encoding: "utf8" });
    assert.equal(defaultDns.status, 0);
    assert.match(defaultDns.stdout, /name: "dns-(?:127\.0\.0\.1|xx1)"/u);

    const failedDns = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", 'dns-{{ getHostByName "helm-typescript-no-such-host.invalid" }}'], { encoding: "utf8" });
    assert.equal(failedDns.status, 1);
    assert.equal(failedDns.stderr, 'Error: template: name-template:1:7: executing "name-template" at <getHostByName "helm-typescript-no-such-host.invalid">: error calling getHostByName: invalid argument to Intn\n');

    const invalidDnsArgument = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", "{{ getHostByName 42 }}"], { encoding: "utf8" });
    assert.equal(invalidDnsArgument.status, 1);
    assert.equal(invalidDnsArgument.stderr, 'Error: template: name-template:1:17: executing "name-template" at <42>: expected string; found 42\n');

    const nilDnsArgument = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", "{{ getHostByName nil }}"], { encoding: "utf8" });
    assert.equal(nilDnsArgument.status, 1);
    assert.equal(nilDnsArgument.stderr, 'Error: template: name-template:1:17: executing "name-template" at <nil>: cannot assign nil to string\n');

    const conflict = spawnSync(process.execPath, [cliPath, "template", "explicit", directory, "--name-template", "templated"], { encoding: "utf8" });
    assert.equal(conflict.status, 1);
    assert.equal(conflict.stderr, "Error: cannot set --name-template and also specify a name\n");

    const invalid = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", "foo-{{"], { encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stderr, "Error: template: name-template:1: unclosed action\n");

    const unknownFunction = spawnSync(process.execPath, [cliPath, "template", directory, "--name-template", "{{ randInteger }}"], { encoding: "utf8" });
    assert.equal(unknownFunction.status, 1);
    assert.equal(unknownFunction.stderr, 'Error: template: name-template:1: function "randInteger" not defined\n');

    const lint = spawnSync(process.execPath, [cliPath, "lint", directory, "--name-template", "templated"], { encoding: "utf8" });
    assert.equal(lint.status, 1);
    assert.equal(lint.stderr, "Error: unknown flag: --name-template\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template writes manifests to chart-relative output files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-output-dir-"));
  try {
    const chart = path.join(root, "chart");
    const outputDir = path.join(root, "output");
    await mkdir(path.join(chart, "templates"), { recursive: true });
    await mkdir(path.join(chart, "crds"));
    await writeFile(path.join(chart, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(chart, "templates", "regular.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular\n");
    await writeFile(path.join(chart, "templates", "hook.yaml"), "apiVersion: v1\nkind: Pod\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: pre-install\n");
    await writeFile(path.join(chart, "templates", "test-hook.yaml"), "apiVersion: v1\nkind: Pod\nmetadata:\n  name: test-hook\n  annotations:\n    helm.sh/hook: test\n");
    await writeFile(path.join(chart, "templates", "NOTES.txt"), "Chart notes\n");
    await writeFile(path.join(chart, "crds", "example.yaml"), "apiVersion: example/v1\nkind: Example\n");
    await writeFile(path.join(chart, "crds", "ignored.txt"), "ignored\n");

    const result = spawnSync(process.execPath, [cliPath, "template", "demo", chart, "--include-crds", "--skip-tests", "--output-dir", outputDir], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, [
      `wrote ${path.join(outputDir, "sample/crds/example.yaml")}`,
      `wrote ${path.join(outputDir, "sample/templates/regular.yaml")}`,
      `wrote ${path.join(outputDir, "sample/templates/hook.yaml")}`,
      "",
    ].join("\n") + "\n");
    assert.equal(await readFile(path.join(outputDir, "sample/crds/example.yaml"), "utf8"), "---\n# Source: sample/crds/example.yaml\napiVersion: example/v1\nkind: Example\n\n");
    assert.equal(await readFile(path.join(outputDir, "sample/templates/regular.yaml"), "utf8"), "---\n# Source: sample/templates/regular.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular\n\n");
    assert.equal(await readFile(path.join(outputDir, "sample/templates/hook.yaml"), "utf8"), "---\n# Source: sample/templates/hook.yaml\napiVersion: v1\nkind: Pod\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: pre-install\n\n");
    await assert.rejects(readFile(path.join(outputDir, "sample/crds/ignored.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(outputDir, "sample/templates/test-hook.yaml")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(outputDir, "sample/templates/NOTES.txt")), { code: "ENOENT" });

    const namedOutput = path.join(root, "named-output");
    const named = spawnSync(process.execPath, [cliPath, "template", "demo", chart, "--output-dir", namedOutput, "--release-name"], { encoding: "utf8" });
    assert.equal(named.status, 0);
    assert.equal(named.stdout, [
      `wrote ${path.join(namedOutput, "demo/sample/templates/regular.yaml")}`,
      `wrote ${path.join(namedOutput, "demo/sample/templates/hook.yaml")}`,
      `wrote ${path.join(namedOutput, "demo/sample/templates/test-hook.yaml")}`,
      "",
    ].join("\n") + "\n");

    const selectedOutput = path.join(root, "selected-output");
    const selected = spawnSync(process.execPath, [cliPath, "template", "demo", chart, "--output-dir", selectedOutput, "--show-only", "templates/regular.yaml"], { encoding: "utf8" });
    assert.equal(selected.status, 1);
    assert.match(selected.stdout, /wrote .*sample\/templates\/regular\.yaml/u);
    assert.equal(selected.stderr, "Error: could not find template templates/regular.yaml in chart\n");
    assert.equal(await readFile(path.join(selectedOutput, "sample/templates/regular.yaml"), "utf8"), "---\n# Source: sample/templates/regular.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: regular\n\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lint prints Helm-compatible summaries and applies strict warning failures", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-lint-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.yaml"), "replicas: 1\n");
    await writeFile(path.join(directory, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample-config\n");

    const output = execFileSync(process.execPath, [cliPath, "lint", directory], { encoding: "utf8" });
    assert.equal(output, `==> Linting ${directory}\n[INFO] Chart.yaml: icon is recommended\n\n1 chart(s) linted, 0 chart(s) failed\n`);

    await writeFile(path.join(directory, "values.schema.json"), JSON.stringify({
      type: "object",
      properties: { replicas: { type: "integer", minimum: 1 } },
      required: ["replicas"],
    }));
    const schemaFailure = spawnSync(process.execPath, [cliPath, "lint", directory, "--set", "replicas=0"], { encoding: "utf8" });
    assert.equal(schemaFailure.status, 1);
    assert.match(schemaFailure.stdout, /minimum: got 0, want 1/u);
    assert.match(schemaFailure.stdout, /values don't meet the specifications of the schema/u);
    const skippedSchema = execFileSync(process.execPath, [cliPath, "lint", directory, "--set", "replicas=0", "--skip-schema-validation"], { encoding: "utf8" });
    assert.match(skippedSchema, /0 chart\(s\) failed/u);

    await writeFile(path.join(directory, "templates", "config.yaml"), "  apiVersion: v1\n  kind: ConfigMap\n  metadata:\n    name: sample-config\n");
    const strictFailure = spawnSync(process.execPath, [cliPath, "lint", directory, "--strict"], { encoding: "utf8" });
    assert.equal(strictFailure.status, 1);
    assert.match(strictFailure.stdout, /\[WARNING\]/u);
    assert.match(strictFailure.stderr, /Error: 1 chart\(s\) linted, 1 chart\(s\) failed/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template parses Helm indexed, escaped, brace-list, and typed --set values", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-strvals-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "values.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: values
data:
  indexed: {{ index .Values.indexed 1 | quote }}
  nested: {{ index (index .Values.nested.list 0) "enabled" | quote }}
  escaped: {{ index .Values "escaped.key" | quote }}
  comma: {{ .Values.comma | quote }}
  list: {{ index .Values.braceList 1 | quote }}
  decimalType: {{ typeOf .Values.decimal | quote }}
  stringType: {{ typeOf .Values.string | quote }}
`);

    const output = execFileSync(process.execPath, [
      cliPath,
      "template",
      "preview",
      directory,
      "--set",
      "indexed[0]=first,indexed[1]=second,nested.list[0].enabled=true,braceList={alpha,beta},escaped\\.key=dot,comma=first\\,second,decimal=1.25",
      "--set-string",
      "string=001",
    ], { encoding: "utf8" });
    assert.match(output, /indexed: "second"/u);
    assert.match(output, /nested: "true"/u);
    assert.match(output, /escaped: "dot"/u);
    assert.match(output, /comma: "first,second"/u);
    assert.match(output, /list: "beta"/u);
    assert.match(output, /decimalType: "string"/u);
    assert.match(output, /stringType: "string"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template preserves Helm --set boundaries and literal commas", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-strvals-boundaries-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "values.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: values\ndata:\n  values: {{ toJson .Values | quote }}\n");

    const output = execFileSync(process.execPath, [
      cliPath,
      "template",
      "preview",
      directory,
      "--set",
      "trailing=ok,emptyIndexed[0]",
      "--set-literal",
      "literal=left,right=notseparate",
      "--set-literal",
      "literalList[0].key=literal-value",
    ], { encoding: "utf8" });
    assert.ok(output.includes('values: "{\\"emptyIndexed\\":[],\\"literal\\":\\"left,right=notseparate\\",\\"literalList\\":[{\\"key\\":\\"literal-value\\"}],\\"trailing\\":\\"ok\\"}"'));

    const quotedComma = spawnSync(process.execPath, [cliPath, "template", "preview", directory, "--set", 'quoted="left,right"'], { encoding: "utf8" });
    assert.equal(quotedComma.status, 1);
    assert.match(quotedComma.stderr, /failed parsing --set data: key .*right.*has no value/u);

    const emptyLiteralKey = spawnSync(process.execPath, [cliPath, "template", "preview", directory, "--set-literal", "name1.=name2"], { encoding: "utf8" });
    assert.equal(emptyLiteralKey.status, 1);
    assert.match(emptyLiteralKey.stderr, /key map "name1" has no value/u);

    const invalidIndexSuffix = spawnSync(process.execPath, [cliPath, "template", "preview", directory, "--set", "items[0]name=value"], { encoding: "utf8" });
    assert.equal(invalidIndexSuffix.status, 1);
    assert.match(invalidIndexSuffix.stderr, /unexpected data at end of array index: \['n' 'a' 'm' 'e'\]/u);

    const incompleteIndex = execFileSync(process.execPath, [cliPath, "template", "preview", directory, "--set", "items[1"], { encoding: "utf8" });
    assert.match(incompleteIndex, /values: "\{\}"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template preserves --set int64 and --set-json float64 numeric types", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-number-types-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "numbers.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: numbers\ndata:\n  setType: {{ typeOf .Values.setInteger | quote }}\n  setEqual: {{ eq .Values.setInteger 2 | quote }}\n  setLess: {{ lt .Values.setInteger 3 | quote }}\n  jsonType: {{ typeOf .Values.jsonInteger | quote }}\n  large: {{ printf \"%v\" .Values.large | quote }}\n");

    const output = execFileSync(process.execPath, [
      cliPath,
      "template",
      "demo",
      directory,
      "--set",
      "setInteger=2,large=9007199254740993",
      "--set-json",
      "jsonInteger=2",
    ], { encoding: "utf8" });
    assert.match(output, /setType: "int64"/u);
    assert.match(output, /setEqual: "true"/u);
    assert.match(output, /setLess: "true"/u);
    assert.match(output, /jsonType: "float64"/u);
    assert.match(output, /large: "9007199254740993"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template replaces isolated JSON surrogates like Go", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-cli-json-surrogates-"));
  try {
    await mkdir(path.join(directory, "templates"));
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "templates", "unicode.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: unicode\ndata:\n  high: {{ .Values.high | quote }}\n  low: {{ .Values.low | quote }}\n  pair: {{ .Values.pair | quote }}\n");

    const output = execFileSync(process.execPath, [
      cliPath,
      "template",
      "demo",
      directory,
      "--set-json",
      String.raw`high="\ud800",low="\udc00",pair="\ud83d\ude00"`,
    ], { encoding: "utf8" });
    assert.match(output, /high: "�"/u);
    assert.match(output, /low: "�"/u);
    assert.match(output, /pair: "😀"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("chart repository did not open a TCP port"));
      else resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function runCli(arguments_: readonly string[]): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}
