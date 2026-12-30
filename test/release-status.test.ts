import assert from "node:assert/strict";
import test from "node:test";
import "./isolated-home.js";
import { formatReleaseStatus } from "../src/releases/release-status.js";
import type { HelmStoredRelease } from "../src/releases/release-storage.js";

test("formats release status as Helm-style table, JSON, and YAML", () => {
  const stored: HelmStoredRelease = {
    name: "flummoxed-chickadee",
    namespace: "default",
    revision: 0,
    status: "deployed",
    lastDeployed: "2016-01-16T00:00:00Z",
    notes: "release notes",
    labels: {},
  };

  assert.equal(formatReleaseStatus(stored), [
    "NAME: flummoxed-chickadee",
    "LAST DEPLOYED: Sat Jan 16 00:00:00 2016",
    "NAMESPACE: default",
    "STATUS: deployed",
    "REVISION: 0",
    "DESCRIPTION: ",
    "TEST SUITE: None",
    "NOTES:",
    "release notes",
    "",
  ].join("\n"));
  assert.equal(formatReleaseStatus(stored, {}, "json"), "{\"name\":\"flummoxed-chickadee\",\"info\":{\"last_deployed\":\"2016-01-16T00:00:00Z\",\"status\":\"deployed\",\"notes\":\"release notes\"},\"namespace\":\"default\"}\n");
  assert.equal(formatReleaseStatus(stored, {}, "yaml"), [
    "info:",
    '  last_deployed: "2016-01-16T00:00:00Z"',
    "  notes: release notes",
    "  status: deployed",
    "name: flummoxed-chickadee",
    "namespace: default",
    "",
  ].join("\n"));

  const table = {
    apiVersion: "meta.k8s.io/v1",
    kind: "Table",
    columnDefinitions: [
      { name: "Name", type: "string", format: "name", priority: 0 },
      { name: "Data", type: "string", format: "", priority: 0 },
    ],
    rows: [{ cells: ["sample", "1"] }],
  };
  const withoutNotes: HelmStoredRelease = { ...stored };
  delete (withoutNotes as { notes?: string }).notes;
  assert.match(formatReleaseStatus(withoutNotes, { "v1/ConfigMap": [table] }), /RESOURCES:\n==> v1\/ConfigMap\nNAME     DATA\nsample   1\n\n\nTEST SUITE: None\n/u);
  assert.match(formatReleaseStatus(withoutNotes, {
    "v1/ConfigMap": [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "sample", creationTimestamp: "2024-01-01T00:00:00Z" }, data: { one: "a", two: "b" } }],
  }), /RESOURCES:\n==> v1\/ConfigMap\nNAME     AGE\nsample   \d+[a-z]+(?:\d+[a-z]+)?\n/u);
  assert.match(formatReleaseStatus(stored, {}, "table", "always"), /NAMESPACE: \u001b\[36mdefault\u001b\[0m\nSTATUS: \u001b\[32mdeployed\u001b\[0m/u);
});
