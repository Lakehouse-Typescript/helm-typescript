import assert from "node:assert/strict";
import test from "node:test";
import { commands, getCommandFlags, type RunnableCommandPath } from "../src/cli/cli-commands.js";
import { flag, parseFlags } from "../src/cli/cli-flags.js";
import { loadCommandRunner } from "../src/cli/cli-main.js";
import { readGoCsvRecord } from "../src/compat/encoding/go-csv.js";
import { parseGoDuration, parseGoInteger } from "../src/compat/go-parse.js";

const flags = {
  all: flag.boolean({ shorthand: "a" }),
  quiet: flag.boolean({ shorthand: "q" }),
  max: flag.integer({ shorthand: "m" }),
  set: flag.stringArray(),
  apiVersions: flag.stringSlice(),
};

test("reads long, short and combined flags", () => {
  const { options, positionals, changed } = parseFlags(["-qam3", "x", "--set", "a=1,b=2", "--set=c", "--api-versions=v1,v2", "--api-versions", "v3", "-", "--", "--max"], flags);
  assert.deepEqual(options, { quiet: true, all: true, max: 3, set: ["a=1,b=2", "c"], apiVersions: ["v1", "v2", "v3"] });
  assert.deepEqual(positionals, ["x", "-", "--max"]);
  assert.deepEqual([...changed].sort(), ["all", "api-versions", "max", "quiet", "set"]);
});

test("reports wrong flags like Helm", () => {
  for (const [args, message] of [
    [["--nope"], "unknown flag: --nope"],
    [["-qz"], "unknown shorthand flag: 'z' in -z"],
    [["--max"], "flag needs an argument: --max"],
    [["-m"], "flag needs an argument: 'm' in -m"],
    [["-m", "1x"], 'invalid argument "1x" for "-m, --max" flag: strconv.ParseInt: parsing "1x": invalid syntax'],
    [["--all=maybe"], 'invalid argument "maybe" for "-a, --all" flag: strconv.ParseBool: parsing "maybe": invalid syntax'],
    [["--=x"], "bad flag syntax: --=x"],
  ] as const) assert.throws(() => parseFlags(args, flags), { message }, args.join(" "));
});

test("keeps labels with the names of object properties", () => {
  const { options: { labels } } = parseFlags(["--labels", "__proto__=helm,team=platform", "--labels", "__proto__=final"], getCommandFlags("install"));
  assert.equal(Object.getPrototypeOf(labels), Object.prototype);
  assert.deepEqual(Object.entries(labels ?? {}), [["__proto__", "final"], ["team", "platform"]]);
});

test("reads numbers and durations like Go", () => {
  assert.deepEqual(["10", "-0x1F", "0b101", "0o17", "017", "1_000"].map(parseGoInteger), [10n, -31n, 5n, 15n, 15n, 1000n]);
  for (const text of ["", "1e3", "08", "_1", "1__0", "0x"]) assert.throws(() => parseGoInteger(text), /invalid syntax/u, text);
  assert.throws(() => parseGoInteger("9223372036854775808"), /value out of range/u);

  assert.deepEqual(["1h2m3.5s", "-1.5h", ".5ms", "0", "1us1µs"].map(parseGoDuration), [3_723_500_000_000n, -5_400_000_000_000n, 500_000n, 0n, 2_000n]);
  assert.throws(() => parseGoDuration("5"), { message: 'time: missing unit in duration "5"' });
  assert.throws(() => parseGoDuration("1d"), { message: 'time: unknown unit "d" in duration "1d"' });
});

test("splits comma-separated values like Go", () => {
  assert.deepEqual(readGoCsvRecord('a,"b,c","d ""e""",'), ["a", "b,c", 'd "e"', ""]);
  assert.deepEqual(readGoCsvRecord('\n"two\nlines",x\nnext'), ["two\nlines", "x"]);
  assert.throws(() => readGoCsvRecord('a"b'), { message: 'parse error on line 1, column 2: bare " in non-quoted field' });
  assert.throws(() => readGoCsvRecord('"a'), { message: 'parse error on line 1, column 3: extraneous or missing " in quoted-field' });
  assert.throws(() => readGoCsvRecord(""), { message: "EOF" });
});

test("every command has a runner", async () => {
  for (const [path, command] of Object.entries(commands)) {
    if (!("isGroup" in command)) assert.equal(typeof await loadCommandRunner(path as RunnableCommandPath), "function", path);
  }
});
