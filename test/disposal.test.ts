import assert from "node:assert/strict";
import { test } from "node:test";
import { KubernetesReleaseStorage } from "../src/index.js";

test("KubernetesReleaseStorage forwards close failures on disposal", async () => {
  const resource = Object.create(KubernetesReleaseStorage.prototype);
  const failure = new Error("Cleanup failed");
  let calls = 0;
  resource.close = async () => {
    calls++;
    throw failure;
  };
  await assert.rejects(resource[Symbol.asyncDispose](), error => error === failure);
  assert.equal(calls, 1);
});
