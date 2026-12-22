import { createReadStream } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import path from "node:path";

export interface ArchiveLimits {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly budget?: ArchiveBudget;
  readonly modTimes?: Map<string, Date>;
  readonly modTimesNanoseconds?: Map<string, bigint>;
  readonly preserveBom?: boolean;
}

export interface ArchiveBudget {
  readonly maxBytes: number;
  readonly maxEntries: number;
  bytesRead: number;
  entriesRead: number;
}

export async function readChartArchive(source: string | Buffer, limits: ArchiveLimits): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  await processChartArchive(source, limits, async (fileName, size, modTime, modTimeNanoseconds, reader) => {
    const data = await reader.readExact(size);
    files.set(fileName, !limits.preserveBom && data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? data.subarray(3) : data);
    limits.modTimes?.set(fileName, modTime);
    limits.modTimesNanoseconds?.set(fileName, modTimeNanoseconds);
  });

  if (files.size === 0) throw new Error("no files in chart archive");
  return files;
}

export async function extractChartArchive(
  source: string | Buffer,
  destination: string,
  limits: ArchiveLimits,
  modeForFile: (fileName: string, archiveMode: number) => number = () => 0o644,
): Promise<void> {
  const root = path.resolve(destination);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  await mkdir(root, { recursive: true });
  const fileNames = new Set<string>();
  await processChartArchive(source, limits, async (fileName, size, _modTime, _modTimeNanoseconds, reader, archiveMode) => {
    const filePath = path.resolve(root, ...fileName.split("/"));
    if (filePath !== root && !filePath.startsWith(rootPrefix)) {
      throw new Error(`chart archive contains an unsafe path ${JSON.stringify(fileName)}`);
    }

    await mkdir(path.dirname(filePath), { recursive: true });
    const mode = modeForFile(fileName, archiveMode) & 0o777;
    const output = await open(filePath, "w", mode);
    try {
      await reader.copyExact(size, async (chunk) => writeFileHandle(output, chunk));
      await output.chmod(mode);
    } finally {
      await output.close();
    }
    fileNames.add(fileName);
  });
  if (fileNames.size === 0) throw new Error("no files in chart archive");
}

type ArchiveFileHandler = (
  fileName: string,
  size: number,
  modTime: Date,
  modTimeNanoseconds: bigint,
  reader: AsyncByteReader,
  mode: number,
) => Promise<void>;

async function processChartArchive(source: string | Buffer, limits: ArchiveLimits, handleFile: ArchiveFileHandler): Promise<void> {
  const compressed = typeof source === "string" ? createReadStream(source) : Readable.from([source]);
  const gunzip = compressed.pipe(createGunzip());
  const budget = limits.budget ?? { maxBytes: limits.maxBytes, maxEntries: limits.maxEntries, bytesRead: 0, entriesRead: 0 };
  const reader = new AsyncByteReader(gunzip, Math.max(0, budget.maxBytes - budget.bytesRead) + Math.max(0, budget.maxEntries - budget.entriesRead) * 512 + 1024 * 1024);
  let pendingPath: string | undefined;
  let pendingPaxPath: string | undefined;
  let pendingPaxSize: number | undefined;
  let pendingPaxMtime: Date | undefined;
  let pendingPaxMtimeNanoseconds: bigint | undefined;

  try {
    while (true) {
      const header = await reader.readExact(512, true);
      if (header === null) break;
      if (header.every((byte) => byte === 0)) {
        const second = await reader.readExact(512, true);
        if (second && !second.every((byte) => byte === 0)) throw new Error("chart archive contains an invalid end marker");
        await reader.drainAfterEndMarker();
        break;
      }

      budget.entriesRead += 1;
      if (budget.entriesRead > budget.maxEntries) throw new Error(`chart contains more than ${budget.maxEntries} archive entries`);
      validateHeaderChecksum(header);

      const headerName = readString(header.subarray(0, 100));
      const prefix = readString(header.subarray(345, 500));
      let entryName = prefix === "" ? headerName : `${prefix}/${headerName}`;
      const headerSize = parseOctal(header.subarray(124, 136), "tar entry size");
      const type = header[156] === 0 ? "0" : String.fromCharCode(header[156] ?? 0);

      if (type === "x" || type === "g" || type === "L" || type === "K") {
        if (headerSize > 1024 * 1024) throw new Error("chart archive metadata exceeds the 1 MiB limit");
        const metadata = await reader.readExact(headerSize);
        await reader.skipExact(paddingSize(headerSize));
        if (type === "x") {
          const pax = parsePaxRecords(metadata);
          pendingPaxPath = pax.get("path") ?? pendingPaxPath;
          const paxSize = pax.get("size");
          if (paxSize !== undefined) {
            const parsedSize = Number(paxSize);
            if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) throw new Error("chart archive contains an invalid PAX size");
            pendingPaxSize = parsedSize;
          }
          const paxMtime = pax.get("mtime");
          if (paxMtime !== undefined) {
            const parsedMtime = parsePaxModificationTime(paxMtime);
            if (parsedMtime !== undefined) {
              pendingPaxMtimeNanoseconds = parsedMtime;
              pendingPaxMtime = new Date(Number(parsedMtime / 1_000_000n));
            }
          }
        } else if (type === "L") {
          pendingPath = metadata.toString("utf8").replace(/[\0\n]+$/u, "");
        }
        continue;
      }

      const size = pendingPaxSize ?? headerSize;
      entryName = pendingPaxPath ?? pendingPath ?? entryName;
      const modTime = pendingPaxMtime ?? parseTarModificationTime(header.subarray(136, 148));
      const modTimeNanoseconds = pendingPaxMtimeNanoseconds ?? BigInt(modTime.getTime()) * 1_000_000n;
      pendingPath = undefined;
      pendingPaxPath = undefined;
      pendingPaxSize = undefined;
      pendingPaxMtime = undefined;
      pendingPaxMtimeNanoseconds = undefined;

      if (type === "5") {
        await reader.skipExact(headerSize + paddingSize(headerSize));
        continue;
      }
      if (type !== "0" && type !== "7" && type !== "1" && type !== "2") {
        throw new Error(`chart archive contains unsupported tar entry type ${JSON.stringify(type)}`);
      }
      if ((type === "1" || type === "2") && size !== 0) throw new Error("chart archive contains an invalid link entry");

      const fileName = normalizeArchivePath(entryName);
      if (fileName === null) {
        await reader.skipExact(size + paddingSize(size));
        continue;
      }
      budget.bytesRead += size;
      if (budget.bytesRead > budget.maxBytes) throw new Error(`chart exceeds the ${budget.maxBytes}-byte size limit`);

      const mode = parseOctal(header.subarray(100, 108), "tar entry mode") & 0o777;
      await handleFile(fileName, size, modTime, modTimeNanoseconds, reader, mode);
      await reader.skipExact(paddingSize(size));
    }
  } catch (error) {
    gunzip.destroy();
    compressed.destroy();
    if (error instanceof Error && "code" in error && error.code === "Z_DATA_ERROR") {
      throw new Error(`file ${JSON.stringify(source)} does not appear to be a gzipped chart archive`, { cause: error });
    }
    throw error instanceof Error && error.message.includes("unexpected end")
      ? new Error(`unable to load chart archive: ${error.message}`)
      : error;
  }
}

async function writeFileHandle(output: FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const result = await output.write(chunk, offset, chunk.length - offset);
    if (result.bytesWritten <= 0) throw new Error("unable to write chart archive entry");
    offset += result.bytesWritten;
  }
}

function normalizeArchivePath(entryName: string): string | null {
  const normalizedSeparators = entryName.replaceAll("\\", "/");
  if (path.posix.isAbsolute(normalizedSeparators)) throw new Error("chart illegally contains absolute paths");

  const parts = normalizedSeparators.split("/");
  if (parts[0] === "Chart.yaml") throw new Error("chart yaml not in base directory");
  if (parts.length < 2) throw new Error(`chart illegally contains content outside the base directory: ${JSON.stringify(entryName)}`);

  const name = path.posix.normalize(parts.slice(1).join("/"));
  if (name === ".") return null;
  if (name === ".." || name.startsWith("../")) throw new Error("chart illegally references parent directory");
  if (path.posix.isAbsolute(name)) throw new Error("chart illegally contains absolute paths");
  if (/^[a-zA-Z]:\//u.test(name)) throw new Error("chart contains illegally named files");
  return name;
}

function readString(field: Buffer): string {
  const terminator = field.indexOf(0);
  return field.subarray(0, terminator < 0 ? field.length : terminator).toString("utf8");
}

function parseOctal(field: Buffer, description: string): number {
  const value = field.toString("ascii").replace(/^\s+|\s+$/gu, "").replace(/\0.*$/u, "");
  if (value === "") return 0;
  if (!/^[0-7]+$/u.test(value)) throw new Error(`chart archive contains an invalid ${description}`);
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed)) throw new Error(`chart archive contains an invalid ${description}`);
  return parsed;
}

function parseTarModificationTime(field: Buffer): Date {
  let seconds: number;
  if ((field[0] ?? 0) & 0x80) {
    let value = BigInt((field[0] ?? 0) & 0x7f);
    for (const byte of field.subarray(1)) value = (value << 8n) | BigInt(byte);
    if (((field[0] ?? 0) & 0x40) !== 0) value -= 1n << BigInt(field.length * 8 - 1);
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) return new Date(0);
    seconds = Number(value);
  } else {
    try {
      seconds = parseOctal(field, "tar modification time");
    } catch {
      return new Date(0);
    }
  }
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? new Date(0) : date;
}

function parsePaxModificationTime(value: string): bigint | undefined {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(value);
  if (!match) return undefined;
  const fraction = (match[3] ?? "").slice(0, 9).padEnd(9, "0");
  const seconds = BigInt(match[2] ?? "0");
  const nanoseconds = seconds * 1_000_000_000n + BigInt(fraction || "0");
  return match[1] === "-" ? -nanoseconds : nanoseconds;
}

function validateHeaderChecksum(header: Buffer): void {
  const supplied = parseOctal(header.subarray(148, 156), "tar header checksum");
  let calculated = 0;
  for (let index = 0; index < header.length; index += 1) {
    calculated += index >= 148 && index < 156 ? 32 : (header[index] ?? 0);
  }
  if (calculated !== supplied) throw new Error("chart archive contains an invalid tar header checksum");
}

function paddingSize(size: number): number {
  return (512 - (size % 512)) % 512;
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) throw new Error("chart archive contains an invalid PAX record");
    const length = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(length) || length <= space - offset || offset + length > data.length) {
      throw new Error("chart archive contains an invalid PAX record length");
    }
    const record = data.subarray(space + 1, offset + length).toString("utf8").replace(/\n$/u, "");
    const equals = record.indexOf("=");
    if (equals < 1) throw new Error("chart archive contains an invalid PAX key/value record");
    records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

class AsyncByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private chunks: Buffer[] = [];
  private chunkIndex = 0;
  private chunkOffset = 0;
  private bufferedBytes = 0;
  private bytesRead = 0;
  private ended = false;

  constructor(source: AsyncIterable<Uint8Array>, private readonly maximumBytes: number) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async readExact(length: number): Promise<Buffer>;
  async readExact(length: number, allowEmptyEnd: true): Promise<Buffer | null>;
  async readExact(length: number, allowEmptyEnd = false): Promise<Buffer | null> {
    if (!Number.isSafeInteger(length) || length < 0) throw new Error("chart archive contains an invalid entry size");
    while (this.bufferedBytes < length && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      this.bytesRead += chunk.length;
      if (this.bytesRead > this.maximumBytes) throw new Error("chart archive exceeds the decompressed size limit");
      if (chunk.length > 0) {
        this.chunks.push(chunk);
        this.bufferedBytes += chunk.length;
      }
    }

    if (this.bufferedBytes < length) {
      if (this.bufferedBytes === 0 && allowEmptyEnd) return null;
      throw new Error("unexpected end of chart archive");
    }

    if (length === 0) return Buffer.alloc(0);

    const currentChunk = this.chunks[this.chunkIndex];
    if (currentChunk && currentChunk.length - this.chunkOffset >= length) {
      const result = currentChunk.subarray(this.chunkOffset, this.chunkOffset + length);
      this.consumeCurrentChunk(length, currentChunk);
      return result;
    }

    const result = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const chunk = this.chunks[this.chunkIndex];
      if (!chunk) throw new Error("unexpected end of chart archive");
      const available = chunk.length - this.chunkOffset;
      const copied = Math.min(length - written, available);
      chunk.copy(result, written, this.chunkOffset, this.chunkOffset + copied);
      written += copied;
      this.consumeCurrentChunk(copied, chunk);
    }
    return result;
  }

  async skipExact(length: number): Promise<void> {
    const data = await this.readExact(length);
    if (data === null) throw new Error("unexpected end of chart archive");
  }

  async copyExact(length: number, writeChunk: (chunk: Buffer) => Promise<void>): Promise<void> {
    if (!Number.isSafeInteger(length) || length < 0) throw new Error("chart archive contains an invalid entry size");
    let remaining = length;
    while (remaining > 0) {
      while (this.bufferedBytes === 0 && !this.ended) await this.readNextChunk();
      if (this.bufferedBytes === 0) throw new Error("unexpected end of chart archive");
      const chunk = this.chunks[this.chunkIndex];
      if (!chunk) throw new Error("unexpected end of chart archive");
      const available = chunk.length - this.chunkOffset;
      const copied = Math.min(remaining, available);
      await writeChunk(chunk.subarray(this.chunkOffset, this.chunkOffset + copied));
      this.consumeCurrentChunk(copied, chunk);
      remaining -= copied;
    }
  }

  async drainAfterEndMarker(): Promise<void> {
    this.chunks = [];
    this.chunkIndex = 0;
    this.chunkOffset = 0;
    this.bufferedBytes = 0;

    while (!this.ended) {
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      this.bytesRead += chunk.length;
      if (this.bytesRead > this.maximumBytes) throw new Error("chart archive exceeds the decompressed size limit");
    }
  }

  private consumeCurrentChunk(length: number, chunk: Buffer): void {
    this.chunkOffset += length;
    this.bufferedBytes -= length;
    if (this.chunkOffset !== chunk.length) return;
    this.chunkIndex += 1;
    this.chunkOffset = 0;
    if (this.chunkIndex === this.chunks.length) {
      this.chunks = [];
      this.chunkIndex = 0;
    } else if (this.chunkIndex >= 64) {
      this.chunks = this.chunks.slice(this.chunkIndex);
      this.chunkIndex = 0;
    }
  }

  private async readNextChunk(): Promise<void> {
    if (this.ended) return;
    const next = await this.iterator.next();
    if (next.done) {
      this.ended = true;
      return;
    }
    const chunk = Buffer.from(next.value);
    this.bytesRead += chunk.length;
    if (this.bytesRead > this.maximumBytes) throw new Error("chart archive exceeds the decompressed size limit");
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
    }
  }

}
