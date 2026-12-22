import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { extractChartArchive, readChartArchive } from "../src/archive.js";
import { loadChart } from "../src/chart.js";

function tarGzip(files: ReadonlyArray<{ name: string; contents: string | Buffer; modTime?: Date; paxMtime?: string }>): Buffer {
  const entries = files.flatMap(({ name, contents, modTime, paxMtime }) => {
    const data = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
    const entries: Buffer[] = [];
    if (paxMtime !== undefined) entries.push(tarEntry(`PaxHeaders/${name}`, Buffer.from(paxRecord("mtime", paxMtime)), "x"));
    entries.push(tarEntry(name, data, "0", modTime));
    return entries;
  });
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

function tarEntry(name: string, data: Buffer, type: string, modTime?: Date): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, data.length);
  writeOctal(header, 136, 12, Math.floor((modTime?.getTime() ?? 0) / 1000));
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeOctal(header, 148, 8, checksum);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

function paxRecord(key: string, value: string): string {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (true) {
    const record = `${length} ${body}`;
    const nextLength = Buffer.byteLength(record);
    if (nextLength === length) return record;
    length = nextLength;
  }
}

test("retains archive file modification times", async () => {
  const archive = tarGzip([
    { name: "sample/Chart.yaml", contents: "apiVersion: v2\nname: sample\nversion: 1.2.3\n", modTime: new Date("2021-01-01T00:00:00Z") },
    { name: "sample/values.yaml", contents: "replicas: 2\n", modTime: new Date("2022-02-03T04:05:06Z") },
    { name: "sample/templates/configmap.yaml", contents: "kind: ConfigMap\n", paxMtime: "1700000000.123456789" },
  ]);
  const modTimes = new Map<string, Date>();
  const modTimesNanoseconds = new Map<string, bigint>();
  await readChartArchive(archive, { maxBytes: 300 * 1024 * 1024, maxEntries: 50_000, modTimes, modTimesNanoseconds });
  assert.equal(modTimes.get("Chart.yaml")?.toISOString(), "2021-01-01T00:00:00.000Z");
  assert.equal(modTimes.get("values.yaml")?.toISOString(), "2022-02-03T04:05:06.000Z");
  assert.equal(modTimesNanoseconds.get("templates/configmap.yaml"), 1_700_000_000_123_456_789n);
});

test("extracts archive payloads to disk with the shared safety checks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-stream-archive-"));
  try {
    const destination = path.join(directory, "chart");
    const script = Buffer.from("#!/bin/sh\necho ready\n");
    await extractChartArchive(tarGzip([
      { name: "sample/Chart.yaml", contents: "apiVersion: v2\nname: sample\nversion: 1.0.0\n" },
      { name: "sample/templates/run.sh", contents: script },
    ]), destination, { maxBytes: 1024, maxEntries: 10 }, (fileName) => fileName.endsWith(".sh") ? 0o755 : 0o644);
    assert.deepEqual(await readFile(path.join(destination, "Chart.yaml")), Buffer.from("apiVersion: v2\nname: sample\nversion: 1.0.0\n"));
    assert.deepEqual(await readFile(path.join(destination, "templates", "run.sh")), script);
    assert.notEqual((await stat(path.join(destination, "templates", "run.sh"))).mode & 0o111, 0);

    await assert.rejects(
      extractChartArchive(tarGzip([{ name: "sample/../escape", contents: "bad" }]), path.join(directory, "unsafe"), { maxBytes: 1024, maxEntries: 10 }),
      /parent directory/u,
    );
    await assert.rejects(
      extractChartArchive(tarGzip([{ name: "sample/large.bin", contents: Buffer.alloc(2) }]), path.join(directory, "oversized"), { maxBytes: 1, maxEntries: 10 }),
      /1-byte size limit/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("extracts safe archive paths when the destination is the filesystem root", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-root-extract-"));
  const root = path.parse(directory).root;
  const archivePath = `sample/${path.relative(root, directory).split(path.sep).join("/")}/Chart.yaml`;
  try {
    await extractChartArchive(
      tarGzip([{ name: archivePath, contents: "apiVersion: v2\nname: sample\nversion: 1.0.0\n" }]),
      root,
      { maxBytes: 1024, maxEntries: 10 },
    );
    assert.equal(await readFile(path.join(directory, "Chart.yaml"), "utf8"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
}

test("loads Helm chart archives and leaves archive .helmignore rules unapplied", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-archive-"));
  try {
    const archivePath = path.join(directory, "sample-1.2.3.tgz");
    await writeFile(archivePath, tarGzip([
      { name: "sample/Chart.yaml", contents: "apiVersion: v2\nname: sample\nversion: 1.2.3\n" },
      { name: "sample/values.yaml", contents: "replicas: 2\n" },
      { name: "sample/templates/deployment.yaml", contents: "kind: Deployment\n" },
      { name: "sample/.helmignore", contents: "templates/deployment.yaml\n" },
    ]));

    const chart = await loadChart(archivePath);
    assert.equal(chart.metadata.name, "sample");
    assert.deepEqual(chart.values, { replicas: 2 });
    assert.deepEqual(chart.templates.map((file) => file.name), ["templates/deployment.yaml"]);
    assert.equal(chart.raw.has(".helmignore"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("loads subcharts bundled as nested chart archives", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-nested-archive-"));
  try {
    const archivePath = path.join(directory, "parent.tgz");
    const childArchive = tarGzip([
      { name: "child/Chart.yaml", contents: "apiVersion: v2\nname: child\nversion: 1.0.0\n" },
      { name: "child/templates/child.yaml", contents: "kind: ConfigMap\n" },
    ]);
    await writeFile(archivePath, tarGzip([
      { name: "parent/Chart.yaml", contents: "apiVersion: v2\nname: parent\nversion: 1.0.0\n" },
      { name: "parent/charts/child-1.0.0.tgz", contents: childArchive },
    ]));

    const chart = await loadChart(archivePath);
    assert.equal(chart.dependencies.length, 1);
    assert.equal(chart.dependencies[0]?.metadata.name, "child");
    assert.deepEqual(chart.dependencies[0]?.templates.map((file) => file.name), ["templates/child.yaml"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects unsafe and incomplete archives", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-archive-"));
  try {
    const archivePath = path.join(directory, "unsafe.tgz");
    await writeFile(archivePath, tarGzip([{ name: "sample/../Chart.yaml", contents: "invalid" }]));
    await assert.rejects(loadChart(archivePath), /parent directory/);
    await writeFile(archivePath, tarGzip([{ name: "Chart.yaml", contents: "invalid" }]));
    await assert.rejects(loadChart(archivePath), /not in base directory/);
    await writeFile(archivePath, Buffer.from("not gzip"));
    await assert.rejects(loadChart(archivePath));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("enforces archive decompressed size and entry limits", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-archive-"));
  try {
    const archivePath = path.join(directory, "sample.tgz");
    await writeFile(archivePath, tarGzip([
      { name: "sample/Chart.yaml", contents: "apiVersion: v2\nname: sample\nversion: 1.2.3\n" },
      { name: "sample/README.md", contents: "Sample chart\n" },
    ]));
    await assert.rejects(loadChart(archivePath, { maxBytes: 1 }), /size limit/);
    await assert.rejects(loadChart(archivePath, { maxFiles: 1 }), /archive entries/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
