import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import "./isolated-home.js";
import { encodeGoJson } from "../src/compat/encoding/go-json.js";
import { goAreas } from "./go-cases.js";

/* Compares helm-typescript with what Helm's own code answered. The cases are few, but reach almost all of the ported code. */

interface GoRecording {
  /** Fields that inputs have in common. */
  readonly shared?: Readonly<Record<string, unknown>>;
  readonly cases: readonly { readonly name?: string; readonly input: Readonly<Record<string, unknown>>; readonly output?: unknown; readonly error?: string }[];
}

// Go's answers don't depend on the time zone, but some of them show it.
process.env.TZ = "UTC";
const directory = new URL("../../test/fixtures/helm-v4.3.3/go/", import.meta.url);
const files = (await readdir(directory)).sort();

test("has a recording for each area", () => {
  assert.deepEqual(files, Object.keys(goAreas).map((area) => `${area}.json`).sort());
});

for (const file of files) {
  const area = file.replace(/\.json$/u, "");
  test(`answers like Helm: ${area}`, async (t) => {
    // htmlDate and htmlDateInZone use the current date for non-time arguments.
    if (area === "template-functions") t.mock.method(Date, "now", () => Date.UTC(2026, 11, 23, 12));
    const { shared, cases } = JSON.parse(await readFile(new URL(file, directory), "utf8")) as GoRecording;
    const problems: string[] = [];
    for (const { name, input, ...expected } of cases) {
      const fullInput = structuredClone({ ...shared, ...input });
      let actual: object;
      try {
        actual = { output: JSON.parse(encodeGoJson(await goAreas[area]?.(fullInput))) as unknown };
      } catch (error) {
        actual = { error: (error as Error).message };
      }
      try {
        assert.deepEqual(actual, expected);
        assert.deepEqual(fullInput, { ...shared, ...input }, "changed its input");
      } catch (error) {
        problems.push(`${name ?? JSON.stringify(input)}\n${(error as Error).message}`);
      }
    }
    assert.ok(problems.length === 0, `${problems.length} of ${cases.length} cases differ. The first ones:\n\n${problems.slice(0, 5).join("\n\n")}`);
  });
}
