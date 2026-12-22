import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createHelmGzipWriter, gzipWithHelmHeader } from "../src/helm-gzip.js";

test("streaming Helm gzip writes match the single-shot archive bytes", () => {
  const input = randomBytes(3 * 1024 * 1024);
  const expected = gzipWithHelmHeader(input);
  const output: Buffer[] = [];
  const writer = createHelmGzipWriter((chunk) => output.push(Buffer.from(chunk)));
  for (let offset = 0; offset < input.length; offset += 1024 * 1024) {
    writer.write(input.subarray(offset, offset + 1024 * 1024));
  }
  writer.close();
  assert.deepEqual(Buffer.concat(output), expected);
});

test("aborts a failed Helm gzip stream and allows another stream", () => {
  const failure = new Error("output write failed");
  const input = randomBytes(1024 * 1024);
  const failedWriter = createHelmGzipWriter(() => {
    throw failure;
  });
  assert.throws(() => failedWriter.write(input), (error) => error === failure);
  failedWriter.abort();

  const output: Buffer[] = [];
  const writer = createHelmGzipWriter((chunk) => output.push(Buffer.from(chunk)));
  writer.write(input);
  writer.close();
  assert.deepEqual(Buffer.concat(output), gzipWithHelmHeader(input));
});
