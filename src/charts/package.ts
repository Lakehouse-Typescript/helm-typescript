import { writeSync } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { checkChartApiVersion, checkDependencies, loadChart, validateChartMetadata, type ChartMetadata, type HelmChart } from "./chart.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { parseVersion } from "../compat/go-semver.js";
import { createHelmGzipWriter, gzipWithHelmHeader, type HelmGzipWriter } from "../helm-gzip.js";
import { goChartDependency, goChartMetadata } from "./chart-metadata.js";
import { parseGoDecimalInteger } from "../compat/go-parse.js";
import { formatGoTime, formatGoUtcTime } from "../compat/time/go-timestamp.js";
import { stringifyYaml } from "../yaml.js";

const MAX_HELM_GZIP_INPUT_CHUNK_BYTES = 1024 * 1024;
let helmGzipWriterQueue: Promise<void> = Promise.resolve();

export interface PackageChartOptions {
  readonly destination?: string;
  readonly version?: string;
  readonly appVersion?: string;
  readonly sourceDateEpoch?: Date;
}

export async function packageChart(chartDirectory: string, options: PackageChartOptions = {}): Promise<string> {
  const sourceDateEpoch = resolveSourceDateEpoch(options.sourceDateEpoch);
  const chartPath = path.resolve(chartDirectory);
  const chartStats = await stat(chartPath);
  if (!chartStats.isDirectory()) {
    const metadataPath = path.join(chartPath, "Chart.yaml");
    throw new Error(`unable to detect chart at ${metadataPath}: open ${metadataPath}: not a directory`);
  }

  const chart = await loadChart(chartPath);
  checkChartApiVersion(chart);
  const metadata: ChartMetadata = { ...chart.metadata };
  if (options.version) metadata.version = options.version;
  // The loader also accepts the loose versions that Helm warns about, so check it here as well.
  parseVersion(metadata.version);
  if (options.appVersion) metadata.appVersion = options.appVersion;
  checkDependencies(chart);
  return withErrorPrefix("failed to save", () => saveChart(chart, metadata, options.destination || ".", sourceDateEpoch));
}

async function saveChart(chart: HelmChart, metadata: ChartMetadata, destinationOption: string, sourceDateEpoch: Date | undefined): Promise<string> {
  await withErrorPrefix("chart validation: validation", () => validateChartMetadata(metadata));
  const destination = destinationOption === "." ? process.cwd() : path.normalize(destinationOption);
  try {
    await mkdir(destination, { recursive: true, mode: 0o755 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new Error(`is not a directory: ${destination}`, { cause: error });
    throw error;
  }
  const archiveFiles: HelmTarFile[] = [];
  appendChartFiles(chart, metadata, "", sourceDateEpoch, archiveFiles);

  const archivePath = path.join(destination, getChartArchiveName({ metadata }));
  await writeHelmTarball(archiveFiles, archivePath);
  return archivePath;
}

export interface HelmTarFile {
  /** The path in the archive. A directory ends with a slash. */
  readonly name: string;
  readonly data: Buffer;
  readonly modTime: Date;
  readonly mode?: number;
}

function appendChartFiles(
  chart: HelmChart,
  metadata: ChartMetadata,
  prefix: string,
  sourceDateEpoch: Date | undefined,
  output: HelmTarFile[],
): void {
  const base = prefix === "" ? metadata.name : `${prefix}/${metadata.name}`;
  const { dependencies, ...otherMetadata } = goChartMetadata(metadata);
  output.push({
    name: `${base}/Chart.yaml`,
    // Dependencies of a v1 chart are in requirements.yaml, which is packaged as an ordinary file.
    data: Buffer.from(stringifyYaml(metadata.apiVersion === "v1" ? otherMetadata : { ...otherMetadata, dependencies })),
    modTime: chartFileTime(chart, "Chart.yaml", sourceDateEpoch),
  });

  if (metadata.apiVersion !== "v1" && chart.lock) {
    const generated = sourceDateEpoch === undefined ? formatGoTime(chart.lock.generated) : formatGoUtcTime(sourceDateEpoch);
    output.push({
      name: `${base}/Chart.lock`,
      data: Buffer.from(stringifyYaml({
        dependencies: chart.lock.dependencies.map((dependency) => dependency && goChartDependency(dependency)),
        digest: chart.lock.digest,
        generated,
      })),
      modTime: sourceDateEpoch ?? new Date(generated),
    });
  }

  const values = chart.raw.get("values.yaml");
  if (values) output.push({ name: `${base}/values.yaml`, data: values, modTime: chartFileTime(chart, "values.yaml", sourceDateEpoch) });

  const schema = chart.raw.get("values.schema.json");
  if (schema) {
    try {
      JSON.parse(schema.toString("utf8"));
    } catch {
      throw new Error("invalid JSON in values.schema.json");
    }
    output.push({ name: `${base}/values.schema.json`, data: schema, modTime: chartFileTime(chart, "values.schema.json", sourceDateEpoch) });
  }

  for (const file of chart.templates) {
    output.push({ name: `${base}/${file.name}`, data: file.data, modTime: sourceDateEpoch ?? file.modTime ?? new Date() });
  }
  for (const file of chart.files) {
    if (file.name === "Chart.lock") continue;
    output.push({ name: `${base}/${file.name}`, data: file.data, modTime: sourceDateEpoch ?? file.modTime ?? new Date() });
  }

  for (const dependency of chart.dependencies) {
    appendChartFiles(dependency, dependency.metadata, `${base}/charts`, sourceDateEpoch, output);
  }
}

function chartFileTime(chart: HelmChart, name: string, sourceDateEpoch: Date | undefined): Date {
  return sourceDateEpoch ?? chart.rawModTimes?.get(name) ?? new Date();
}

/** The time that all files in new archives get: an option, or else SOURCE_DATE_EPOCH. */
export function resolveSourceDateEpoch(option?: Date): Date | undefined {
  return normalizeSourceDateEpoch(option ?? readSourceDateEpoch());
}

function readSourceDateEpoch(): Date | undefined {
  const value = process.env.SOURCE_DATE_EPOCH;
  if (value === undefined || value === "") return undefined;
  let epoch: bigint;
  try {
    epoch = parseGoDecimalInteger(value, "ParseInt");
  } catch (error) {
    throw new Error(`invalid SOURCE_DATE_EPOCH: ${errorMessage(error)}`, { cause: error });
  }
  if (epoch < 0n) throw new Error("invalid SOURCE_DATE_EPOCH: must not be negative");
  const timestamp = Number(epoch) * 1000;
  const date = new Date(timestamp);
  if (!Number.isSafeInteger(Number(epoch)) || Number.isNaN(date.getTime())) {
    throw new Error("invalid SOURCE_DATE_EPOCH: timestamp is outside the supported range");
  }
  return date;
}

function normalizeSourceDateEpoch(value: Date | undefined): Date | undefined {
  if (value === undefined) return undefined;
  if (Number.isNaN(value.getTime()) || value.getTime() < 0) {
    throw new Error("sourceDateEpoch must be a valid non-negative date");
  }
  return new Date(Math.floor(value.getTime() / 1000) * 1000);
}

export function createHelmTarball(files: readonly HelmTarFile[]): Buffer {
  return gzipWithHelmHeader(writeTar(files));
}

export function createChartArchive(chart: HelmChart, sourceDateEpoch?: Date): Buffer {
  const metadata = { ...chart.metadata };
  try {
    validateChartMetadata(metadata);
  } catch (error) {
    throw new Error(`chart validation: validation: ${errorMessage(error)}`, { cause: error });
  }
  const archiveFiles: HelmTarFile[] = [];
  appendChartFiles(chart, metadata, "", sourceDateEpoch, archiveFiles);
  return createHelmTarball(archiveFiles);
}

export function getChartArchiveName({ metadata }: Pick<HelmChart, "metadata">): string {
  return `${metadata.name}-${metadata.version}.tgz`;
}

function writeTar(files: readonly HelmTarFile[]): Buffer {
  const chunks: Buffer[] = [];
  for (const chunk of writeTarChunks(files)) chunks.push(chunk);
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function* writeTarChunks(files: readonly HelmTarFile[]): Generator<Buffer> {
  for (const file of files) {
    const split = splitUstarPath(file.name);
    const type = file.name.endsWith("/") ? "5" : "0";
    const modificationTime = roundUnixSeconds(file.modTime);
    const paxRecords: Array<readonly [string, string]> = [];
    if (!split || !isAsciiPath(file.name)) paxRecords.push(["path", file.name]);
    if (modificationTime < 0 || modificationTime >= 2 ** 33) paxRecords.push(["mtime", String(modificationTime)]);

    if (paxRecords.length > 0) {
      const paxBody = Buffer.concat(paxRecords
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, value]) => paxRecord(key, value)));
      const separator = file.name.lastIndexOf("/");
      const directory = separator < 0 ? "" : `${file.name.slice(0, separator)}/`;
      const baseName = separator < 0 ? file.name : file.name.slice(separator + 1);
      const paxHeaderName = toTarAscii(`${directory}PaxHeaders.0/${baseName}`);
      yield* tarEntryChunks(createPaxTarHeader(paxHeaderName, paxBody.length), paxBody);
      const headerTime = modificationTime < 0 || modificationTime >= 2 ** 33 ? new Date(0) : new Date(modificationTime * 1000);
      yield* tarEntryChunks(createTarHeader(toTarAscii(file.name), "", file.data.length, headerTime, type, file.mode ?? 0o644), file.data);
      continue;
    }

    if (split) {
      yield* tarEntryChunks(createTarHeader(split.name, split.prefix, file.data.length, file.modTime, type, file.mode ?? 0o644), file.data);
      continue;
    }
  }
}

async function writeHelmTarball(files: readonly HelmTarFile[], archivePath: string): Promise<void> {
  const previousWriter = helmGzipWriterQueue;
  let releaseWriter: () => void = () => {};
  helmGzipWriterQueue = new Promise<void>((resolve) => {
    releaseWriter = resolve;
  });
  await previousWriter;

  let output: Awaited<ReturnType<typeof open>> | undefined;
  let gzipWriter: HelmGzipWriter | undefined;
  try {
    gzipWriter = createHelmGzipWriter((chunk) => {
      if (output === undefined) throw new Error("chart archive output is not open");
      writeFileDescriptor(output.fd, chunk);
    });
    output = await open(archivePath, "w", 0o666);
    for (const chunk of writeTarChunks(files)) {
      for (let offset = 0; offset < chunk.length; offset += MAX_HELM_GZIP_INPUT_CHUNK_BYTES) {
        gzipWriter.write(chunk.subarray(offset, offset + MAX_HELM_GZIP_INPUT_CHUNK_BYTES));
      }
    }
    gzipWriter.write(Buffer.alloc(1024));
    gzipWriter.close();
  } catch (error) {
    try {
      gzipWriter?.abort();
    } catch {
      // Preserve the archive write error when aborting the compressor fails.
    }
    if (output !== undefined) {
      const failedOutput = output;
      output = undefined;
      try {
        await failedOutput.close();
      } catch {
        // Preserve the archive write error when closing the output fails.
      }
      try {
        await rm(archivePath, { force: true });
      } catch {
        // Preserve the archive write error when removing partial output fails.
      }
    }
    throw error;
  } finally {
    try {
      if (output !== undefined) await output.close();
    } finally {
      releaseWriter();
    }
  }
}

function writeFileDescriptor(fileDescriptor: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const bytesWritten = writeSync(fileDescriptor, data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) throw new Error("unable to write chart archive");
    offset += bytesWritten;
  }
}

function* tarEntryChunks(header: Buffer, data: Buffer): Generator<Buffer> {
  yield header;
  yield data;
  const padding = (512 - (data.length % 512)) % 512;
  if (padding > 0) yield Buffer.alloc(padding);
}

function isAsciiPath(filePath: string): boolean {
  for (const character of filePath) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint >= 0x80 || codePoint === 0) return false;
  }
  return true;
}

function toTarAscii(value: string): string {
  return Array.from(value).filter((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint > 0 && codePoint < 0x80;
  }).join("");
}

function splitUstarPath(filePath: string): { readonly name: string; readonly prefix: string } | undefined {
  if (Buffer.byteLength(filePath, "utf8") <= 100) return { name: filePath, prefix: "" };
  const separators: number[] = [];
  for (let index = 0; index < filePath.length; index += 1) if (filePath[index] === "/") separators.push(index);
  for (let index = separators.length - 1; index >= 0; index -= 1) {
    const separator = separators[index] ?? -1;
    const prefix = filePath.slice(0, separator);
    const name = filePath.slice(separator + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) return { name, prefix };
  }
  return undefined;
}

function createTarHeader(name: string, prefix: string, size: number, modTime: Date, type: string, mode: number): Buffer {
  const header = Buffer.alloc(512);
  writeTarString(header, 0, 100, name);
  writeTarOctal(header, 100, 8, mode & 0o777);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, size);
  writeTarOctal(header, 136, 12, Math.max(0, roundUnixSeconds(modTime)));
  writeTarString(header, 156, 1, type);
  writeTarString(header, 257, 6, "ustar\0");
  writeTarString(header, 263, 2, "00");
  writeTarString(header, 265, 32, "");
  writeTarString(header, 297, 32, "");
  writeTarOctal(header, 329, 8, 0);
  writeTarOctal(header, 337, 8, 0);
  writeTarString(header, 345, 155, prefix);
  return writeTarChecksum(header);
}

function createPaxTarHeader(name: string, size: number): Buffer {
  const header = createTarHeader(name, "", size, new Date(0), "x", 0);
  header.fill(0, 329, 345);
  return writeTarChecksum(header);
}

function writeTarChecksum(header: Buffer): Buffer {
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumText = checksum.toString(8).padStart(6, "0");
  header.write(checksumText, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function roundUnixSeconds(value: Date): number {
  const seconds = value.getTime() / 1000;
  return Math.sign(seconds) * Math.floor(Math.abs(seconds) + 0.5);
}

function writeTarString(target: Buffer, offset: number, length: number, value: string): void {
  Buffer.from(value, "utf8").copy(target, offset, 0, length);
}

function writeTarOctal(target: Buffer, offset: number, length: number, value: number): void {
  const formatted = Math.floor(value).toString(8).padStart(length - 1, "0");
  if (formatted.length >= length) throw new Error("chart archive contains a value too large for a tar header");
  target.write(formatted, offset, length - 1, "ascii");
  target[offset + length - 1] = 0;
}

function paxRecord(key: string, value: string): Buffer {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body, "utf8") + 2;
  while (true) {
    const record = `${length} ${body}`;
    const actualLength = Buffer.byteLength(record, "utf8");
    if (actualLength === length) return Buffer.from(record, "utf8");
    length = actualLength;
  }
}
