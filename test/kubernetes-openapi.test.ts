import assert from "node:assert/strict";
import test from "node:test";
import { validateKubernetesResources, type KubernetesOpenApiV2Document } from "../src/kubernetes-openapi.js";

test("validates Kubernetes resources against their OpenAPI v2 definitions", () => {
  const openApi: KubernetesOpenApiV2Document = {
    definitions: {
      "io.k8s.api.core.v1.ConfigMap": {
        type: "object",
        "x-kubernetes-group-version-kind": [{ group: "", version: "v1", kind: "ConfigMap" }],
        properties: {
          apiVersion: { type: "string" },
          kind: { type: "string" },
          data: { type: "object", additionalProperties: { type: "string" } },
        },
      },
    },
  };

  validateKubernetesResources([{
    apiVersion: "v1",
    kind: "ConfigMap",
    data: { message: "hello" },
  }], openApi);

  assert.throws(() => validateKubernetesResources([{
    apiVersion: "v1",
    kind: "ConfigMap",
    data: { count: 3 },
  }], openApi), /Kubernetes OpenAPI validation failed for v1 ConfigMap: \/data\/count must be string/u);
});

test("accepts Kubernetes int-or-string fields and leaves unmatched custom resource kinds to the API server", () => {
  const openApi: KubernetesOpenApiV2Document = {
    definitions: {
      "io.k8s.api.core.v1.ServicePort": {
        type: "object",
        "x-kubernetes-group-version-kind": [{ group: "", version: "v1", kind: "ServicePort" }],
        properties: {
          port: { type: "integer" },
          targetPort: { type: "string", "x-kubernetes-int-or-string": true },
        },
      },
    },
  };

  validateKubernetesResources([{ apiVersion: "v1", kind: "ServicePort", port: 80, targetPort: 8080 }], openApi);
  validateKubernetesResources([{ apiVersion: "v1", kind: "ServicePort", port: 80, targetPort: "http" }], openApi);
  validateKubernetesResources([{ apiVersion: "example.io/v1", kind: "Sample", spec: { enabled: true } }], openApi);
});
