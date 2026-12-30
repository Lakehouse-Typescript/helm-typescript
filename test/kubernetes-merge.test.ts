import assert from "node:assert/strict";
import test from "node:test";
import { createKubernetesPatch } from "../src/kubernetes/kubernetes-merge.js";
import { parseKubernetesJson } from "../src/kubernetes/kubernetes-json.js";
import { indexResources, type KubernetesResource } from "../src/kubernetes/kubernetes-resources.js";

// What the patches contain is compared with Helm's own code in go-recordings.test.ts.

test("release matching keeps the first manifest and distinguishes versions only during discovery", () => {
  const first: KubernetesResource = {
    name: "api", namespace: "shop", object: { spec: { replicas: 3 } },
    mapping: { group: "example.com", version: "v1", kind: "App", resource: "apps", isNamespaced: true },
  };
  const duplicate = { ...first, object: { spec: { replicas: 5 } } };
  const nextVersion = { ...first, mapping: { ...first.mapping, version: "v2" } };
  const otherNamespace = { ...first, namespace: "warehouse" };
  const otherGroup = { ...first, mapping: { ...first.mapping, group: "other.com" } };
  const otherKind = { ...first, mapping: { ...first.mapping, kind: "Task" } };
  const originals = [first, duplicate, otherNamespace, otherGroup, otherKind];
  const find = indexResources(originals);
  assert.equal(find(nextVersion), first);
  for (const resource of [first, otherNamespace, otherGroup, otherKind]) assert.equal(find({ ...resource }), resource);
  assert.equal(find({ ...first, name: "worker" }), undefined);
  assert.equal(indexResources(originals, { matchVersion: true })(nextVersion), undefined);
  assert.equal(indexResources([...originals, nextVersion], { matchVersion: true })(nextVersion), nextVersion);
});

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
