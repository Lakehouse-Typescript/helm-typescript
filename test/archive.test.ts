import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import "./isolated-home.js";
import { readChartArchive } from "../src/charts/archive.js";
import { expandChartArchive } from "../src/charts/chart-expand.js";
import { loadChart } from "../src/charts/chart.js";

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

test("unpacks a chart archive into a directory named after the chart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-expand-"));
  const limits = { maxBytes: 1024, maxEntries: 10 };
  const chartYaml = (name: string): string => `apiVersion: v2\nname: ${name}\nversion: 1.0.0\n`;
  try {
    const chartPath = await expandChartArchive(tarGzip([
      { name: "anything/Chart.yaml", contents: chartYaml("sample") },
      { name: "anything/templates/run.sh", contents: "echo ready\n" },
    ]), directory, limits);
    assert.equal(chartPath, path.join(directory, "sample"));
    assert.equal(await readFile(path.join(chartPath, "Chart.yaml"), "utf8"), chartYaml("sample"));
    assert.equal(await readFile(path.join(chartPath, "templates", "run.sh"), "utf8"), "echo ready\n");

    const cases: readonly (readonly [files: Parameters<typeof tarGzip>[0], message: string])[] = [
      [[{ name: "sample/../escape", contents: "bad" }], "chart illegally references parent directory"],
      [[{ name: "sample//etc/passwd", contents: "bad" }], "chart illegally contains absolute paths"],
      [[{ name: "sample", contents: "bad" }], 'chart illegally contains content outside the base directory: "sample"'],
      [[{ name: "sample/large.bin", contents: Buffer.alloc(1025) }], "chart exceeds maximum decompressed size of 1024 bytes"],
      [[{ name: "sample/values.yaml", contents: "" }], "chart name not specified"],
      [[{ name: "sample/Chart.yaml", contents: chartYaml(".") }], 'chart name "." is not allowed'],
      [[{ name: "sample/Chart.yaml", contents: chartYaml("a/b") }], 'chart name "a/b" must not contain path separators'],
      [[], "no files in chart archive"],
    ];
    for (const [files, message] of cases) await assert.rejects(expandChartArchive(tarGzip(files), directory, limits), { message });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reads archives with space-padded numbers, links and backslashes, and refuses damaged ones", async () => {
  const limits = { maxBytes: 4096, maxEntries: 10 };
  const chart = tarEntry("sample/Chart.yaml", Buffer.from("name: sample\n"), "0");
  chart.write("000644 \0", 100, 8, "ascii");
  chart.fill(0x20, 148, 156);
  writeOctal(chart, 148, 8, chart.subarray(0, 512).reduce((sum, byte) => sum + byte, 0));
  const archive = Buffer.concat([
    chart,
    tarEntry("sample/link", Buffer.alloc(0), "2"),
    tarEntry("sample\\templates\\a.yaml", Buffer.from("a: 1\n"), "0"),
    tarEntry("sample/charts/", Buffer.alloc(0), "5"),
  ]);
  const files = await readChartArchive(gzipSync(archive), limits);
  assert.deepEqual([...files].map(([name, data]) => [name, data.toString()]), [
    ["Chart.yaml", "name: sample\n"], ["link", ""], ["templates/a.yaml", "a: 1\n"],
  ]);

  await assert.rejects(readChartArchive(gzipSync(archive.subarray(0, 520)), limits), { message: "unexpected EOF" });
  const wrongChecksum = Buffer.from(archive);
  wrongChecksum[0] = 0x41;
  await assert.rejects(readChartArchive(gzipSync(wrongChecksum), limits), { message: "archive/tar: invalid tar header" });
  await assert.rejects(readChartArchive(gzipSync(archive).subarray(0, 60), limits), { message: "unexpected EOF" });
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
    await assert.rejects(loadChart(archivePath), hasCause("chart illegally references parent directory"));
    await writeFile(archivePath, tarGzip([{ name: "Chart.yaml", contents: "invalid" }]));
    await assert.rejects(loadChart(archivePath), hasCause('chart illegally contains content outside the base directory: "Chart.yaml"'));
    await writeFile(archivePath, Buffer.from("not gzip"));
    await assert.rejects(loadChart(archivePath), { message: `file '${archivePath}' does not appear to be a gzipped archive; got 'application/octet-stream'` });
    const valuesPath = path.join(directory, "values.yaml");
    await writeFile(valuesPath, "a: 1\n");
    await assert.rejects(loadChart(valuesPath), { message: `file '${valuesPath}' seems to be a YAML file, but expected a gzipped archive` });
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
    await assert.rejects(loadChart(archivePath, { maxBytes: 1 }), hasCause("chart exceeds maximum decompressed size of 1 bytes"));
    await assert.rejects(loadChart(archivePath, { maxFiles: 1 }), hasCause("chart contains more than 1 tar entries"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Like Helm, the message says only that the archive is wrong. The cause has the details. */
function hasCause(message: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof Error && error.cause instanceof Error);
    assert.equal(error.message, "unable to load chart archive");
    assert.equal(error.cause.message, message);
    return true;
  };
}
