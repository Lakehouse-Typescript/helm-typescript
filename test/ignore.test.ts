import assert from "node:assert/strict";
import test from "node:test";
import { isIgnored, parseIgnoreRules } from "../src/charts/ignore.js";

test("matches .helmignore patterns with Go filepath.Match semantics", () => {
  const cases: readonly { readonly pattern: string; readonly name: string; readonly ignored: boolean }[] = [
    { pattern: "[!a]", name: "!", ignored: true },
    { pattern: "[!a]", name: "a", ignored: true },
    { pattern: "[!a]", name: "b", ignored: false },
    { pattern: "[^a]", name: "b", ignored: true },
    { pattern: "[^a]", name: "a", ignored: false },
    { pattern: "[a-c].txt", name: "b.txt", ignored: true },
    { pattern: "[a-c].txt", name: "d.txt", ignored: false },
    { pattern: String.raw`\*.txt`, name: "*.txt", ignored: true },
    { pattern: String.raw`\*.txt`, name: "value.txt", ignored: false },
    { pattern: String.raw`literal\?.txt`, name: "literal?.txt", ignored: true },
    { pattern: String.raw`literal\?.txt`, name: "literalx.txt", ignored: false },
    { pattern: String.raw`literal\\file.txt`, name: String.raw`literal\file.txt`, ignored: true },
    { pattern: String.raw`\!important`, name: "!important", ignored: true },
    { pattern: String.raw`[\]]`, name: "]", ignored: true },
    { pattern: "[a/]", name: "/", ignored: true },
    { pattern: "?", name: "😀", ignored: true },
    { pattern: "name", name: "name\n", ignored: false },
  ];

  for (const { pattern, name, ignored } of cases) {
    assert.equal(isIgnored(name, false, parseIgnoreRules(pattern)), ignored, `${pattern} against ${JSON.stringify(name)}`);
  }
});

test("rejects malformed Go glob patterns", () => {
  for (const pattern of ["trailing\\", "[z-", "[]]"]) {
    assert.throws(() => parseIgnoreRules(pattern), /syntax error in pattern/);
  }
});

test("preserves Go filepath.Match chunk evaluation", () => {
  const cases: readonly { readonly pattern: string; readonly name: string; readonly ignored: boolean }[] = [
    { pattern: "root/*[^a]*", name: "root/root/a", ignored: false },
    { pattern: "root/*[a/]*", name: "root/a/b", ignored: false },
    { pattern: "root/*??", name: "root/😀", ignored: true },
  ];

  for (const { pattern, name, ignored } of cases) {
    assert.equal(isIgnored(name, true, parseIgnoreRules(pattern)), ignored, `${pattern} against ${name}`);
  }

  const partiallyValidatedPattern = parseIgnoreRules("root/*[a-]b");
  assert.equal(isIgnored("root/value", true, partiallyValidatedPattern), false);
});
