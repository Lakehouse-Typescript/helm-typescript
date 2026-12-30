import path from "node:path";
import { readTarGzip } from "../compat/encoding/go-tar.js";
import { quoteGoString } from "../compat/go-quote.js";

export interface ArchiveLimits {
  readonly maxBytes: number;
  readonly maxEntries: number;
  /** Counts what several archives use together, such as a chart and the charts inside it. */
  readonly budget?: ArchiveBudget;
  readonly modTimes?: Map<string, Date>;
  readonly modTimesNanoseconds?: Map<string, bigint>;
}

export interface ArchiveBudget {
  readonly maxBytes: number;
  readonly maxEntries: number;
  bytesRead: number;
  entriesRead: number;
}

const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
const directoryMode = 0o040000;

/** Reads the files of a chart archive by their name inside the chart, with the safety checks of Helm. */
export async function readChartArchive(source: string | Buffer, limits: ArchiveLimits): Promise<Map<string, Buffer>> {
  const budget = limits.budget ?? { maxBytes: limits.maxBytes, maxEntries: limits.maxEntries, bytesRead: 0, entriesRead: 0 };
  const files = new Map<string, Buffer>();
  for await (const entry of readTarGzip(source)) {
    budget.entriesRead += 1;
    if (budget.entriesRead > budget.maxEntries) throw new Error(`chart contains more than ${budget.maxEntries} tar entries`);
    if (entry.type === "5" || (entry.mode & ~0o7777) === directoryMode || entry.type === "g") continue;

    const name = chartFileName(entry.name);
    if (entry.size > budget.maxBytes - budget.bytesRead) throw new Error(`chart exceeds maximum decompressed size of ${budget.maxBytes} bytes`);
    const data = await entry.read();
    budget.bytesRead += data.length;
    files.set(name, data.subarray(0, 3).equals(utf8Bom) ? data.subarray(3) : data);
    limits.modTimes?.set(name, new Date(Number(entry.modTimeNanoseconds / 1_000_000n)));
    limits.modTimesNanoseconds?.set(name, entry.modTimeNanoseconds);
  }
  if (files.size === 0) throw new Error("no files in chart archive");
  return files;
}

/** Removes the chart's own directory from the name of an entry. */
function chartFileName(entryName: string): string {
  // An archive made on Windows can use backslashes.
  const separator = entryName.includes("\\") ? "\\" : "/";
  const [directory, ...parts] = entryName.split(separator);
  const joined = parts.join("/");
  if (joined.startsWith("/")) throw new Error("chart illegally contains absolute paths");
  const normalized = path.posix.normalize(joined);
  const name = normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  if (name === ".") throw new Error(`chart illegally contains content outside the base directory: ${quoteGoString(entryName)}`);
  if (name.startsWith("..")) throw new Error("chart illegally references parent directory");
  if (/^[a-zA-Z]:\//u.test(name)) throw new Error("chart contains illegally named files");
  if (directory === "Chart.yaml") throw new Error("chart yaml not in base directory");
  return name;
}
