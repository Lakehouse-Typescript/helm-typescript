import assert from "node:assert/strict";
import test from "node:test";
import { parseStrvalsInto } from "../src/charts/strvals.js";

test("parses Helm typed scalar, escaped, list, and trailing-comma values", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "truth=true,foldedFalse=falſe,count=-42,leading=001,escaped=one\\,two,list={a,b},last=ok,", "typed");
  assert.deepEqual(values, {
    truth: true,
    foldedFalse: false,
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

test("keeps a terminal empty set-file value without reading a path", async () => {
  const filePaths: string[] = [];
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "empty=", "file", async (filePath) => {
    filePaths.push(filePath);
    return `file:${filePath}`;
  });
  assert.deepEqual(values, { empty: "" });
  assert.deepEqual(filePaths, []);
});

test("reads an empty set-file path when another assignment follows", async () => {
  const filePaths: string[] = [];
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "empty=,next=path", "file", async (filePath) => {
    filePaths.push(filePath);
    return `file:${filePath}`;
  });
  assert.deepEqual(values, { empty: "file:", next: "file:path" });
  assert.deepEqual(filePaths, ["", "path"]);
});

test("retains partial nested mappings after parse errors like Helm", async () => {
  for (const mode of ["typed", "string", "file", "json"] as const) {
    const values: Record<string, unknown> = {};
    await assert.rejects(parseStrvalsInto(values, "outer.inner.bad,", mode, async (filePath) => `file:${filePath}`));
    assert.deepEqual(values, { outer: { inner: { bad: "" } } }, mode);
  }
});

test("keeps set-literal commas and escapes in one value", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "literal=one\\,two,three={a,b}", "literal");
  assert.deepEqual(values, { literal: "one\\,two,three={a,b}" });
});

test("parses empty indexed keys and nested literal list values like Helm", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "empty[0]", "typed");
  await parseStrvalsInto(values, "literal[0].value=one", "literal");
  await parseStrvalsInto(values, "nested[0][0]=two", "literal");
  assert.deepEqual(values, {
    empty: [],
    literal: [{ value: "one" }],
    nested: [["two"]],
  });
});

test("rejects empty nested literal map keys like Helm", async () => {
  await assert.rejects(
    parseStrvalsInto({}, "name1.=name2", "literal"),
    /key map "name1" has no value/u,
  );
});

test("matches Helm index syntax, bounds, and incomplete-index behavior", async () => {
  await assert.rejects(
    parseStrvalsInto({}, "items[no]=value", "typed"),
    /error parsing index: strconv\.Atoi: parsing "no": invalid syntax/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, "items[9223372036854775808]=value", "typed"),
    /error parsing index: strconv\.Atoi: parsing "9223372036854775808": value out of range/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, "items[70000]=value", "typed"),
    /index of 70000 is greater than maximum supported index of 65536/u,
  );

  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "items[1", "typed");
  await parseStrvalsInto(values, "nested[0][1", "typed");
  assert.deepEqual(values, { nested: [] });
});

test("formats unexpected indexed suffixes like Go", async () => {
  await assert.rejects(
    parseStrvalsInto({}, "items[0]name=value", "typed"),
    /unexpected data at end of array index: \['n' 'a' 'm' 'e'\]/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, "items[0]雪=value", "typed"),
    /unexpected data at end of array index: \['雪'\]/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, "items[0]\u00a0=value", "typed"),
    (error) => error instanceof Error && error.message === "unexpected data at end of array index: ['\\u00a0']",
  );
  await assert.rejects(
    parseStrvalsInto({}, "items[0]\u202f=value", "typed"),
    (error) => error instanceof Error && error.message === "unexpected data at end of array index: ['\\u202f']",
  );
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

test("decodes JSON value prefixes before parsing the remaining keys like Go", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["number=001", { number: 0 }],
    ["fraction=1x", { fraction: 1 }],
    ["boolean=truetrue", { boolean: true }],
    ["nil=nullx", { nil: null }],
    ["array=[1]x", { array: [1] }],
    ["object={\"nested\":true}x", { object: { nested: true } }],
  ];
  for (const [source, expected] of cases) {
    const values: Record<string, unknown> = {};
    await assert.rejects(parseStrvalsInto(values, source, "json"));
    assert.deepEqual(values, expected, source);
  }

  const negativeZero: Record<string, unknown> = {};
  await assert.rejects(parseStrvalsInto(negativeZero, "value=-01", "json"));
  assert.equal(Object.is(negativeZero.value, -0), true);

  const completedExponent: Record<string, unknown> = {};
  await assert.rejects(parseStrvalsInto(completedExponent, "value=1e2e", "json"));
  assert.deepEqual(completedExponent, { value: 100 });

  const completedFraction: Record<string, unknown> = {};
  await parseStrvalsInto(completedFraction, "value=0.1..", "json");
  assert.deepEqual(completedFraction, { value: 0.1 });

  const adjacentValues: Record<string, unknown> = {};
  await parseStrvalsInto(adjacentValues, "first=1second=2", "json");
  assert.deepEqual(adjacentValues, { first: 1, second: 2 });

  const indexedValues: Record<string, unknown> = {};
  await assert.rejects(parseStrvalsInto(indexedValues, "items[1]=001", "json"));
  assert.deepEqual(indexedValues, { items: [null, 0] });

  const incompleteNumber: Record<string, unknown> = {};
  await assert.rejects(parseStrvalsInto(incompleteNumber, "number=1e+", "json"), { message: "unexpected EOF" });
  assert.deepEqual(incompleteNumber, {});
});

test("uses Go Unicode whitespace for JSON object detection and value boundaries", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "\u0085{\"nested\":{\"enabled\":true}}\u0085", "json");
  await parseStrvalsInto(values, "scalar=\u0085true\u0085", "json");
  assert.deepEqual(values, { nested: { enabled: true }, scalar: true });

  await assert.rejects(
    parseStrvalsInto({}, "\ufeff{\"nested\":true}", "json"),
    /has no value/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, "scalar=\ufefftrue", "json"),
    { message: "invalid character 'ï' looking for beginning of value" },
  );
});

test("rejects JSON number overflow like Helm", async () => {
  await assert.rejects(
    parseStrvalsInto({}, "value=1e309", "json"),
    /json: cannot unmarshal number 1e309 into Go value of type float64/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, 'value={"nested":[1.7976931348623159e308]}', "json"),
    /json: cannot unmarshal number 1\.7976931348623159e308 into Go value of type float64/u,
  );
  await assert.rejects(
    parseStrvalsInto({}, '{"value":-1e309}', "json"),
    /cannot unmarshal number -1e309 into Go value of type float64/u,
  );

  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, "value=1.7976931348623157e308", "json");
  await parseStrvalsInto(values, 'text="1e309"', "json");
  assert.equal(values.value, Number.MAX_VALUE);
  assert.equal(values.text, "1e309");
});

test("replaces isolated JSON surrogates like Go", async () => {
  const values: Record<string, unknown> = {};
  await parseStrvalsInto(values, String.raw`high="\ud800",low="\udc00",pair="\ud83d\ude00",nested={"\ud800":"\udc00"}`, "json");
  assert.deepEqual(values, {
    high: "\ufffd",
    low: "\ufffd",
    pair: "😀",
    nested: { "\ufffd": "\ufffd" },
  });

  const object: Record<string, unknown> = {};
  await parseStrvalsInto(object, String.raw`{"\ud800":"\udc00"}`, "json");
  assert.deepEqual(object, { "\ufffd": "\ufffd" });
});

test("replaces isolated surrogates at the strvals input boundary like Go", async () => {
  const isolatedSurrogate = String.fromCharCode(0xd800);
  const normalized = "\ufffd";

  const typed: Record<string, unknown> = {};
  await parseStrvalsInto(typed, `value=${isolatedSurrogate}`, "typed");
  assert.deepEqual(typed, { value: normalized });

  const string: Record<string, unknown> = {};
  await parseStrvalsInto(string, `value=${isolatedSurrogate}`, "string");
  assert.deepEqual(string, { value: normalized });

  const literal: Record<string, unknown> = {};
  await parseStrvalsInto(literal, `value=${isolatedSurrogate}`, "literal");
  assert.deepEqual(literal, { value: normalized });

  const json: Record<string, unknown> = {};
  await parseStrvalsInto(json, `value=\"${isolatedSurrogate}\"`, "json");
  assert.deepEqual(json, { value: normalized });

  const filePaths: string[] = [];
  await parseStrvalsInto({}, `value=${isolatedSurrogate}`, "file", async (filePath) => {
    filePaths.push(filePath);
    return "contents";
  });
  assert.deepEqual(filePaths, [normalized]);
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
