import { writeSync } from "node:fs";
import { lstat, mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Scalar, stringify as stringifyYaml } from "yaml";
import { loadChart, type ChartMetadata, type HelmChart } from "./chart.js";
import { createHelmGzipWriter, gzipWithHelmHeader, type HelmGzipWriter } from "./helm-gzip.js";
import { parseHelmVersion } from "./helm-version.js";
import { parseYamlDocument, stringifyChartMetadata } from "./yaml.js";

const MAX_HELM_GZIP_INPUT_CHUNK_BYTES = 1024 * 1024;
let helmGzipWriterQueue: Promise<void> = Promise.resolve();

export interface PackageChartOptions {
  readonly destination?: string;
  readonly version?: string;
  readonly appVersion?: string;
  readonly sourceDateEpoch?: Date;
}

export async function packageChart(chartDirectory: string, options: PackageChartOptions = {}): Promise<string> {
  const sourceDateEpoch = normalizeSourceDateEpoch(options.sourceDateEpoch ?? readSourceDateEpoch());
  const chartPath = path.resolve(chartDirectory);
  const chartStats = await lstat(chartPath);
  if (chartStats.isSymbolicLink() || !chartStats.isDirectory()) {
    throw new Error(`chart path ${chartPath} must be a directory`);
  }

  const chart = await loadChart(chartPath);
  const metadata: ChartMetadata = { ...chart.metadata };
  if (options.version) metadata.version = validateVersion(options.version);
  if (options.appVersion) metadata.appVersion = options.appVersion;
  validateChartName(metadata.name);

  const missingDependencies = findMissingDependencies(chart);
  if (missingDependencies.length > 0) {
    throw new Error(`found in Chart.yaml, but missing in charts/ directory: ${missingDependencies.join(", ")}`);
  }

  const archiveFiles: HelmTarFile[] = [];
  appendChartFiles(chart, metadata, "", sourceDateEpoch, archiveFiles);

  const destination = options.destination === undefined || options.destination === "" || options.destination === "."
    ? process.cwd()
    : options.destination;
  try {
    await mkdir(destination, { recursive: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`is not a directory: ${destination}`);
    }
    throw error;
  }
  const destinationStats = await stat(destination);
  if (!destinationStats.isDirectory()) throw new Error(`is not a directory: ${destination}`);

  const archivePath = path.join(destination, `${metadata.name}-${metadata.version}.tgz`);
  await writeHelmTarball(archiveFiles, archivePath);
  return archivePath;
}

export interface HelmTarFile {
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
  const metadataForArchive: Record<string, unknown> = { ...metadata };
  if (metadataForArchive.apiVersion === "v1") delete metadataForArchive.dependencies;
  if (Array.isArray(metadataForArchive.dependencies)) {
    metadataForArchive.dependencies = metadataForArchive.dependencies.map(normalizeDependency);
  }
  output.push({
    name: `${base}/Chart.yaml`,
    data: Buffer.from(stringifyChartMetadata(metadataForDisplay(metadataForArchive)).trimEnd() + "\n"),
    modTime: chartFileTime(chart, "Chart.yaml", sourceDateEpoch),
  });

  const lock = chart.raw.get("Chart.lock");
  if ((metadata.apiVersion === "v2" || metadata.apiVersion === "v3") && lock) {
    const parsedLock = parseYamlDocument(lock.toString("utf8"), "Chart.lock");
    if (!isRecord(parsedLock)) throw new Error("cannot load Chart.lock: expected a mapping");
    const lockDependencies = parsedLock.dependencies;
    if (lockDependencies !== undefined && lockDependencies !== null && !Array.isArray(lockDependencies)) {
      throw new Error("cannot load Chart.lock: dependencies must be a list");
    }
    const digest = parsedLock.digest;
    if (digest !== undefined && digest !== null && typeof digest !== "string") throw new Error("cannot load Chart.lock: digest must be a string");
    const generated = sourceDateEpoch
      ? formatTimestamp(sourceDateEpoch)
      : parsedLock.generated === undefined || parsedLock.generated === null
        ? "0001-01-01T00:00:00Z"
        : normalizeTimestamp(parsedLock.generated);
    const normalizedLock = {
      dependencies: lockDependencies === undefined || lockDependencies === null ? null : lockDependencies.map(normalizeDependency),
      digest: typeof digest === "string" ? digest : "",
      generated: quoteTimestamp(generated),
    };
    const lockGeneratedTime = sourceDateEpoch ?? new Date(generated);
    output.push({
      name: `${base}/Chart.lock`,
      data: Buffer.from(stringifyYaml(normalizedLock, { sortMapEntries: true, indentSeq: false })),
      modTime: lockGeneratedTime,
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
    if (file.name === "Chart.lock" || file.name === "values.schema.json") continue;
    output.push({ name: `${base}/${file.name}`, data: file.data, modTime: sourceDateEpoch ?? file.modTime ?? new Date() });
  }

  for (const dependency of chart.dependencies) {
    appendChartFiles(dependency, dependency.metadata, `${base}/charts`, sourceDateEpoch, output);
  }
}

function chartFileTime(chart: HelmChart, name: string, sourceDateEpoch: Date | undefined): Date {
  return sourceDateEpoch ?? chart.rawModTimes?.get(name) ?? new Date();
}

function metadataForDisplay(metadata: Record<string, unknown>): Record<string, unknown> {
  const fields = [
    "apiVersion", "name", "home", "sources", "version", "description", "keywords", "maintainers", "icon",
    "condition", "tags", "appVersion", "deprecated", "annotations", "kubeVersion", "dependencies", "type",
  ];
  return Object.fromEntries(fields.flatMap((field) => {
    const value = metadata[field];
    return isEmptyMetadataValue(value) ? [] : [[field, value]];
  }));
}

function normalizeDependency(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("chart dependency must be a mapping");
  const normalized: Record<string, unknown> = {
    name: typeof value.name === "string" ? value.name : "",
    repository: typeof value.repository === "string" ? value.repository : "",
  };
  for (const field of ["version", "condition", "tags", "enabled", "import-values", "alias"] as const) {
    const fieldValue = value[field];
    if (isEmptyMetadataValue(fieldValue)) continue;
    normalized[field] = fieldValue;
  }
  return normalized;
}

function isEmptyMetadataValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" || value === false || value === 0 ||
    Array.isArray(value) && value.length === 0 || isRecord(value) && Object.keys(value).length === 0;
}

function findMissingDependencies(chart: HelmChart): string[] {
  const declarations = Array.isArray(chart.metadata.dependencies) ? chart.metadata.dependencies : [];
  return declarations.flatMap((dependency) => {
    if (!isRecord(dependency) || typeof dependency.name !== "string") return [];
    return chart.dependencies.some((child) => child.metadata.name === dependency.name) ? [] : [dependency.name];
  });
}

function validateVersion(version: string): string {
  if (parseHelmVersion(version) === undefined) throw new Error(`Invalid Semantic Version ${JSON.stringify(version)}`);
  return version;
}

function validateChartName(name: string): void {
  if (name === "" || name === "." || name === ".." || path.basename(name) !== name) {
    throw new Error(`chart name ${JSON.stringify(name)} is invalid`);
  }
}

function readSourceDateEpoch(): Date | undefined {
  const value = process.env.SOURCE_DATE_EPOCH;
  if (value === undefined || value === "") return undefined;
  if (!/^[+-]?\d+$/u.test(value)) throw new Error("invalid SOURCE_DATE_EPOCH: not a valid integer");
  const epoch = BigInt(value);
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

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error("cannot load Chart.lock: invalid generated timestamp");
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) throw new Error("cannot load Chart.lock: invalid generated timestamp");
  const timezone = match[3];
  if (!timezone) throw new Error("cannot load Chart.lock: invalid generated timestamp");
  const fractionalSeconds = (match[2] ?? "").slice(0, 9).replace(/0+$/u, "");
  const normalizedTimezone = timezone === "+00:00" || timezone === "-00:00" ? "Z" : timezone;
  return `${match[1]}${fractionalSeconds === "" ? "" : `.${fractionalSeconds}`}${normalizedTimezone}`;
}

function formatTimestamp(value: Date): string {
  return value.toISOString().replace(/\.000Z$/u, "Z");
}

function quoteTimestamp(value: string): Scalar {
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createHelmTarball(files: readonly HelmTarFile[]): Buffer {
  return gzipWithHelmHeader(writeTar(files));
}

export function createChartArchive(chart: HelmChart): Buffer {
  const archiveFiles: HelmTarFile[] = [];
  appendChartFiles(chart, chart.metadata, "", undefined, archiveFiles);
  return createHelmTarball(archiveFiles);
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
      yield* tarEntryChunks(createTarHeader(toTarAscii(file.name), "", file.data.length, headerTime, "0", file.mode ?? 0o644), file.data);
      continue;
    }

    if (split) {
      yield* tarEntryChunks(createTarHeader(split.name, split.prefix, file.data.length, file.modTime, "0", file.mode ?? 0o644), file.data);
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

