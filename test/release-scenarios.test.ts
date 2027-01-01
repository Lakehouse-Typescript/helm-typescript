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
    const cluster = { ...scenario.cluster, requireReleaseUid: true };
    const startYear = new Date().getUTCFullYear();
    let actual = await runScenario([process.execPath, cli], { ...scenario, cluster });
    let expected = await readFile(getRecordingFile(name), "utf8");
    if (name === "lists") {
      // The year-only layout reports the deployment year in UTC, including across New Year.
      const yearField = /\t(\d{4})(?= +\tdeployed\t)/gu;
      const endYear = new Date().getUTCFullYear();
      actual = actual.replace(yearField, (_field, year: string) => {
        assert.ok(Number(year) === startYear || Number(year) === endYear);
        return "\tYEAR";
      });
      expected = expected.replace(yearField, "\tYEAR");
    }
    // The cluster has checked these UIDs against the actual objects. Helm sends plain deletes.
    actual = actual.replace(/^(> DELETE \S+ application\/json \{)"preconditions":\{"uid":"uid-\d+"\},/gmu, "$1");
    if (name === "waiting takes too long") {
      // The second install uses --replace. Both objects predate it and must survive its failure.
      const [steps, retained] = actual.split("\nobjects\n");
      assert.deepEqual(retained?.trim().split("\n").map((line) => {
        const { kind, metadata } = JSON.parse(line);
        return [kind, metadata.name, metadata.generation];
      }), [["Deployment", "stuck", 1], ["ConfigMap", "one", 1]]);
      actual = `${steps}\nobjects\n`;
      expected = expected.replace(/^> DELETE \S+\/(?:deployments\/stuck|configmaps\/one) application\/json \{"propagationPolicy":"Background"\} -> 200\n/gmu, "");
    }
    assert.equal(actual, expected);
  })));
});
