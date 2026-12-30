import assert from "node:assert/strict";
import test from "node:test";
import { formatReleaseList, listReleases } from "../src/releases/release-list.js";
import type { HelmStoredRelease, ReleaseStorage } from "../src/releases/release-storage.js";

function release(
  name: string,
  revision: number,
  status: string,
  labels: Readonly<Record<string, string>> = {},
  options: { namespace?: string; lastDeployed?: string; chartName?: string; chartVersion?: string; appVersion?: string } = {},
): HelmStoredRelease {
  return {
    name,
    namespace: options.namespace ?? "default",
    revision,
    status,
    labels,
    ...(options.lastDeployed === undefined ? {} : { lastDeployed: options.lastDeployed }),
    ...(options.chartName === undefined ? {} : { chartName: options.chartName }),
    ...(options.chartVersion === undefined ? {} : { chartVersion: options.chartVersion }),
    ...(options.appVersion === undefined ? {} : { appVersion: options.appVersion }),
  };
}

function storage(releases: readonly HelmStoredRelease[]): ReleaseStorage {
  return { list: async () => releases };
}

test("lists only latest revisions before applying status and label selectors", async () => {
  const rows = await listReleases({ selector: "track=stable" }, storage([
    release("api", 1, "deployed", { track: "stable" }),
    release("api", 2, "failed", { track: "canary" }),
    release("worker", 1, "superseded", { track: "stable" }),
  ]));

  assert.deepEqual(rows.map((row) => row.name), ["worker"]);
  assert.equal(rows[0]?.status, "superseded");
});

test("supports Kubernetes label selector operators and absent labels", async () => {
  const releases = [
    release("alpha", 1, "deployed", { env: "prod", tier: "api", priority: "5" }),
    release("beta", 1, "deployed", { env: "dev", tier: "worker", priority: "2" }),
    release("gamma", 1, "deployed", { env: "stage", priority: "1" }),
  ];

  assert.deepEqual((await listReleases({ selector: "env in (prod, stage)" }, storage(releases))).map((row) => row.name), ["alpha", "gamma"]);
  assert.deepEqual((await listReleases({ selector: "!tier" }, storage(releases))).map((row) => row.name), ["gamma"]);
  assert.deepEqual((await listReleases({ selector: "tier!=api" }, storage(releases))).map((row) => row.name), ["beta", "gamma"]);
  assert.deepEqual((await listReleases({ selector: "priority>2" }, storage(releases))).map((row) => row.name), ["alpha"]);
  assert.deepEqual((await listReleases({ selector: "priority<3" }, storage(releases))).map((row) => row.name), ["beta", "gamma"]);
});

test("rejects invalid release selectors", async () => {
  await assert.rejects(listReleases({ selector: "env in (" }, storage([])), /unable to parse requirement: found '', expected: ',', '\)' or identifier/u);
  await assert.rejects(listReleases({ selector: "bad/key/name=value" }, storage([])), /unable to parse requirement: <nil>: Invalid value: "bad\/key\/name"/u);
});

test("preserves Helm's status filters and superseded history behavior", async () => {
  const releases = [
    release("api", 1, "superseded"),
    release("api", 2, "deployed"),
    release("worker", 1, "failed"),
  ];

  assert.deepEqual((await listReleases({ superseded: true }, storage(releases))).map((row) => row.name), ["api"]);
  assert.deepEqual((await listReleases({ superseded: true, deployed: true }, storage(releases))).map((row) => row.status), ["deployed"]);
  assert.deepEqual((await listReleases({ failed: true }, storage(releases))).map((row) => row.name), ["worker"]);
});

test("sorts and pages releases after filtering", async () => {
  const releases = [
    release("charlie", 1, "deployed", {}, { lastDeployed: "2024-01-03T00:00:00Z" }),
    release("alpha", 1, "deployed", {}, { lastDeployed: "2024-01-02T00:00:00Z" }),
    release("bravo", 1, "deployed", {}, { lastDeployed: "2024-01-02T00:00:30Z" }),
  ];

  assert.deepEqual((await listReleases({}, storage(releases))).map((row) => row.name), ["alpha", "bravo", "charlie"]);
  assert.deepEqual((await listReleases({ reverse: true }, storage(releases))).map((row) => row.name), ["charlie", "bravo", "alpha"]);
  assert.deepEqual((await listReleases({ byDate: true }, storage(releases))).map((row) => row.name), ["alpha", "bravo", "charlie"]);
  assert.deepEqual((await listReleases({ byDate: true, reverse: true, offset: 1, max: 1 }, storage(releases))).map((row) => row.name), ["bravo"]);
  assert.equal((await listReleases({ max: 0 }, storage(releases))).length, 3);
});

test("formats list outputs and Go time layouts", async () => {
  const rows = await listReleases({}, storage([
    release("api", 2, "deployed", {}, {
      lastDeployed: "2024-02-29T17:08:09.120034Z",
      chartName: "api",
      chartVersion: "1.2.3",
      appVersion: "4.5.6",
    }),
  ]));

  assert.equal(rows[0]?.updated, "2024-02-29 17:08:09.120034 +0000 UTC");
  assert.equal((await listReleases({ timeFormat: "2006-01-02 15:04:05Z0700" }, storage([
    release("api", 1, "deployed", {}, { lastDeployed: "2024-02-29T17:08:09.120034Z" }),
  ])))[0]?.updated, "2024-02-29 17:08:09Z");

  assert.equal(formatReleaseList(rows, { output: "json" }), `${JSON.stringify(rows)}\n`);
  assert.equal(formatReleaseList(rows, { short: true }), "api\n");
  assert.equal(formatReleaseList(rows, { short: true, output: "json" }), '["api"]\n');
  assert.match(formatReleaseList(rows, { output: "yaml" }), /^- app_version: 4\.5\.6\n  chart: api-1\.2\.3\n  name: api\n/u);
  assert.match(formatReleaseList(rows), /\t/u);
  assert.equal(formatReleaseList([], { noHeaders: true }), "\n");
  assert.match(formatReleaseList([], { output: "yaml" }), /^\[\]\n$/u);
  assert.match(formatReleaseList(rows, { colorMode: "always" }), /\u001b\[36mdefault\u001b\[0m/u);
});
