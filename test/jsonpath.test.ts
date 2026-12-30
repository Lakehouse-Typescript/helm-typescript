import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import "./isolated-home.js";
import { renderJsonPathTemplate, renderJsonPathTemplateBytes } from "../src/schema/jsonpath.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("renders JSONPath fields, wildcards, filters, ranges, and literals", () => {
  const values = {
    nestedKey: { simpleKey: "simpleValue" },
    items: [
      { name: "one", rank: "1", age: 1 },
      { name: "two", rank: "2", age: 2 },
    ],
  };

  assert.equal(renderJsonPathTemplate("{$.nestedKey.simpleKey}", values), "simpleValue");
  assert.equal(renderJsonPathTemplate("{.items[*].name}", values), "one two");
  assert.equal(renderJsonPathTemplate("{.items[0,1].name}", values), "one two");
  assert.equal(renderJsonPathTemplate("{.items[0:2].name}", values), "one two");
  assert.equal(renderJsonPathTemplate("{..name}", values), "one two");
  assert.equal(renderJsonPathTemplate('{.items[?(@.rank>"1")].name}', values), "two");
  assert.equal(renderJsonPathTemplate("{.items[?(@.age>1.0)].name}", values), "two");
  assert.equal(renderJsonPathTemplate('{range .items[*]}{.name}{","}{end}', values), "one,two,");
  assert.equal(renderJsonPathTemplate('{"key="}{.nestedKey.simpleKey}', values), "key=simpleValue");
});

test("matches Helm JSONPath execution behavior for numeric filters and optional fields", () => {
  const values = {
    items: [
      { name: "one", age: 1 },
      { name: "two", age: 2 },
    ],
  };

  assert.equal(renderJsonPathTemplate("{.items[?(@.age>1)].name}", values), "");
  assert.equal(renderJsonPathTemplate("{.items[?(@.name)].name}", values), "one two");
  assert.equal(renderJsonPathTemplate("{.items[?(@.missing==\"yes\")].name}", values), "");
});

test("matches Kubernetes JSONPath string wildcards, recursion, and bracket selectors", () => {
  const values = { value: "é", items: ["one", "two"] };

  assert.equal(renderJsonPathTemplate("{.value.*}", values), "195 169");
  assert.equal(renderJsonPathTemplate("{.value..}", values), "é");
  assert.equal(renderJsonPathTemplate("{.value[*]}", values), "");
  assert.equal(renderJsonPathTemplate("{.value[:]}", values), "");
  assert.equal(renderJsonPathTemplate("{.items[*]}", values), "one two");
  assert.equal(renderJsonPathTemplate("{.items[:]}", values), "one two");
});

test("rejects adjacent recursive descent operators like Kubernetes JSONPath", () => {
  assert.throws(
    () => renderJsonPathTemplate("{....name}", { items: [{ name: "one" }] }),
    /error parsing jsonpath \{\.\.\.\.name\}: invalid multiple recursive descent/u,
  );
  assert.equal(renderJsonPathTemplate("{.. .name}", { items: [{ name: "one" }] }), "one");
});

test("decodes quoted JSONPath literals with Kubernetes Go escape rules", () => {
  const cases: readonly (readonly [string, string])[] = [
    [String.raw`{"\a"}`, "\u0007"],
    [String.raw`{"\v"}`, "\u000b"],
    [String.raw`{"\n"}`, "\n"],
    [String.raw`{"\x41"}`, "A"],
    [String.raw`{"\101"}`, "A"],
    [String.raw`{"\u00e9"}`, "é"],
    [String.raw`{"\U0001F600"}`, "😀"],
    [String.raw`{"\""}`, "\""],
    [String.raw`{'\''}`, "'"],
  ];

  for (const [template, expected] of cases) {
    assert.equal(renderJsonPathTemplate(template, {}), expected);
  }

  for (const template of [
    String.raw`{"\/"}`,
    String.raw`{"\400"}`,
    String.raw`{"\uD800"}`,
    String.raw`{"\U00110000"}`,
    String.raw`{"\x"}`,
  ]) {
    assert.throws(() => renderJsonPathTemplate(template, {}));
  }

  assert.deepEqual(renderJsonPathTemplateBytes(String.raw`{"\xE9"}`, {}), Buffer.from([0xe9]));
  assert.deepEqual(renderJsonPathTemplateBytes(String.raw`{"\xC3\xA9"}`, {}), Buffer.from("é", "utf8"));
  assert.equal(renderJsonPathTemplate(String.raw`{"\xE9"}`, {}), "�");
});

test("compares JSONPath string literals by their Go-compatible UTF-8 bytes", () => {
  const values = { items: [{ value: "é" }] };

  assert.equal(renderJsonPathTemplate(String.raw`{.items[?(@.value=="\xE9")].value}`, values), "");
  assert.equal(renderJsonPathTemplate(String.raw`{.items[?(@.value=="\xC3\xA9")].value}`, values), "é");
});

test("sorts JSONPath object keys by Go-compatible UTF-8 byte order", () => {
  const bmpKey = "\uE000";
  const supplementaryKey = "\u{10000}";
  const value = {
    outer: {
      [supplementaryKey]: { [supplementaryKey]: "supplementary", [bmpKey]: "bmp" },
      [bmpKey]: { [supplementaryKey]: "supplementary", [bmpKey]: "bmp" },
    },
  };

  assert.equal(
    renderJsonPathTemplate("{.outer}", value),
    `{"${bmpKey}":{"${bmpKey}":"bmp","${supplementaryKey}":"supplementary"},"${supplementaryKey}":{"${bmpKey}":"bmp","${supplementaryKey}":"supplementary"}}`,
  );
});

test("resolves bracketed JSONPath fields as nested paths with escaped dots", () => {
  const values = {
    items: [
      { metadata: { name: "one" }, status: { capacity: { cpu: "4" } } },
      { metadata: { name: "two" }, status: { capacity: { cpu: "8" } } },
    ],
    dict: {
      "literal.dot": "escaped",
      literal: { dot: "nested" },
    },
  };

  assert.equal(
    renderJsonPathTemplate("{.items[*]['metadata.name', 'status.capacity']}", values),
    'one two {"cpu":"4"} {"cpu":"8"}',
  );
  assert.equal(renderJsonPathTemplate(String.raw`{.dict['literal\.dot']}`, values), "escaped");
  assert.equal(renderJsonPathTemplate("{.dict['literal.dot']}", values), "nested");
  assert.throws(() => renderJsonPathTemplate('{.dict["literal.dot"]}', values));
});

test("show values accepts JSONPath before and after the chart path", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-jsonpath-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    const bmpKey = "\uE000";
    const supplementaryKey = "\u{10000}";
    await writeFile(path.join(directory, "values.yaml"), `nestedKey:\n  simpleKey: simpleValue\nitems:\n  - name: one\n  - name: two\nunicodeMap:\n  "${supplementaryKey}": supplementary\n  "${bmpKey}": bmp\n`);

    const afterPath = spawnSync(process.execPath, [cliPath, "show", "values", directory, "--jsonpath={.items[*].name}"], { encoding: "utf8" });
    assert.equal(afterPath.status, 0);
    assert.equal(afterPath.stdout, "one two");
    assert.equal(afterPath.stderr, "");

    const beforePath = spawnSync(process.execPath, [cliPath, "show", "values", "--jsonpath", "{$.nestedKey.simpleKey}", directory], { encoding: "utf8" });
    assert.equal(beforePath.status, 0);
    assert.equal(beforePath.stdout, "simpleValue");
    assert.equal(beforePath.stderr, "");

    const unicodeMap = spawnSync(process.execPath, [cliPath, "show", "values", directory, "--jsonpath={.unicodeMap}"], { encoding: "utf8" });
    assert.equal(unicodeMap.status, 0);
    assert.equal(unicodeMap.stdout, `{"${bmpKey}":"bmp","${supplementaryKey}":"supplementary"}`);
    assert.equal(unicodeMap.stderr, "");

    const invalidUtf8 = spawnSync(
      process.execPath,
      [cliPath, "show", "values", directory, `--jsonpath=${String.raw`{"\xE9"}`}`],
      { encoding: null },
    );
    assert.equal(invalidUtf8.status, 0);
    assert.deepEqual(invalidUtf8.stdout, Buffer.from([0xe9]));

    const missing = spawnSync(process.execPath, [cliPath, "show", "values", directory, "--jsonpath={.missing}"], { encoding: "utf8" });
    assert.equal(missing.status, 0);
    assert.equal(missing.stdout, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("show values skips JSONPath parsing when values.yaml is absent", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-jsonpath-empty-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    const result = spawnSync(process.execPath, [cliPath, "show", "values", directory, "--jsonpath={"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("show values reports JSONPath parse errors and restricts the flag to values", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-jsonpath-invalid-"));
  try {
    await writeFile(path.join(directory, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(directory, "values.yaml"), "key: value\n");

    const invalid = spawnSync(process.execPath, [cliPath, "show", "values", directory, "--jsonpath={"], { encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /^Error: error parsing jsonpath /u);

    const repeatedRecursive = spawnSync(
      process.execPath,
      [cliPath, "show", "values", directory, "--jsonpath={....key}"],
      { encoding: "utf8" },
    );
    assert.equal(repeatedRecursive.status, 1);
    assert.equal(repeatedRecursive.stdout, "");
    assert.equal(repeatedRecursive.stderr, "Error: error parsing jsonpath {....key}: invalid multiple recursive descent\n");

    const wrongCommand = spawnSync(process.execPath, [cliPath, "show", "chart", directory, "--jsonpath={.key}"], { encoding: "utf8" });
    assert.equal(wrongCommand.status, 1);
    assert.match(wrongCommand.stderr, /^Error: unknown flag: --jsonpath\n/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
