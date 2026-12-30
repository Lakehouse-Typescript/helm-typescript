import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readCachedContent, sha256ContentDigest, writeCachedContent } from "../src/repositories/content-cache.js";

test("content cache uses Helm's digest layout and stores charts and provenance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-content-cache-"));
  const chart = Buffer.from("chart bytes");
  const provenance = Buffer.from("provenance bytes");
  const digest = createHash("sha256").update(chart).digest("hex");
  try {
    const chartPath = await writeCachedContent(root, `sha256:${digest}`, chart, "chart");
    const provenancePath = await writeCachedContent(root, digest, provenance, "provenance");

    assert.equal(chartPath, path.join(root, digest.slice(0, 2), `${digest}.chart`));
    assert.equal(provenancePath, path.join(root, digest.slice(0, 2), `${digest}.prov`));
    assert.deepEqual(await readCachedContent(root, digest, "chart"), chart);
    assert.deepEqual(await readCachedContent(root, digest, "provenance"), provenance);
    assert.deepEqual(await readFile(chartPath), chart);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("content cache treats missing, empty, and mismatched chart entries as misses", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-content-cache-miss-"));
  const chart = Buffer.from("chart bytes");
  const digest = sha256ContentDigest(chart);
  const cacheDirectory = path.join(root, digest.slice(0, 2));
  const chartPath = path.join(cacheDirectory, `${digest}.chart`);
  try {
    assert.equal(await readCachedContent(root, digest, "chart"), undefined);
    await mkdir(cacheDirectory, { recursive: true });
    await writeFile(chartPath, Buffer.alloc(0));
    assert.equal(await readCachedContent(root, digest, "chart"), undefined);
    await writeFile(chartPath, Buffer.from("corrupt content"));
    assert.equal(await readCachedContent(root, digest, "chart"), undefined);
    assert.equal(await readCachedContent(root, "sha512:invalid", "chart"), undefined);
    await assert.rejects(writeCachedContent(root, digest, Buffer.from("wrong"), "chart"), /does not match cache digest/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
