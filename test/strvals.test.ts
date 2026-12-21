import assert from "node:assert/strict";
import test from "node:test";
import { parseStrvalsInto } from "../src/strvals.js";

test("parses Helm typed scalar, escaped, list, and trailing-comma values", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "truth=true,count=-42,leading=001,escaped=one\\,two,list={a,b},last=ok,", "typed");
  assert.deepEqual(values, {
    truth: true,
    count: -42n,
    leading: "001",
    escaped: "one,two",
    list: ["a", "b"],
    last: "ok",
  });
});

test("treats commas as assignment separators even inside quotes", async () => {
  await assert.rejects(
    parseStrvalsInto({}, 'quoted="left,right"', "typed"),
    /key .*right.*has no value/u,
  );
});

test("rejects incompatible existing value shapes", async () => {
  const values: Record<string, unknown> = { nested: null };
  await assert.rejects(
    parseStrvalsInto(values, "nested.child=value", "typed"),
    /unable to parse key: interface conversion: interface \{\} is nil, not map\[string\]interface \{\}/u,
  );
  assert.deepEqual(values, { nested: null });
});

test("does not count indexed array levels toward the nested key limit", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, `items${"[0]".repeat(31)}=deep`, "typed");
  let current: unknown = values.items;
  for (let index = 0; index < 31; index += 1) {
    assert.ok(Array.isArray(current));
    current = current[0];
  }
  assert.equal(current, "deep");
});

test("assigns nested mapping values at the end of an indexed path", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "nested[0][0].value=abc", "typed");
  assert.deepEqual(values, { nested: [[{ value: "abc" }]] });
});

test("parses set-string lists as strings", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "items={true,0},plain=001", "string");
  assert.deepEqual(values, { items: ["true", "0"], plain: "001" });
});

test("loads set-file values from scalar and brace-list paths", async () => {
  const values: Record<string, unknown> = {};
  const files: Record<string, string> = { one: "first", two: "second", three: "third" };
  await parseStrvalsInto(values, "files={one,two},single=three", "file", async (filePath) => {
    const value = files[filePath];
    if (value === undefined) throw new Error(`missing test file ${filePath}`);
    return value;
  });
  assert.deepEqual(values, { files: ["first", "second"], single: "third" });
});

test("keeps set-literal commas and escapes in one value", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "literal=one\\,two,three={a,b}", "literal");
  assert.deepEqual(values, { literal: "one\\,two,three={a,b}" });
});

test("merges JSON object assignments and parses indexed JSON values", async () => {
  const values: Record<string, unknown> = { outer: { retained: true, replaced: "old" } };
  await parseStrvalsInto(values, 'outer.replaced={"nested":[1,2]},items[1]="word",empty=', "json");
  assert.deepEqual(values, {
    outer: { retained: true, replaced: { nested: [1, 2] } },
    items: [null, "word"],
    empty: null,
  });

  await parseStrvalsInto(values, '{"outer":{"added":false}}', "json");
  assert.deepEqual(values.outer, { retained: true, replaced: { nested: [1, 2] }, added: false });
});

test("keeps prototype-shaped keys as ordinary values", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "__proto__.polluted=true", "typed");
  await parseStrvalsInto(values, '{"__proto__":{"json":true}}', "json");
  assert.equal(Object.hasOwn(values, "__proto__"), true);
  assert.deepEqual(values["__proto__"], { polluted: true, json: true });
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("accepts Helm's maximum indexed value", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "items[65536]=last", "typed");
  assert.equal((values.items as unknown[]).length, 65_537);
  assert.equal((values.items as unknown[])[65_536], "last");
});
