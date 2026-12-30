import assert from "node:assert/strict";
import test from "node:test";
import "./isolated-home.js";
import { mergeChartValues, mergeUserValues } from "../src/charts/values.js";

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

test("preserves prototype-shaped values as own keys during merges", () => {
  const defaults = JSON.parse('{"__proto__":{"retained":true,"nested":{"before":1}},"outer":{"__proto__":{"retained":true}}}') as Record<string, unknown>;
  const overrides = JSON.parse('{"__proto__":{"nested":{"after":2},"override":true},"outer":{"__proto__":{"override":true}}}') as Record<string, unknown>;
  const expected = JSON.parse('{"__proto__":{"retained":true,"nested":{"before":1,"after":2},"override":true},"outer":{"__proto__":{"retained":true,"override":true}}}') as Record<string, unknown>;

  for (const merged of [mergeChartValues(defaults, overrides), mergeUserValues(defaults, overrides)]) {
    assert.deepEqual(merged, expected);
    assert.equal(Object.hasOwn(merged, "__proto__"), true);
    assert.equal(Object.getPrototypeOf(merged), Object.prototype);
    assert.ok(typeof merged.outer === "object" && merged.outer !== null);
    assert.equal(Object.hasOwn(merged.outer, "__proto__"), true);
    assert.equal(Object.getPrototypeOf(merged.outer), Object.prototype);
  }
});
