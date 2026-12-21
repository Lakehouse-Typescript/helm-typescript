import assert from "node:assert/strict";
import test from "node:test";
import { mergeChartValues } from "../src/values.js";

test("user values replace scalars and arrays and merge mappings", () => {
  const defaults = {
    replicas: 1,
    image: { repository: "example/app", tag: "1.0" },
    ports: [80, 443],
  };
  const overrides = {
    replicas: 3,
    image: { tag: "2.0" },
    ports: [8080],
    extra: true,
  };

  assert.deepEqual(mergeChartValues(defaults, overrides), {
    replicas: 3,
    image: { repository: "example/app", tag: "2.0" },
    ports: [8080],
    extra: true,
  });
  assert.deepEqual(defaults, {
    replicas: 1,
    image: { repository: "example/app", tag: "1.0" },
    ports: [80, 443],
  });
});

test("null user values remove defaults while preserving unrelated nulls", () => {
  assert.deepEqual(
    mergeChartValues({ image: { tag: "latest", digest: null }, replicas: 1 }, { image: { tag: null }, optional: null }),
    { image: {}, replicas: 1, optional: null },
  );
});

test("mappings can replace scalar defaults and scalar values can replace mappings", () => {
  assert.deepEqual(mergeChartValues({ feature: true, config: { enabled: true } }, { feature: { mode: "safe" }, config: false }), {
    feature: { mode: "safe" },
    config: false,
  });
});
