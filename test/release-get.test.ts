import assert from "node:assert/strict";
import test from "node:test";
import "./isolated-home.js";
import {
  formatReleaseHooks,
  formatReleaseAll,
  formatReleaseMetadata,
  formatReleaseManifest,
  formatReleaseNotes,
  formatReleaseValues,
  getRelease,
  getReleaseMetadata,
  getReleaseValues,
} from "../src/releases/release-get.js";
import { formatReleaseAllTemplate } from "../src/releases/release-template.js";
import type { HelmStoredRelease, ReleaseStorage } from "../src/releases/release-storage.js";

function release(revision: number, options: Partial<HelmStoredRelease> = {}): HelmStoredRelease {
  return {
    name: "sample",
    namespace: "demo",
    revision,
    status: revision === 3 ? "deployed" : "superseded",
    labels: { owner: "helm" },
    ...options,
  };
}

function storage(releases: readonly HelmStoredRelease[]): ReleaseStorage {
  return { list: async () => releases };
}

test("selects the latest release revision or an explicitly requested revision", async () => {
  const releases = [release(2), release(1), release(3)];
  assert.equal((await getRelease({ releaseName: "sample" }, storage(releases))).revision, 3);
  assert.equal((await getRelease({ releaseName: "sample", revision: 1 }, storage(releases))).revision, 1);
  await assert.rejects(getRelease({ releaseName: "sample", revision: 4 }, storage(releases)), /release: not found/u);
  await assert.rejects(getRelease({ releaseName: "missing" }, storage(releases)), /release: not found/u);
});

test("returns stored and computed release values", () => {
  const stored = release(3, {
    config: { replicaCount: 3, image: { repository: "example/app" } },
    chart: {
      metadata: { apiVersion: "v2", name: "sample", version: "1.2.3" },
      values: { replicaCount: 1, image: { repository: "example/default", tag: "1.2.3" } },
      dependencies: [],
    },
  });

  assert.deepEqual(getReleaseValues(stored), { replicaCount: 3, image: { repository: "example/app" } });
  assert.deepEqual(getReleaseValues(stored, true), { replicaCount: 3, image: { repository: "example/app", tag: "1.2.3" } });
  assert.equal(formatReleaseValues(stored.config), "USER-SUPPLIED VALUES:\nimage:\n  repository: example/app\nreplicaCount: 3\n");
  assert.equal(formatReleaseValues(stored.config, { allValues: true, output: "json" }), '{"image":{"repository":"example/app"},"replicaCount":3}\n');
});

test("formats stored manifests, notes, and hook manifests", () => {
  const stored = release(3, {
    manifest: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n",
    notes: "Chart notes\nsecond line\n",
    hooks: [{ path: "sample/templates/hook.yaml", manifest: "apiVersion: batch/v1\nkind: Job" }],
  });

  assert.equal(formatReleaseManifest(stored), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n\n");
  assert.equal(formatReleaseNotes(stored), "NOTES:\nChart notes\nsecond line\n\n");
  assert.equal(formatReleaseHooks(stored), "---\n# Source: sample/templates/hook.yaml\napiVersion: batch/v1\nkind: Job\n");
  assert.equal(formatReleaseNotes(release(1)), "");
  assert.equal(formatReleaseHooks(release(1)), "");
});

test("formats Helm release metadata in table, JSON, and YAML", () => {
  const stored = release(3, {
    namespace: "demo",
    lastDeployed: "2024-05-06T07:08:09Z",
    chartName: "sample",
    chartVersion: "1.2.3",
    appVersion: "4.5.6",
    chart: {
      metadata: {
        annotations: { supported: "true", category: "web-apps" },
        dependencies: [
          { name: "z-plugin", version: "1.0.0" },
          { name: "a-plugin", version: "2.0.0" },
        ],
      },
      values: {},
      dependencies: [],
    },
    labels: { key2: "value2", key1: "value1" },
  });
  const metadata = getReleaseMetadata(stored);

  assert.equal(formatReleaseMetadata(metadata), [
    "NAME: sample",
    "CHART: sample",
    "VERSION: 1.2.3",
    "APP_VERSION: 4.5.6",
    "ANNOTATIONS: category=web-apps,supported=true",
    "LABELS: key1=value1,key2=value2",
    "DEPENDENCIES: a-plugin,z-plugin",
    "NAMESPACE: demo",
    "REVISION: 3",
    "STATUS: deployed",
    "DEPLOYED_AT: 2024-05-06T07:08:09Z",
    "APPLY_METHOD: client-side apply (defaulted)",
    "",
  ].join("\n"));
  assert.match(formatReleaseMetadata(metadata, "json"), /"name":"sample".*"deployedAt":"2024-05-06T07:08:09Z"/u);
  assert.match(formatReleaseMetadata(metadata, "yaml"), /deployedAt: "2024-05-06T07:08:09Z"/u);
});

test("formats the complete stored release summary and evaluates a release template", () => {
  const stored = release(1, {
    name: "thomas-guide",
    namespace: "default",
    status: "deployed",
    lastDeployed: "1977-09-02T22:04:05Z",
    description: "Release mock",
    notes: "Some mock release notes!",
    chartName: "foo",
    chartVersion: "0.1.0-beta.1",
    appVersion: "1.0",
    config: { name: "value" },
    chart: {
      metadata: { apiVersion: "v2", name: "foo", version: "0.1.0-beta.1", appVersion: "1.0" },
      values: {},
      dependencies: [],
    },
    manifest: "apiVersion: v1\nkind: Secret\nmetadata:\n  name: fixture\n",
    hooks: [{
      name: "pre-install-hook",
      kind: "Job",
      path: "pre-install-hook.yaml",
      manifest: "apiVersion: v1\nkind: Job\nmetadata:\n  annotations:\n    \"helm.sh/hook\": pre-install\n",
      events: ["pre-install"],
      last_run: { started_at: "", completed_at: "", phase: "" },
    }],
  });

  assert.equal(formatReleaseAll(stored), [
    "NAME: thomas-guide",
    "LAST DEPLOYED: Fri Sep  2 22:04:05 1977",
    "NAMESPACE: default",
    "STATUS: deployed",
    "REVISION: 1",
    "CHART: foo",
    "VERSION: 0.1.0-beta.1",
    "APP_VERSION: 1.0",
    "DESCRIPTION: Release mock",
    "TEST SUITE: None",
    "USER-SUPPLIED VALUES:",
    "name: value",
    "",
    "COMPUTED VALUES:",
    "name: value",
    "",
    "HOOKS:",
    "---",
    "# Source: pre-install-hook.yaml",
    "apiVersion: v1",
    "kind: Job",
    "metadata:",
    "  annotations:",
    "    \"helm.sh/hook\": pre-install",
    "",
    "MANIFEST:",
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "  name: fixture",
    "",
    "NOTES:",
    "Some mock release notes!",
    "",
  ].join("\n"));
  assert.equal(formatReleaseAllTemplate(stored, "{{.Release.Chart.Metadata.Version}}"), "0.1.0-beta.1");
});
