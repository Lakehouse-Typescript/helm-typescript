import assert from "node:assert/strict";
import test from "node:test";
import { compareUtf8 } from "../src/string-order.js";

test("string ordering agrees with UTF-8 bytes across prefixes, surrogate pairs and lone surrogates", () => {
  const names = ["", "a", "a\0", "aa", "é", "e\u0301", "中", "\ud7ff", "\ue000", "\ufffd", "\uffff",
    "\u{10000}", "😀", "\u{10ffff}", "\ud800", "\udc80", "\udfff", "\ud800x", "\ufffdx"];
  for (const left of names) {
    for (const right of names) {
      assert.equal(compareUtf8(left, right), Buffer.compare(Buffer.from(left), Buffer.from(right)));
    }
  }
});
