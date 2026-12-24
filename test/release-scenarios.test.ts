import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getRecordingFile, runScenario } from "./release-scenario-runner.js";
import { scenarios } from "./release-scenarios.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("works with releases like Helm", { concurrency: Math.max(1, Math.min(4, os.availableParallelism() - 1)) }, async (context) => {
  await Promise.all(Object.entries(scenarios).map(([name, scenario]) => context.test(name, async () => {
    assert.equal(await runScenario([process.execPath, cli], scenario), await readFile(getRecordingFile(name), "utf8"));
  })));
});
