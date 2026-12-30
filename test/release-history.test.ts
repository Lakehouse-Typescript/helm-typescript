import assert from "node:assert/strict";
import test from "node:test";
import { formatReleaseHistory, listReleaseHistory } from "../src/releases/release-history.js";
import type { HelmStoredRelease, ReleaseStorage } from "../src/releases/release-storage.js";

function release(revision: number, status: string, options: {
  readonly description?: string;
  readonly lastDeployed?: string;
  readonly rollbackRevision?: number;
  readonly chartName?: string;
} = {}): HelmStoredRelease {
  return {
    name: "sample",
    namespace: "demo",
    revision,
    status,
    labels: { owner: "helm" },
    ...(options.description === undefined ? {} : { description: options.description }),
    ...(options.lastDeployed === undefined ? {} : { lastDeployed: options.lastDeployed }),
    ...(options.rollbackRevision === undefined ? {} : { rollbackRevision: options.rollbackRevision }),
    ...(options.chartName === undefined ? {} : { chartName: options.chartName, chartVersion: "1.2.3", appVersion: "4.5.6" }),
  };
}

function storage(releases: readonly HelmStoredRelease[]): ReleaseStorage {
  return { list: async () => releases };
}

test("history sorts revisions and keeps the newest max entries", async () => {
  const rows = await listReleaseHistory({ releaseName: "sample", max: 2 }, storage([
    release(3, "deployed", { description: "Rolled back to 2", rollbackRevision: 2 }),
    release(1, "superseded", { description: "Initial install" }),
    release(2, "superseded", { description: "Upgraded successfully" }),
  ]));

  assert.deepEqual(rows.map((row) => [row.revision, row.description]), [
    [2, "Upgraded successfully"],
    [3, "Rolled back to 2"],
  ]);
  assert.deepEqual(await listReleaseHistory({ releaseName: "sample", max: 0 }, storage([release(1, "deployed")])), []);
});

test("history validates names and reports missing releases", async () => {
  await assert.rejects(listReleaseHistory({ releaseName: "" }, storage([])), /release name is invalid: $/u);
  await assert.rejects(listReleaseHistory({ releaseName: "Bad_Name" }, storage([])), /release name is invalid: Bad_Name/u);
  await assert.rejects(listReleaseHistory({ releaseName: "missing" }, storage([])), /release: not found/u);
});

test("history formats table output and adds rollback revisions on request", async () => {
  const rows = await listReleaseHistory({ releaseName: "sample" }, storage([
    release(3, "deployed", {
      description: "Rolled back to 2",
      lastDeployed: "2024-05-06T07:08:09Z",
      rollbackRevision: 2,
      chartName: "sample",
    }),
  ]));
  const plain = formatReleaseHistory(rows);
  const withRollback = formatReleaseHistory(rows, { showRollbackRevision: true });

  assert.match(plain, /^REVISION\s+UPDATED\s+STATUS\s+CHART\s+APP VERSION\s+DESCRIPTION\s*\n/u);
  assert.match(plain, /Mon May  6 07:08:09 2024/u);
  assert.match(plain, /sample-1\.2\.3/u);
  assert.doesNotMatch(plain, /ROLLBACK/u);
  assert.match(formatReleaseHistory(rows, { output: "yaml" }), /updated: "2024-05-06T07:08:09Z"/u);
  assert.match(withRollback, /^REVISION\s+UPDATED\s+STATUS\s+CHART\s+APP VERSION\s+ROLLBACK\s+DESCRIPTION\s*\n/u);
  assert.match(withRollback, /\t2\s+Rolled back to 2/u);
});

test("history JSON and YAML include rollback data and omit zero update timestamps", async () => {
  const rows = await listReleaseHistory({ releaseName: "sample" }, storage([
    release(1, "deployed", { lastDeployed: "0001-01-01T00:00:00Z", rollbackRevision: 0 }),
  ]));

  assert.equal(formatReleaseHistory(rows, { output: "json" }), '[{"revision":1,"status":"deployed","chart":"MISSING","app_version":"MISSING","description":""}]\n');
  assert.equal(formatReleaseHistory(rows, { output: "yaml" }), "- app_version: MISSING\n  chart: MISSING\n  description: \"\"\n  revision: 1\n  status: deployed\n");
  assert.match(formatReleaseHistory(rows), /Mon Jan  1 00:00:00 0001/u);
});
