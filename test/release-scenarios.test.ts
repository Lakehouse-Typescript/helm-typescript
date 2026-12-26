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
    let actual = await runScenario([process.execPath, cli], scenario);
    // Helm sends plain deletes. Check the additional UID guards before comparing with its recordings.
    const guarded: string[] = [];
    actual = actual.replace(/^(> DELETE (\S+) application\/json \{)"preconditions":\{"uid":"uid-\d+"\},/gmu, (_, prefix, path) => {
      guarded.push(path);
      return prefix;
    });
    const stuck = "/apis/apps/v1/namespaces/default/deployments/stuck";
    if (name === "an upgrade that cleans up" || name === "an upgrade that is rolled back") {
      assert.deepEqual(guarded, ["/api/v1/namespaces/default/configmaps/new", stuck]);
    } else assert.deepEqual(guarded, name === "an interrupted upgrade" ? [stuck] : []);
    assert.equal(actual, await readFile(getRecordingFile(name), "utf8"));
  })));
});
