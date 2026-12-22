import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readBoundedResponseBody } from "../src/response-body.js";

const temporaryDirectoryPrefix = "helm-response-body-test-";

async function temporaryDirectories(): Promise<string[]> {
  return (await readdir(os.tmpdir())).filter((entry) => entry.startsWith(temporaryDirectoryPrefix)).sort();
}

test("spills Node readable response bodies and removes temporary storage", async () => {
  const before = await temporaryDirectories();
  const body = Readable.from([Buffer.from("ab"), Buffer.from("cd")]);
  const downloaded = await readBoundedResponseBody(body, {
    maxBytes: 4,
    memoryThresholdBytes: 2,
    temporaryDirectoryPrefix,
    createLimitError: () => new Error("response body exceeded its size limit"),
  });
  assert.deepEqual(downloaded, Buffer.from("abcd"));
  assert.deepEqual(await temporaryDirectories(), before);
});

test("cancels oversized Node readable responses and removes spill files", async () => {
  const before = await temporaryDirectories();
  const body = Readable.from([Buffer.from("ab"), Buffer.from("cd")]);
  let limitExceeded = false;
  await assert.rejects(
    readBoundedResponseBody(body, {
      maxBytes: 3,
      memoryThresholdBytes: 1,
      temporaryDirectoryPrefix,
      createLimitError: () => new Error("response body exceeded its size limit"),
      onLimitExceeded: () => {
        limitExceeded = true;
        body.destroy();
      },
    }),
    /response body exceeded its size limit/u,
  );
  assert.equal(limitExceeded, true);
  assert.equal(body.destroyed, true);
  assert.deepEqual(await temporaryDirectories(), before);
});

test("preserves the size-limit error when response cancellation fails", async () => {
  const limitError = new Error("response body exceeded its size limit");
  let iteratorReturnCalled = false;
  const body: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next: async () => ({ done: false as const, value: Buffer.from("oversized") }),
        return: async (): Promise<IteratorResult<Uint8Array>> => {
          iteratorReturnCalled = true;
          throw new Error("stream cancellation failed");
        },
      };
    },
  };

  await assert.rejects(
    readBoundedResponseBody(body, {
      maxBytes: 4,
      memoryThresholdBytes: 1,
      temporaryDirectoryPrefix,
      createLimitError: () => limitError,
      onLimitExceeded: () => {
        throw new Error("request cancellation failed");
      },
    }),
    (error) => error === limitError,
  );
  assert.equal(iteratorReturnCalled, true);
});
