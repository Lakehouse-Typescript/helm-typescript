import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

/*
 * Reads .tar.gz files like Go's archive/tar and compress/gzip, with their rules for damaged and
 * unusual archives and their error texts.
 */

export interface TarEntry {
  readonly name: string;
  /** The type flag: "0" is a file, "2" a symbolic link, "5" a directory, "g" a global PAX header. */
  readonly type: string;
  /** The size that the header claims. Reading a link or a directory still gives no data. */
  readonly size: number;
  readonly mode: number;
  readonly modTimeNanoseconds: bigint;
  /** Reads the content. Call it before asking for the next entry, or not at all. */
  readonly read: () => Promise<Buffer>;
}

const blockSize = 512;
const gzipHeaderSize = 10;
const maximumMetadataSize = 1024 * 1024;
const typesWithoutData = new Set(["1", "2", "3", "4", "5", "6"]);

export async function* readTarGzip(source: string | Buffer): AsyncGenerator<TarEntry, void> {
  const compressed = typeof source === "string" ? createReadStream(source) : Readable.from([source]);
  const gunzip = createGunzip();
  compressed.on("error", (error) => gunzip.destroy(error));
  const reader = new ByteReader(compressed.pipe(gunzip));
  try {
    yield* readTar(reader);
    if (gunzip.bytesWritten === 0) throw new Error("EOF");
  } catch (error) {
    throw describeGzipError(error, gunzip.bytesWritten < gzipHeaderSize);
  } finally {
    compressed.destroy();
    gunzip.destroy();
  }
}

async function* readTar(reader: ByteReader): AsyncGenerator<TarEntry, void> {
  let pax = new Map<string, string>();
  let longName = "";
  while (true) {
    const block = await reader.read(blockSize, true);
    if (block === undefined) return;
    if (isZero(block)) {
      const next = await reader.read(blockSize, true);
      if (next === undefined || isZero(next)) return;
      throw invalidHeader();
    }
    const header = parseHeader(block);
    if (header.type === "x" || header.type === "g" || header.type === "L" || header.type === "K") {
      if (header.size > maximumMetadataSize) throw new Error("archive/tar: header field too long");
      const data = await reader.read(header.size);
      await reader.skip(padding(header.size));
      if (header.type === "L") longName = readText(data);
      else if (header.type !== "K") {
        const records = parsePaxRecords(data);
        if (header.type === "x") pax = records;
        else yield { ...header, read: () => Promise.resolve(Buffer.alloc(0)) };
      }
      continue;
    }

    const entry = applyPax(header, pax);
    const name = longName === "" ? entry.name : longName;
    let type = entry.type;
    if (type === "\0") type = name.endsWith("/") ? "5" : "0";
    if (type === "S" || [...pax.keys()].some((key) => key.startsWith("GNU.sparse."))) throw new Error("sparse files in an archive are not supported");
    pax = new Map();
    longName = "";

    const dataSize = typesWithoutData.has(type) ? 0 : entry.size;
    let isRead = false;
    yield {
      ...entry,
      name,
      type,
      read: async () => {
        isRead = true;
        return reader.read(dataSize);
      },
    };
    if (!isRead) await reader.skip(dataSize);
    await reader.skip(padding(dataSize), true);
  }
}

type TarHeader = Omit<TarEntry, "read">;

function parseHeader(block: Buffer): TarHeader {
  const checksum = parseOctal(block.subarray(148, 156));
  let unsigned = 0;
  let signed = 0;
  block.forEach((byte, index) => {
    const value = index >= 148 && index < 156 ? 0x20 : byte;
    unsigned += value;
    signed += value > 127 ? value - 256 : value;
  });
  if (checksum !== BigInt(unsigned) && checksum !== BigInt(signed)) throw invalidHeader();

  const magic = block.toString("latin1", 257, 265);
  const isUstar = magic.startsWith("ustar\0");
  const isGnu = magic === "ustar  \0";
  const prefixEnd = isUstar && block.toString("latin1", 508, 512) === "tar\0" ? 476 : 500;
  const size = parseNumber(block.subarray(124, 136));
  for (const [start, end] of [[108, 116], [116, 124], ...isUstar || isGnu ? [[329, 337], [337, 345]] : []] as const) parseNumber(block.subarray(start, end));

  const prefix = isUstar ? readText(block.subarray(345, prefixEnd)) : "";
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidHeader();
  return {
    name: `${prefix === "" ? "" : `${prefix}/`}${readText(block.subarray(0, 100))}`,
    type: String.fromCharCode(block[156] ?? 0),
    size: Number(size),
    mode: Number(BigInt.asUintN(32, parseNumber(block.subarray(100, 108)))),
    modTimeNanoseconds: parseNumber(block.subarray(136, 148)) * 1_000_000_000n,
  };
}

function applyPax(header: TarHeader, records: ReadonlyMap<string, string>): TarHeader {
  const size = records.get("size");
  const modTime = records.get("mtime");
  if (size && (!/^[+-]?\d+$/u.test(size) || Number(size) < 0 || !Number.isSafeInteger(Number(size)))) throw invalidHeader();
  for (const key of ["uid", "gid"]) if (!/^(?:[+-]?\d+)?$/u.test(records.get(key) ?? "")) throw invalidHeader();
  for (const key of ["atime", "ctime"]) if (records.get(key)) parsePaxTime(records.get(key) ?? "");
  return {
    ...header,
    name: records.get("path") || header.name,
    size: size ? Number(size) : header.size,
    modTimeNanoseconds: modTime ? parsePaxTime(modTime) : header.modTimeNanoseconds,
  };
}

function parsePaxTime(text: string): bigint {
  const match = /^([+-]?\d+)(?:\.(\d*))?$/u.exec(text);
  if (!match) throw invalidHeader();
  const nanoseconds = BigInt((match[2] ?? "").slice(0, 9).padEnd(9, "0"));
  const seconds = BigInt((match[1] ?? "0").replace(/^\+/u, "")) * 1_000_000_000n;
  return text.startsWith("-") ? seconds - nanoseconds : seconds + nanoseconds;
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = space < 0 ? "" : data.toString("latin1", offset, space);
    const end = offset + Number(length);
    if (!/^\+?\d+$/u.test(length) || Number(length) < 5 || end > data.length || end <= space + 1 || data[end - 1] !== 0x0a) throw invalidHeader();
    const record = data.toString("utf8", space + 1, end - 1);
    const equals = record.indexOf("=");
    const key = record.slice(0, equals);
    const value = record.slice(equals + 1);
    if (equals < 1 || (["path", "linkpath", "uname", "gname"].includes(key) ? value : key).includes("\0")) throw invalidHeader();
    records.set(key, value);
    offset = end;
  }
  return records;
}

/** Reads a number field, which is octal text or, when the first bit is set, a binary number. */
function parseNumber(field: Buffer): bigint {
  const first = field[0] ?? 0;
  if ((first & 0x80) === 0) return parseOctal(field);
  const isNegative = (first & 0x40) !== 0;
  let value = 0n;
  field.forEach((byte, index) => {
    const bits = isNegative ? byte ^ 0xff : byte;
    value = value << 8n | BigInt(index === 0 ? bits & 0x7f : bits);
  });
  if (value >= 2n ** 63n) throw invalidHeader();
  return isNegative ? -value - 1n : value;
}

function parseOctal(field: Buffer): bigint {
  const text = field.toString("latin1").replace(/^[ \0]+|[ \0]+$/gu, "").split("\0", 1)[0] ?? "";
  if (text === "") return 0n;
  if (!/^[0-7]+$/u.test(text)) throw invalidHeader();
  return BigInt(`0o${text}`);
}

function readText(field: Buffer): string {
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end < 0 ? field.length : end);
}

function isZero(block: Buffer): boolean {
  return block.every((byte) => byte === 0);
}

function padding(size: number): number {
  return (blockSize - size % blockSize) % blockSize;
}

function invalidHeader(): Error {
  return new Error("archive/tar: invalid tar header");
}

/** Replaces the messages of zlib with those of Go. */
function describeGzipError(error: unknown, isTooShort: boolean): unknown {
  if (!(error instanceof Error) || !("code" in error)) return error;
  const { message, code } = error;
  if (code === "Z_BUF_ERROR" || code === "Z_DATA_ERROR" && isTooShort) return new Error("unexpected EOF", { cause: error });
  if (code !== "Z_DATA_ERROR") return error;
  if (message === "incorrect header check" || message === "unknown compression method") return new Error("gzip: invalid header", { cause: error });
  if (message === "incorrect data check" || message === "incorrect length check") return new Error("gzip: invalid checksum", { cause: error });
  return new Error("flate: corrupt input", { cause: error });
}

/** Reads exact numbers of bytes from a stream. */
class ByteReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private chunk: Buffer = Buffer.alloc(0);

  constructor(source: AsyncIterable<Buffer>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async read(length: number): Promise<Buffer>;
  /** Gives undefined when the stream ends before the first byte. */
  async read(length: number, mayEnd: true): Promise<Buffer | undefined>;
  async read(length: number, mayEnd = false): Promise<Buffer | undefined> {
    const parts: Buffer[] = [];
    let missing = length;
    while (missing > 0) {
      if (this.chunk.length === 0 && !await this.fill()) {
        if (mayEnd && missing === length) return undefined;
        throw new Error("unexpected EOF");
      }
      const part = this.chunk.subarray(0, missing);
      this.chunk = this.chunk.subarray(part.length);
      parts.push(part);
      missing -= part.length;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
  }

  async skip(length: number, mayEnd = false): Promise<void> {
    let missing = length;
    while (missing > 0) {
      if (this.chunk.length === 0 && !await this.fill()) {
        if (mayEnd) return;
        throw new Error("unexpected EOF");
      }
      const skipped = Math.min(missing, this.chunk.length);
      this.chunk = this.chunk.subarray(skipped);
      missing -= skipped;
    }
  }

  private async fill(): Promise<boolean> {
    const next = await this.iterator.next();
    if (next.done) return false;
    this.chunk = next.value;
    return true;
  }
}
