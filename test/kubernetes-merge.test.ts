import assert from "node:assert/strict";
import test from "node:test";
import { createKubernetesPatch } from "../src/kubernetes/kubernetes-merge.js";
import { parseKubernetesJson } from "../src/kubernetes/kubernetes-json.js";

// What the patches contain is compared with Helm's own code in go-recordings.test.ts.

test("uses strategic patches only for the types of Kubernetes", () => {
  const create = (apiVersion: string, kind: string) => {
    const resource = { apiVersion, kind, metadata: { name: "sample" } };
    return createKubernetesPatch(resource, resource, resource).contentType;
  };
  assert.equal(create("apps/v1", "Deployment"), "application/strategic-merge-patch+json");
  assert.equal(create("apiextensions.k8s.io/v1", "CustomResourceDefinition"), "application/strategic-merge-patch+json");
  assert.equal(create("apiextensions.k8s.io/v1beta1", "CustomResourceDefinition"), "application/merge-patch+json");
  assert.equal(create("example.com/v1", "Deployment"), "application/merge-patch+json");
});

test("keeps large whole numbers exact in patches", () => {
  const create = (count: string) => parseKubernetesJson(`{"apiVersion":"example.com/v1","kind":"Widget","spec":{"count":${count}}}`) as Record<string, unknown>;
  assert.deepEqual(createKubernetesPatch(create("1"), create("9007199254740993"), create("1")).document, { spec: { count: 9007199254740993n } });
});
