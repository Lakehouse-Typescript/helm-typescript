import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import * as openpgp from "openpgp";
import test, { type TestContext } from "node:test";
import "./isolated-home.js";
import { installPlugin, uninstallPlugins, updatePlugins } from "../src/plugins/plugin-installer.js";
import { listInstalledPlugins, loadPluginMetadata } from "../src/plugins/plugin-loader.js";
import { parsePluginMetadata } from "../src/plugins/plugin-metadata.js";
import { formatPluginList, packagePlugin, verifyPlugin } from "../src/plugins/plugin-package.js";
import { createPostRendererPlugin, runInstalledPluginCommand } from "../src/plugins/plugin-runtime.js";
import { invokePluginGetter } from "../src/plugins/plugin-getter.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("plugin metadata validates current and legacy plugin formats", () => {
  const current = parsePluginMetadata("apiVersion: v1\nname: sample\nversion: 1.2.3\ntype: cli/v1\nruntime: subprocess\nconfig:\n  shortHelp: run sample\nruntimeConfig:\n  platformCommand:\n  - command: node\n");
  assert.equal(current.apiVersion, "v1");
  assert.equal(current.type, "cli/v1");
  assert.equal(current.runtime, "subprocess");

  const legacy = parsePluginMetadata("name: legacy\nversion: 0.1.0\ncommand: echo hello\nusage: legacy plugin\n");
  assert.equal(legacy.apiVersion, "legacy");
  assert.equal(legacy.runtime, "subprocess");
  assert.equal(legacy.config.shortHelp, "legacy plugin");
  assert.deepEqual(legacy.runtimeConfig.platformCommand, [{ command: "echo hello" }]);
  const legacyGetter = parsePluginMetadata("name: legacy-getter\ndownloaders:\n- protocols: [fixture]\n  command: cat\n");
  assert.deepEqual(legacyGetter.config.protocols, ["fixture"]);
  assert.throws(() => parsePluginMetadata("apiVersion: v1\nname: invalid-getter\nversion: 1.0.0\ntype: getter/v1\nruntime: subprocess\nconfig:\n  protocols: []\n"), /getter has no protocols/u);

  assert.throws(() => parsePluginMetadata(`apiVersion: v1
name: wasm-plugin
version: 1.0.0
type: cli/v1
runtime: extism/v1
runtimeConfig:
  timeout: -1
`), /failed to unmarshal runtimeConfig for extism\/v1 runtime/u);

  const legacyHook = parsePluginMetadata("name: legacy-hook\ncommand: echo hello\nhooks:\n  update: echo updated\n");
  assert.deepEqual(legacyHook.runtimeConfig.platformHooks, { update: [{ command: "sh", args: ["-c", "echo updated"] }] });

  assert.throws(() => parsePluginMetadata("apiVersion: v1\nname: sample\nversion: v1.2.3\ntype: cli/v1\nruntime: subprocess\n"), /must be valid semver/u);
});

function createPluginTarFile(name: string, data: Buffer, mode = 0o644): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  for (const [offset, length, value] of [[100, 8, mode], [108, 8, 0], [116, 8, 0], [124, 12, data.length], [136, 12, 0]] as const) {
    header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
    header[offset + length - 1] = 0;
  }
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  const checksum = header.reduce((total, value) => total + value, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

test("installs plugin archives with more than 100 MiB of expanded data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-size-limit-"));
  const pluginsPath = path.join(directory, "plugins");
  try {
    const expandedBytes = 100 * 1024 * 1024 + 1;
    const archive = gzipSync(Buffer.concat([
      createPluginTarFile("large-plugin/plugin.yaml", Buffer.from("name: large-plugin\nversion: 1.0.0\ncommand: echo ready\nusage: test plugin\n")),
      createPluginTarFile("large-plugin/run.sh", Buffer.from("#!/bin/sh\necho ready\n"), 0o755),
      createPluginTarFile("large-plugin/payload.bin", Buffer.alloc(expandedBytes)),
      Buffer.alloc(1024),
    ]));
    const archivePath = path.join(directory, "large-plugin-1.0.0.tgz");
    await writeFile(archivePath, archive);
    const result = await installPlugin(archivePath, { pluginsDirectory: pluginsPath, verify: false });
    assert.match(result, /Installed plugin: large-plugin/u);
    assert.equal((await stat(path.join(pluginsPath, "large-plugin", "payload.bin"))).size, expandedBytes);
    assert.notEqual((await stat(path.join(pluginsPath, "large-plugin", "run.sh"))).mode & 0o111, 0);
    assert.deepEqual((await readdir(pluginsPath)).sort(), ["large-plugin", "large-plugin-1.0.0.tgz"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleans up staged plugin extraction when metadata validation fails", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-invalid-archive-"));
  const pluginsPath = path.join(directory, "plugins");
  try {
    const archive = gzipSync(Buffer.concat([
      createPluginTarFile("invalid-plugin/plugin.yaml", Buffer.from("name: ../invalid\nversion: 1.0.0\ncommand: echo bad\n")),
      Buffer.alloc(1024),
    ]));
    const archivePath = path.join(directory, "invalid-plugin-1.0.0.tgz");
    await writeFile(archivePath, archive);
    await assert.rejects(
      installPlugin(archivePath, { pluginsDirectory: pluginsPath, verify: false }),
      /invalid plugin name/u,
    );
    assert.deepEqual(await readdir(pluginsPath), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invokes subprocess getter and postrenderer plugins with Helm request data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-runtime-"));
  const pluginsPath = path.join(directory, "installed-plugins");
  const getterPath = path.join(pluginsPath, "fixture-getter");
  const rendererPath = path.join(pluginsPath, "fixture-renderer");
  try {
    await mkdir(getterPath, { recursive: true });
    await mkdir(rendererPath, { recursive: true });
    await writeFile(path.join(getterPath, "plugin.yaml"), [
      "apiVersion: v1",
      "name: fixture-getter",
      "version: 1.0.0",
      "type: getter/v1",
      "runtime: subprocess",
      "config:",
      "  protocols: [fixture]",
      "runtimeConfig:",
      "  protocolCommands:",
      "  - protocols: [fixture]",
      "    platformCommand:",
      "    - command: getter.mjs",
      "",
    ].join("\n"));
    await writeFile(path.join(getterPath, "getter.mjs"), [
      `#!${process.execPath}`,
      "const args = process.argv.slice(2);",
      "process.stdout.write(JSON.stringify({ args, username: process.env.HELM_PLUGIN_USERNAME, password: process.env.HELM_PLUGIN_PASSWORD }));",
      "",
    ].join("\n"), { mode: 0o755 });
    await writeFile(path.join(rendererPath, "plugin.yaml"), [
      "apiVersion: v1",
      "name: fixture-renderer",
      "version: 1.0.0",
      "type: postrenderer/v1",
      "runtime: subprocess",
      "config: {}",
      "runtimeConfig:",
      "  platformCommand:",
      "  - command: node",
      "    args: [\"$HELM_PLUGIN_DIR/renderer.mjs\"]",
      "",
    ].join("\n"));
    await writeFile(path.join(rendererPath, "renderer.mjs"), [
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => process.stdout.write(input + '|' + process.argv.slice(2).join(',')));",
      "",
    ].join("\n"));

    const getterOutput = await invokePluginGetter("fixture://bucket/chart.tgz", {
      pluginsDirectory: pluginsPath,
      certFile: "cert.pem",
      keyFile: "key.pem",
      caFile: "ca.pem",
      username: "fixture-user",
      password: "fixture-password",
      timeoutMs: 5000,
    });
    assert.ok(getterOutput);
    assert.deepEqual(JSON.parse(getterOutput.toString("utf8")) as unknown, {
      args: ["cert.pem", "key.pem", "ca.pem", "fixture://bucket/chart.tgz"],
      username: "fixture-user",
      password: "fixture-password",
    });

    const renderer = await createPostRendererPlugin("fixture-renderer", {
      pluginsDirectory: pluginsPath,
      args: ["first", "second"],
    });
    assert.equal((await renderer.run("kind: ConfigMap\n")).toString("utf8"), "kind: ConfigMap\n|first,second");
    await writeFile(path.join(rendererPath, "renderer.mjs"), "process.stdin.resume();\n");
    await assert.rejects(renderer.run("kind: ConfigMap\n"), /produced empty output/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invokes Extism getter and postrenderer plugins with typed messages", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-extism-plugin-types-"));
  const pluginsPath = path.join(directory, "plugins");
  const getterPath = path.join(pluginsPath, "extism-getter");
  const rendererPath = path.join(pluginsPath, "extism-renderer");
  const wasmFixture = await readFile(path.resolve(process.cwd(), "test/fixtures/helm-plugin-extism.wasm"));
  try {
    await mkdir(getterPath, { recursive: true });
    await mkdir(rendererPath, { recursive: true });
    await writeFile(path.join(getterPath, "plugin.yaml"), [
      "apiVersion: v1",
      "name: extism-getter",
      "version: 1.0.0",
      "type: getter/v1",
      "runtime: extism/v1",
      "config:",
      "  protocols: [fixture]",
      "runtimeConfig:",
      "  entryFuncName: helm_getter_main",
      "",
    ].join("\n"));
    await writeFile(path.join(getterPath, "plugin.wasm"), wasmFixture);
    await writeFile(path.join(rendererPath, "plugin.yaml"), [
      "apiVersion: v1",
      "name: extism-renderer",
      "version: 1.0.0",
      "type: postrenderer/v1",
      "runtime: extism/v1",
      "config: {}",
      "runtimeConfig:",
      "  entryFuncName: helm_post_renderer_main",
      "",
    ].join("\n"));
    await writeFile(path.join(rendererPath, "plugin.wasm"), wasmFixture);

    const getterOutput = await invokePluginGetter("fixture://bucket/archive.tgz", { pluginsDirectory: pluginsPath });
    assert.equal(getterOutput?.toString("utf8"), "fixture://bucket/archive.tgz");
    const renderer = await createPostRendererPlugin("extism-renderer", {
      pluginsDirectory: pluginsPath,
      args: ["reviewed"],
    });
    assert.equal((await renderer.run("kind: ConfigMap\n")).toString("utf8"), "kind: ConfigMap\nreviewed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI installs, lists, executes, and uninstalls a local subprocess plugin", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-"));
  const sourcePath = path.join(directory, "sample-plugin");
  const pluginsPath = path.join(directory, "installed-plugins");
  await mkdir(sourcePath, { recursive: true });
  await writeFile(path.join(sourcePath, "plugin.yaml"), `apiVersion: v1
name: sample-plugin
version: 1.0.0
type: cli/v1
runtime: subprocess
config:
  shortHelp: print plugin arguments
runtimeConfig:
  platformCommand:
  - command: node
    args:
    - "$HELM_PLUGIN_DIR/plugin.mjs"
`);
  await writeFile(path.join(sourcePath, "plugin.mjs"), "console.log(`plugin:${process.argv.slice(2).join(' ')}`);\n");

  const env = { ...process.env, HELM_PLUGINS: pluginsPath, HELM_COLOR: "never" };
  try {
    const installed = spawnSync(process.execPath, [cliPath, "plugin", "install", sourcePath], { encoding: "utf8", env });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /Installed plugin: sample-plugin/u);

    const listed = spawnSync(process.execPath, [cliPath, "plugin", "list", "--type", "cli/v1"], { encoding: "utf8", env });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /sample-plugin\s+1\.0\.0\s+cli\/v1\s+v1/u);
    assert.match(listed.stdout, /local dev/u);

    const executed = spawnSync(process.execPath, [cliPath, "sample-plugin", "hello", "world"], { encoding: "utf8", env });
    assert.equal(executed.status, 0, executed.stderr);
    assert.equal(executed.stdout, "plugin:hello world\n");

    const uninstalled = spawnSync(process.execPath, [cliPath, "plugin", "uninstall", "sample-plugin"], { encoding: "utf8", env });
    assert.equal(uninstalled.status, 0, uninstalled.stderr);
    assert.equal(uninstalled.stdout, "Uninstalled plugin: sample-plugin\n");
    assert.equal(await readFile(path.join(sourcePath, "plugin.yaml"), "utf8").then(() => true), true);

    const disabled = spawnSync(process.execPath, [cliPath, "sample-plugin"], { encoding: "utf8", env: { ...env, HELM_NO_PLUGINS: "1" } });
    assert.equal(disabled.status, 1);
    assert.match(disabled.stderr, /unknown command "sample-plugin"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("expands plugin executable paths after splitting command tokens", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-command-path-"));
  const sourcePath = path.join(directory, "source-plugin");
  const pluginsPath = path.join(directory, "installed plugins");
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  const nodePath = path.join(sourcePath, nodeName);
  const logPath = path.join(sourcePath, "plugin log.txt");
  await mkdir(sourcePath, { recursive: true });
  if (process.platform === "win32") await copyFile(process.execPath, nodePath);
  else await symlink(process.execPath, nodePath);
  await writeFile(path.join(sourcePath, "plugin.yaml"), `apiVersion: v1
name: spaced-cli
version: 1.0.0
type: cli/v1
runtime: subprocess
config:
  shortHelp: write a plugin marker
runtimeConfig:
  platformCommand:
  - command: "$HELM_PLUGIN_DIR/${nodeName}"
    args:
    - "$HELM_PLUGIN_DIR/plugin.mjs"
    - "$HELM_PLUGIN_DIR/plugin log.txt"
  platformHooks:
    install:
    - command: "$HELM_PLUGIN_DIR/${nodeName}"
      args:
      - "$HELM_PLUGIN_DIR/plugin.mjs"
      - "$HELM_PLUGIN_DIR/plugin log.txt"
      - installed
`);
  await writeFile(path.join(sourcePath, "plugin.mjs"), `import { appendFileSync } from "node:fs";
const [logPath, event = "command"] = process.argv.slice(2);
appendFileSync(logPath, process.env.HELM_PLUGIN_NAME + ":" + event + "\\n");
`);

  try {
    const installed = await installPlugin(sourcePath, { pluginsDirectory: pluginsPath });
    assert.match(installed, /Installed plugin: spaced-cli/u);
    assert.equal(await readFile(logPath, "utf8"), "spaced-cli:installed\n");

    const exitCode = await runInstalledPluginCommand("spaced-cli", [], { pluginsDirectory: pluginsPath });
    assert.equal(exitCode, 0);
    assert.equal(await readFile(logPath, "utf8"), "spaced-cli:installed\nspaced-cli:command\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("runs an installed Extism CLI plugin with its runtime configuration", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-extism-plugin-"));
  const pluginsPath = path.join(directory, "installed-plugins");
  const pluginPath = path.join(pluginsPath, "extism-plugin");
  await mkdir(pluginPath, { recursive: true });
  await writeFile(path.join(pluginPath, "plugin.yaml"), `apiVersion: v1
name: extism-plugin
version: 1.0.0
type: cli/v1
runtime: extism/v1
config:
  ignoreFlags: false
runtimeConfig:
  memory:
    maxPages: 32
    maxHttpResponseBytes: 8192
    maxVarBytes: 8192
  config:
    label: configured
  allowedHosts:
    - example.com
  fileSystem:
    createTempDir: true
  timeout: 1000
  entryFuncName: helm_plugin_main
`);
  await writeFile(
    path.join(pluginPath, "plugin.wasm"),
    await readFile(path.resolve(process.cwd(), "test/fixtures/helm-plugin-extism.wasm")),
  );
  const env = { ...process.env, HELM_PLUGINS: pluginsPath, HELM_COLOR: "never", HELM_NAMESPACE: "fixture" };
  try {
    const executed = spawnSync(process.execPath, [cliPath, "extism-plugin", "hello", "world"], { encoding: "utf8", env });
    assert.equal(executed.status, 0, executed.stderr);
    assert.match(executed.stdout, /Extism CLI plugin received 2 argument\(s\): hello world with label configured for plugin extism-plugin in namespace fixture/u);

    await writeFile(path.join(pluginPath, "plugin.yaml"), (await readFile(path.join(pluginPath, "plugin.yaml"), "utf8")).replace("ignoreFlags: false", "ignoreFlags: true"));
    const ignored = spawnSync(process.execPath, [cliPath, "extism-plugin", "hello", "world"], { encoding: "utf8", env });
    assert.equal(ignored.status, 0, ignored.stderr);
    assert.match(ignored.stdout, /Extism CLI plugin received 0 argument\(s\):  with label configured for plugin extism-plugin in namespace fixture/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports a missing Extism plugin binary", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-extism-plugin-missing-"));
  const pluginPath = path.join(directory, "extism-plugin");
  await mkdir(pluginPath, { recursive: true });
  await writeFile(path.join(pluginPath, "plugin.yaml"), `apiVersion: v1
name: extism-plugin
version: 1.0.0
type: cli/v1
runtime: extism/v1
`);
  try {
    await assert.rejects(loadPluginMetadata(pluginPath), /wasm binary missing for extism\/v1 plugin/u);
    const warnings: string[] = [];
    const options = { pluginsDirectory: directory, onWarning: (line: string) => warnings.push(line) };
    assert.equal(await runInstalledPluginCommand("extism-plugin", [], options), undefined);
    assert.match(warnings.join(""), /wasm binary missing for extism\/v1 plugin/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template sends manifests through a post-renderer plugin", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-post-renderer-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const chart = path.join(directory, "sample"), plugin = path.join(directory, "plugins", "marker"), output = path.join(directory, "output");
  await mkdir(path.join(chart, "templates"), { recursive: true });
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(chart, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
  for (const name of ["a", "b"]) await writeFile(path.join(chart, "templates", `${name}.yaml`), `apiVersion: v1\nkind: ConfigMap\nmetadata: {name: ${name}}\n`);
  await writeFile(path.join(plugin, "plugin.yaml"), 'apiVersion: v1\nname: marker\nversion: 1.0.0\ntype: postrenderer/v1\nruntime: subprocess\nconfig: {}\nruntimeConfig:\n  platformCommand:\n  - command: node\n    args: ["$HELM_PLUGIN_DIR/renderer.mjs"]\n');
  await writeFile(path.join(plugin, "renderer.mjs"), 'let text = "";\nprocess.stdin.on("data", (chunk) => { text += chunk; }).on("end", () => process.stdout.write(`${text}# ${process.argv.slice(2)}\\n`));\n');
  const template = (...args: string[]) => spawnSync(process.execPath, [cliPath, "template", chart, ...args], { encoding: "utf8", env: { ...process.env, HELM_PLUGINS: path.dirname(plugin) } });

  const files = template("--post-renderer-args", "one", "--post-renderer", "marker", "--post-renderer-args", "two", "--output-dir", output);
  assert.equal(files.stdout, `wrote ${output}/sample/templates/a.yaml\nwrote ${output}/sample/templates/b.yaml\n\n`, files.stderr);
  assert.equal(await readFile(path.join(output, "sample", "templates", "b.yaml"), "utf8"), "---\n# Source: sample/templates/b.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: b}\n# one,two\n\n");

  const text = template("--post-renderer-plugin", "marker").stdout;
  assert.match(text, /# Source: sample\/templates\/a\.yaml/u);
  assert.match(text, /^# ?$/mu);
  assert.doesNotMatch(template("--post-renderer-args", "one").stdout, /# one/u);
  assert.match(template("--post-renderer", "marker", "--post-renderer-plugin", "marker").stderr, /cannot specify --post-renderer flag more than once/u);
});

test("a post-renderer plugin does not need to read the manifests", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-post-renderer-input-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, "fixed"));
  await writeFile(path.join(directory, "fixed", "plugin.yaml"), 'apiVersion: v1\nname: fixed\nversion: 1.0.0\ntype: postrenderer/v1\nruntime: subprocess\nconfig: {}\nruntimeConfig:\n  platformCommand:\n  - command: sh\n    args: [-c]\n');
  // Much more than a pipe holds.
  const manifests = `# ${"x".repeat(4 * 1024 * 1024)}\n`;
  const render = async (exitCode: number) => (await createPostRendererPlugin("fixed", { pluginsDirectory: directory, args: [`echo fixed; exit ${exitCode}`] })).run(manifests);
  assert.equal(String(await render(0)), "fixed\n");
  await assert.rejects(render(3), { message: 'failed to invoke post-renderer plugin "fixed": plugin "fixed" exited with error' });
});

test("plugin help lists local plugin management commands", () => {
  const help = spawnSync(process.execPath, [cliPath, "plugin", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /install\s+install a Helm plugin/u);
  assert.match(help.stdout, /package\s+package a plugin directory/u);
  assert.match(help.stdout, /verify\s+verify that a plugin at the given path has been signed and is valid/u);
  assert.match(help.stdout, /update\s+update one or more Helm plugins/u);
  assert.match(help.stdout, /uninstall\s+uninstall one or more Helm plugins/u);
  assert.match(help.stdout, /-h, --help\s+help for plugin/u);
  const noSubcommand = spawnSync(process.execPath, [cliPath, "plugin"], { encoding: "utf8" });
  assert.equal(noSubcommand.status, 0);
  assert.match(noSubcommand.stdout, /Global Flags/u);
  assert.match(noSubcommand.stdout, /-h, --help\s+help for plugin/u);

  const updateHelp = spawnSync(process.execPath, [cliPath, "plugin", "update", "--help"], { encoding: "utf8" });
  assert.equal(updateHelp.status, 0);
  assert.match(updateHelp.stdout, /plugin update <plugin>\.\.\. \[flags\]/u);
  assert.match(updateHelp.stdout, /Aliases:\n  update, up/u);
  assert.match(updateHelp.stdout, /-h, --help\s+help for update/u);

  const uninstallHelp = spawnSync(process.execPath, [cliPath, "plugin", "uninstall", "--help"], { encoding: "utf8" });
  assert.equal(uninstallHelp.status, 0);
  assert.match(uninstallHelp.stdout, /plugin uninstall <plugin>\.\.\. \[flags\]/u);
  assert.match(uninstallHelp.stdout, /Aliases:\n  uninstall, rm, remove/u);
  assert.match(uninstallHelp.stdout, /-h, --help\s+help for uninstall/u);
});

test("packages and verifies a plugin with Helm-compatible OpenPGP provenance", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-package-"));
  const pluginPath = path.join(directory, "sample-plugin");
  const outputPath = path.join(directory, "dist");
  const privateKeyPath = path.join(directory, "private.asc");
  const publicKeyPath = path.join(directory, "public.asc");
  await mkdir(pluginPath, { recursive: true });
  await writeFile(path.join(pluginPath, "plugin.yaml"), `apiVersion: v1
name: sample-plugin
version: 1.0.0
type: cli/v1
runtime: subprocess
config:
  shortHelp: print plugin arguments
runtimeConfig:
  platformCommand:
  - command: node
`);
  await writeFile(path.join(pluginPath, "plugin.mjs"), "console.log('sample');\n", { mode: 0o755 });
  const keys = await openpgp.generateKey({ type: "rsa", rsaBits: 2048, userIDs: [{ name: "Plugin Test" }] });
  await writeFile(privateKeyPath, keys.privateKey);
  await writeFile(publicKeyPath, keys.publicKey);
  try {
    const output = await packagePlugin(pluginPath, { destination: outputPath, keyringPath: privateKeyPath });
    assert.match(output, /Successfully signed/u);
    const archivePath = path.join(outputPath, "sample-plugin-1.0.0.tgz");
    const provenance = await readFile(`${archivePath}.prov`, "utf8");
    assert.match(provenance, /BEGIN PGP SIGNED MESSAGE/u);
    const verified = await verifyPlugin(archivePath, { keyringPath: publicKeyPath });
    assert.match(verified, /Signed by: .*Plugin Test/u);
    assert.match(verified, /Plugin Hash Verified: sha256:/u);

  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("plugin package CLI supports unsigned archives and local development updates report their source", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-cli-"));
  const sourcePath = path.join(directory, "sample-plugin");
  const pluginsPath = path.join(directory, "installed-plugins");
  const outputPath = path.join(directory, "dist");
  await mkdir(sourcePath, { recursive: true });
  await writeFile(path.join(sourcePath, "plugin.yaml"), `apiVersion: v1
name: sample-plugin
version: 1.0.0
type: cli/v1
runtime: subprocess
config:
  shortHelp: update sample
runtimeConfig:
  platformHooks:
    update:
    - command: node
      args:
      - hook.mjs
`);
  const env = { ...process.env, HELM_PLUGINS: pluginsPath, HELM_COLOR: "never" };
  try {
    const packaged = spawnSync(process.execPath, [cliPath, "plugin", "package", sourcePath, "--destination", outputPath, "--sign=false"], { encoding: "utf8", env });
    assert.equal(packaged.status, 0, packaged.stderr);
    assert.match(packaged.stdout, /WARNING: Skipping plugin signing/u);
    const archivePath = path.join(outputPath, "sample-plugin-1.0.0.tgz");
    assert.equal(await readFile(archivePath).then((data) => data.length > 0), true);
    await assert.rejects(readFile(`${archivePath}.prov`), { code: "ENOENT" });

    const installed = spawnSync(process.execPath, [cliPath, "plugin", "install", sourcePath], { encoding: "utf8", env });
    assert.equal(installed.status, 0, installed.stderr);
    const updated = spawnSync(process.execPath, [cliPath, "plugin", "update", "sample-plugin"], { encoding: "utf8", env });
    assert.equal(updated.status, 1);
    assert.match(updated.stderr, /cannot get information about plugin source/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("plugin package CLI signs with an encrypted key using a passphrase file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-passphrase-"));
  const pluginPath = path.join(directory, "sample-plugin");
  const outputPath = path.join(directory, "dist");
  const privateKeyPath = path.join(directory, "private.asc");
  const publicKeyPath = path.join(directory, "public.asc");
  const passphrasePath = path.join(directory, "passphrase.txt");
  await mkdir(pluginPath, { recursive: true });
  await writeFile(path.join(pluginPath, "plugin.yaml"), `apiVersion: v1
name: sample-plugin
version: 1.0.0
type: cli/v1
runtime: subprocess
config: {}
runtimeConfig: {}
`);
  const keys = await openpgp.generateKey({ type: "rsa", rsaBits: 2048, userIDs: [{ name: "Encrypted Plugin Test" }], passphrase: "secret-passphrase" });
  await writeFile(privateKeyPath, keys.privateKey);
  await writeFile(publicKeyPath, keys.publicKey);
  await writeFile(passphrasePath, "secret-passphrase\r\n");
  try {
    const result = spawnSync(process.execPath, [cliPath, "plugin", "package", pluginPath, "--destination", outputPath, "--keyring", privateKeyPath, "--passphrase-file", passphrasePath], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const verified = await verifyPlugin(path.join(outputPath, "sample-plugin-1.0.0.tgz"), { keyringPath: publicKeyPath });
    assert.match(verified, /Encrypted Plugin Test/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("installs a signed plugin archive from HTTP and verifies its provenance", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-http-"));
  const sourcePath = path.join(directory, "sample-plugin");
  const outputPath = path.join(directory, "dist");
  const pluginsPath = path.join(directory, "installed-plugins");
  const privateKeyPath = path.join(directory, "private.asc");
  const publicKeyPath = path.join(directory, "public.asc");
  await mkdir(sourcePath, { recursive: true });
  await writeFile(path.join(sourcePath, "plugin.yaml"), `apiVersion: v1
name: sample-plugin
version: 1.0.0
type: cli/v1
runtime: subprocess
config: {}
runtimeConfig: {}
`);
  const keys = await openpgp.generateKey({ type: "rsa", rsaBits: 2048, userIDs: [{ name: "Plugin HTTP Test" }] });
  await writeFile(privateKeyPath, keys.privateKey);
  await writeFile(publicKeyPath, keys.publicKey);
  try {
    await packagePlugin(sourcePath, { destination: outputPath, keyringPath: privateKeyPath });
    const archive = await readFile(path.join(outputPath, "sample-plugin-1.0.0.tgz"));
    const provenance = await readFile(path.join(outputPath, "sample-plugin-1.0.0.tgz.prov"));
    const server = createServer((request, response) => {
      if (request.url === "/sample-plugin-1.0.0.tgz") {
        response.writeHead(200, { "content-type": "application/gzip" });
        response.end(archive);
      } else if (request.url === "/sample-plugin-1.0.0.tgz.prov") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(provenance);
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const output = await installPlugin(`http://127.0.0.1:${address.port}/sample-plugin-1.0.0.tgz`, {
        pluginsDirectory: pluginsPath,
        keyringPath: publicKeyPath,
      });
      assert.match(output, /Plugin HTTP Test/u);
      assert.match(output, /Installed plugin: sample-plugin/u);
      assert.equal((await loadPluginMetadata(path.join(pluginsPath, "sample-plugin"))).version, "1.0.0");
      assert.match(await formatPluginList({ pluginsDirectory: pluginsPath }), /signed/u);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("formats the empty plugin list header with Helm's tab separators", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-empty-plugins-"));
  try {
    assert.equal(await formatPluginList({ pluginsDirectory: directory }), "NAME\tVERSION\tTYPE\tAPIVERSION\tPROVENANCE\tSOURCE\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("installs and verifies an OCI plugin artifact", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-oci-"));
  const sourcePath = path.join(directory, "sample-plugin");
  const outputPath = path.join(directory, "dist");
  const pluginsPath = path.join(directory, "installed-plugins");
  const privateKeyPath = path.join(directory, "private.asc");
  const publicKeyPath = path.join(directory, "public.asc");
  await mkdir(sourcePath, { recursive: true });
  await writeFile(path.join(sourcePath, "plugin.yaml"), `apiVersion: v1
name: sample-plugin
version: 1.0.0
type: cli/v1
runtime: subprocess
config: {}
runtimeConfig: {}
`);
  const keys = await openpgp.generateKey({ type: "rsa", rsaBits: 2048, userIDs: [{ name: "Plugin OCI Test" }] });
  await writeFile(privateKeyPath, keys.privateKey);
  await writeFile(publicKeyPath, keys.publicKey);
  try {
    await packagePlugin(sourcePath, { destination: outputPath, keyringPath: privateKeyPath });
    const archive = await readFile(path.join(outputPath, "sample-plugin-1.0.0.tgz"));
    const provenance = await readFile(path.join(outputPath, "sample-plugin-1.0.0.tgz.prov"));
    const descriptor = (mediaType: string, data: Buffer, title?: string): Record<string, unknown> => ({
      mediaType,
      digest: `sha256:${createHash("sha256").update(data).digest("hex")}`,
      size: data.length,
      ...(title === undefined ? {} : { annotations: { "org.opencontainers.image.title": title } }),
    });
    const archiveDescriptor = descriptor("application/vnd.oci.image.layer.v1.tar", archive, "sample-plugin-1.0.0.tgz");
    const provenanceDescriptor = descriptor("application/vnd.oci.image.layer.v1.tar", provenance, "sample-plugin-1.0.0.tgz.prov");
    const configBytes = Buffer.from(JSON.stringify({ name: "sample-plugin", version: "1.0.0" }));
    const configDescriptor = descriptor("application/vnd.helm.plugin.v1+json", configBytes);
    const manifest = Buffer.from(JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      artifactType: "application/vnd.helm.plugin.v1+json",
      config: configDescriptor,
      layers: [archiveDescriptor, provenanceDescriptor],
    }));
    const manifestDigest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
    const blobs = new Map<string, Buffer>([
      [String((archiveDescriptor as { digest: string }).digest), archive],
      [String((provenanceDescriptor as { digest: string }).digest), provenance],
    ]);
    const server = createServer((request, response) => {
      if (request.url === "/v2/demo/plugins/sample/manifests/1.0.0") {
        response.writeHead(200, { "content-type": "application/vnd.oci.image.manifest.v1+json", "docker-content-digest": manifestDigest });
        response.end(manifest);
        return;
      }
      const blobMatch = request.url?.match(/^\/v2\/demo\/plugins\/sample\/blobs\/(sha256:[a-f0-9]+)$/u);
      const blob = blobMatch?.[1] === undefined ? undefined : blobs.get(blobMatch[1]);
      if (blob) {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(blob);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const output = await installPlugin(`oci://127.0.0.1:${address.port}/demo/plugins/sample:1.0.0`, {
        pluginsDirectory: pluginsPath,
        keyringPath: publicKeyPath,
        plainHttp: true,
      });
      assert.match(output, /Plugin OCI Test/u);
      assert.equal((await loadPluginMetadata(path.join(pluginsPath, "sample"))).version, "1.0.0");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("installs a Git plugin and updates its installed checkout", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugin-git-"));
  const sourcePath = path.join(directory, "source");
  const barePath = path.join(directory, "remote.git");
  const pluginsPath = path.join(directory, "installed-plugins");
  const runGit = (cwd: string, ...args: string[]): void => {
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  };
  const writeMetadata = async (version: string): Promise<void> => {
    await writeFile(path.join(sourcePath, "plugin.yaml"), `apiVersion: v1
name: git-plugin
version: ${version}
type: cli/v1
runtime: subprocess
config: {}
runtimeConfig:
  platformHooks:
    update:
    - command: node
      args:
      - -e
      - "require('node:fs').writeFileSync(process.env.HELM_PLUGIN_DIR + '/update-hook-ran', 'yes')"
`);
  };
  try {
    await mkdir(sourcePath, { recursive: true });
    runGit(sourcePath, "init", "-b", "main");
    runGit(sourcePath, "config", "user.name", "Plugin Test");
    runGit(sourcePath, "config", "user.email", "plugin-test@example.invalid");
    await writeMetadata("1.0.0");
    runGit(sourcePath, "add", ".");
    runGit(sourcePath, "commit", "-m", "initial plugin");
    runGit(directory, "clone", "--bare", sourcePath, barePath);
    runGit(sourcePath, "remote", "add", "origin", barePath);
    runGit(sourcePath, "push", "-u", "origin", "main");

    await assert.rejects(installPlugin(pathToFileURL(barePath).href, { pluginsDirectory: pluginsPath }), /Use --verify=false to skip verification/u);
    await installPlugin(pathToFileURL(barePath).href, { pluginsDirectory: pluginsPath, verify: false });
    const installedPath = path.join(pluginsPath, "remote.git");
    assert.equal((await loadPluginMetadata(installedPath)).version, "1.0.0");

    await writeMetadata("1.1.0");
    runGit(sourcePath, "add", "plugin.yaml");
    runGit(sourcePath, "commit", "-m", "update plugin");
    runGit(sourcePath, "push", "origin", "main");
    const updated = await updatePlugins(["git-plugin"], { pluginsDirectory: pluginsPath });
    assert.equal(updated, "Updated plugin: git-plugin\n");
    assert.equal((await loadPluginMetadata(installedPath)).version, "1.1.0");
    assert.equal(await readFile(path.join(installedPath, "update-hook-ran"), "utf8"), "yes");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("signs the metadata in the words of Helm", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const keys = await openpgp.generateKey({ type: "rsa", rsaBits: 2048, userIDs: [{ name: "Metadata Test" }] });
  await writePlugin(directory, "old", "name: old\nversion: 0.1.0\ncommand: run\ndownloaders:\n- {command: get, protocols: [s3]}\nhooks:\n  install: a b\n");
  await writeFile(path.join(directory, "key.asc"), keys.privateKey);
  await packagePlugin(path.join(directory, "old"), { destination: directory, keyringPath: path.join(directory, "key.asc") });

  const provenance = await readFile(path.join(directory, "old-0.1.0.tgz.prov"), "utf8");
  assert.equal(provenance.slice(provenance.indexOf("APIVersion"), provenance.indexOf("\n...\n")), `APIVersion: legacy
Config:
  Protocols:
  - s3
Name: old
Runtime: subprocess
RuntimeConfig:
  PlatformCommand:
  - Architecture: ""
    Args: null
    Command: run
    OperatingSystem: ""
  PlatformHooks:
    install:
    - Architecture: ""
      Args:
      - -c
      - a b
      Command: sh
      OperatingSystem: ""
  ProtocolCommands:
  - PlatformCommand:
    - Architecture: ""
      Args: null
      Command: get
      OperatingSystem: ""
    Protocols:
    - s3
SourceURL: ""
Type: getter/v1
Version: 0.1.0
`);
});

test("goes on with the other plugins after an error", async (context) => {
  const pluginsDirectory = await createTemporaryDirectory(context);
  await writePlugin(pluginsDirectory, "one", "name: one\nversion: 1.0.0\ncommand: echo\n");
  await writePlugin(pluginsDirectory, "two", "name: two\nversion: 2.0.0\ncommand: echo\nhooks:\n  delete: exit 3\n");
  await writeFile(path.join(pluginsDirectory, "one-1.0.0.tgz"), "archive");
  await writeFile(path.join(pluginsDirectory, "one-1.0.0.tgz.prov"), "signature");
  const messages: string[] = [];
  await assert.rejects(
    uninstallPlugins(["missing", "two", "one"], { pluginsDirectory, onMessage: (message) => messages.push(message) }),
    { message: 'plugin: missing not found\nfailed to uninstall plugin two, got error (plugin delete hook for "two" exited with error)' },
  );
  assert.deepEqual(messages, ["Uninstalled plugin: one\n"]);
  assert.deepEqual(await readdir(pluginsDirectory), []);
});

test("leaves out broken plugins and refuses plugins with the same name", async (context) => {
  const pluginsDirectory = await createTemporaryDirectory(context);
  await writePlugin(pluginsDirectory, "good", "name: good\nversion: 1.0.0\ncommand: echo\n");
  await writePlugin(pluginsDirectory, "broken", "name: [\n");
  const warnings: string[] = [];
  const options = { pluginsDirectory, onWarning: (line: string) => warnings.push(line) };
  assert.deepEqual((await listInstalledPlugins(options)).map(({ name }) => name), ["good"]);
  assert.deepEqual((await listInstalledPlugins(options)).map(({ name }) => name), ["good"]);
  assert.equal(warnings.length, 1, "each problem is reported once");
  assert.match(warnings[0] ?? "", /level=WARN msg="failed to load plugin \(ignoring\)" plugin_yaml=\S+broken\/plugin\.yaml/u);

  await writePlugin(pluginsDirectory, "other", "name: good\nversion: 1.0.0\ncommand: echo\n");
  await assert.rejects(listInstalledPlugins(options), /^Error: two plugins claim the name "good" at "\S+good" and "\S+other"$/u);
});

test("refuses archives that write outside of the plugin", async (context) => {
  const directory = await createTemporaryDirectory(context);
  const pluginsDirectory = path.join(directory, "plugins");
  const metadata = createPluginTarFile("bad/plugin.yaml", Buffer.from("name: bad\nversion: 1.0.0\ncommand: echo\n"));
  for (const [name, problem] of [
    ["bad/../../evil", "path contains '..', which is illegal"],
    ["/evil", "path is absolute, which is illegal"],
    ["bad/c:evil", "path contains ':', which is illegal"],
  ] as const) {
    const archivePath = path.join(directory, "bad-1.0.0.tgz");
    await writeFile(archivePath, gzipSync(Buffer.concat([metadata, createPluginTarFile(name, Buffer.from("x")), Buffer.alloc(1024)])));
    await assert.rejects(installPlugin(archivePath, { pluginsDirectory, verify: false }), { message: `failed to extract archive: ${problem}` });
    assert.deepEqual(await readdir(pluginsDirectory), []);
  }
});

async function createTemporaryDirectory(context: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-plugins-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writePlugin(parent: string, name: string, metadata: string): Promise<void> {
  await mkdir(path.join(parent, name));
  await writeFile(path.join(parent, name, "plugin.yaml"), metadata);
}
