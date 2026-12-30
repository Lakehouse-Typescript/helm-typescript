import assert from "node:assert/strict";
import test from "node:test";
import "./isolated-home.js";
import { commands, getCommandFlags, type CommandPath } from "../src/cli/cli-commands.js";
import { indexFlags } from "../src/cli/cli-flags.js";
import { readCommandHelp } from "../src/command-help-snapshots.js";

test("has the help of every command", () => {
  for (const path of Object.keys(commands) as CommandPath[]) assert.match(readCommandHelp(path), /^Usage:$/mu, path);
  assert.match(readCommandHelp("help"), /^Help provides help for any command/u);
});

test("describes the same flags in the help and in the command table", () => {
  const flagLine = /^ {2,6}(?:-(?<shorthand>\w), )?--(?<name>[\w-]+)(?: (?<type>\w+))?/gmu;
  for (const path of Object.keys(commands) as CommandPath[]) {
    const [, flagHelp = ""] = readCommandHelp(path).split(/^Flags:$/mu);
    const { byName } = indexFlags(getCommandFlags(path));
    for (const { groups: { name = "", shorthand } = {} } of flagHelp.matchAll(flagLine)) {
      if (name === "help") continue;
      const flag = byName.get(name);
      assert.ok(flag, `helm ${path} --${name}`);
      assert.equal(flag.shorthand, shorthand, `helm ${path} --${name}`);
    }
  }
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

    const help = readCommandHelp("upgrade");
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
    const hexadecimalQpsHelp = readCommandHelp("upgrade");
    assert.match(hexadecimalQpsHelp, /--qps float32[^\n]*default 4\)/u);

    process.env.HELM_QPS = "nan";
    const nanQpsHelp = readCommandHelp("upgrade");
    assert.match(nanQpsHelp, /--qps float32[^\n]*default NaN/u);

    delete process.env.HELM_COLOR;
    const autoColor = readCommandHelp("create");
    assert.match(autoColor, /--color string[^\n]*default "auto"/u);
    process.env.HELM_COLOR = "always";
    process.env.NO_COLOR = "1";
    const noColor = readCommandHelp("create");
    assert.match(noColor, /--color string[^\n]*default "never"/u);

    process.env.HELM_QPS = "0";
    const noQpsDefault = readCommandHelp("create");
    assert.doesNotMatch(noQpsDefault, /--qps float32[^\n]*\(default/u);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
