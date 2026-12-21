import assert from "node:assert/strict";
import test from "node:test";
import { getCommandHelpSnapshot } from "../src/command-help-snapshots.js";

test("uses Helm help output for commands and aliases", () => {
  const createHelp = getCommandHelpSnapshot("create", ["--help"]);
  assert.ok(createHelp?.startsWith("\nThis command creates a chart directory"));
  assert.equal(createHelp, getCommandHelpSnapshot("create", []));
  const helpHelp = getCommandHelpSnapshot("help", []);
  assert.ok(helpHelp?.startsWith("Help provides help for any command"));
  assert.equal(helpHelp, getCommandHelpSnapshot("help", ["--help"]));
  assert.equal(
    getCommandHelpSnapshot("dep", ["build"]),
    getCommandHelpSnapshot("dependency", ["build", "--help"]),
  );
  assert.equal(getCommandHelpSnapshot("unknown-command", []), undefined);
});

test("updates help defaults from the active environment", () => {
  const names = [
    "GNUPGHOME", "HELM_BURST_LIMIT", "HELM_COLOR", "HELM_CONTENT_CACHE", "HELM_MAX_HISTORY", "HELM_NAMESPACE",
    "HELM_PLUGINS", "HELM_QPS", "HELM_REGISTRY_CONFIG", "HELM_REPOSITORY_CACHE", "HELM_REPOSITORY_CONFIG", "NO_COLOR",
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    process.env.GNUPGHOME = "/tmp/help-gnupg";
    process.env.HELM_BURST_LIMIT = "123";
    process.env.HELM_COLOR = "always";
    process.env.HELM_CONTENT_CACHE = "/tmp/help-content";
    process.env.HELM_MAX_HISTORY = "17";
    process.env.HELM_NAMESPACE = "review";
    process.env.HELM_PLUGINS = "/tmp/help-plugins";
    process.env.HELM_QPS = "0.12345";
    process.env.HELM_REGISTRY_CONFIG = "/tmp/help-registry.json";
    process.env.HELM_REPOSITORY_CACHE = "/tmp/help-repository";
    process.env.HELM_REPOSITORY_CONFIG = "/tmp/help-repositories.yaml";
    delete process.env.NO_COLOR;

    const help = getCommandHelpSnapshot("upgrade", []);
    assert.ok(help);
    assert.match(help, /namespace scope for this request \(default "review"\)/u);
    assert.match(help, /--history-max int[^\n]*default 17/u);
    assert.match(help, /--burst-limit int[^\n]*default 123/u);
    assert.match(help, /--qps float32[^\n]*default 0\.12345/u);
    assert.match(help, /--color string[^\n]*default "always"/u);
    assert.match(help, /default "\/tmp\/help-content"/u);
    assert.match(help, /default "\/tmp\/help-registry\.json"/u);
    assert.match(help, /default "\/tmp\/help-repository"/u);
    assert.match(help, /default "\/tmp\/help-repositories\.yaml"/u);
    assert.match(help, /default "\/tmp\/help-gnupg\/pubring\.gpg"/u);

    process.env.HELM_QPS = "0x1p2";
    const hexadecimalQpsHelp = getCommandHelpSnapshot("upgrade", []);
    assert.ok(hexadecimalQpsHelp);
    assert.match(hexadecimalQpsHelp, /--qps float32[^\n]*default 4\)/u);

    process.env.HELM_QPS = "nan";
    const nanQpsHelp = getCommandHelpSnapshot("upgrade", []);
    assert.ok(nanQpsHelp);
    assert.match(nanQpsHelp, /--qps float32[^\n]*default NaN/u);

    delete process.env.HELM_COLOR;
    const autoColor = getCommandHelpSnapshot("create", []);
    assert.ok(autoColor);
    assert.match(autoColor, /--color string[^\n]*default "auto"/u);
    process.env.HELM_COLOR = "always";
    process.env.NO_COLOR = "1";
    const noColor = getCommandHelpSnapshot("create", []);
    assert.ok(noColor);
    assert.match(noColor, /--color string[^\n]*default "never"/u);

    process.env.HELM_QPS = "0";
    const noQpsDefault = getCommandHelpSnapshot("create", []);
    assert.ok(noQpsDefault);
    assert.doesNotMatch(noQpsDefault, /--qps float32[^\n]*\(default/u);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
