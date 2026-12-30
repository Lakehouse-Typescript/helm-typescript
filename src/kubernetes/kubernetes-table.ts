import { isDeepStrictEqual } from "node:util";
import { getMetadata, type KubernetesObject } from "./kubernetes-resources.js";
import { isRecord } from "../record.js";

/* Prints objects of a cluster as a table, like "kubectl get". */

interface Column {
  readonly name: string;
  readonly priority?: number;
}

const minColumnWidth = 6;
const columnGap = 3;

/** Prints objects one after another. Each one has its own column widths, and the same headers are printed only once. */
export class KubernetesTablePrinter {
  private lastColumns: readonly Column[] = [];
  private hasPrintedHeaders = false;
  private hasPrintedNames = false;

  print(object: KubernetesObject): string {
    if (object.kind === "Table" && String(object.apiVersion).startsWith("meta.k8s.io/")) return this.printTable(object);
    const { name, creationTimestamp } = getMetadata(object);
    const headers = this.hasPrintedNames ? [] : [["NAME", "AGE"]];
    this.hasPrintedNames = true;
    return formatColumns([...headers, [String(name ?? ""), formatAge(creationTimestamp)]]);
  }

  private printTable({ columnDefinitions, rows }: KubernetesObject): string {
    let columns = (Array.isArray(columnDefinitions) ? columnDefinitions.filter(isRecord) : []) as unknown as readonly Column[];
    const isKnown = this.hasPrintedHeaders && (columns.length === 0 || isDeepStrictEqual(columns, this.lastColumns));
    if (columns.length === 0) columns = this.lastColumns;
    else if (!isDeepStrictEqual(columns, this.lastColumns)) {
      this.lastColumns = columns;
      this.hasPrintedHeaders = false;
    }
    const contents = Array.isArray(rows) ? rows.filter(isRecord) : [];
    if (contents.length === 0) return "";
    this.hasPrintedHeaders = true;
    const visible = [...columns.entries()].filter(([, { priority = 0 }]) => priority === 0);
    // Size columns from the original text, even when only its first line is shown.
    const lengths = visible.map(() => 0);
    const firstTexts: string[] = [];
    const lines = contents.map(({ cells }, row) => {
      const line: string[] = [];
      if (Array.isArray(cells)) {
        for (const [index] of visible) {
          if (index >= cells.length) break;
          const text = readCell(cells[index]);
          const column = line.length;
          lengths[column] = Math.max(lengths[column]!, Buffer.byteLength(text));
          if (row === 0) firstTexts.push(text);
          line.push(formatCell(text));
        }
      }
      return line;
    });
    const pad = (shown: string, text: string, index: number): string => index === visible.length - 1 ? shown : shown + " ".repeat(Math.max(0, (lengths[index] ?? 0) - Buffer.byteLength(text)));
    const headers = visible.map(([, { name }]) => name.toUpperCase());
    if (isKnown) lines[0] = lines[0]!.map((cell, index) => pad(cell, firstTexts[index]!, index));
    else lines.unshift(headers.map((header, index) => pad(header, header, index)));
    return formatColumns(lines);
  }
}

const readCell = (cell: unknown): string => cell === undefined || cell === null ? "" : String(cell);

/** Shows the first line of a text, without characters that control the terminal. */
function formatCell(text: string): string {
  const end = text.search(/[\f\n\r]/u);
  return (end === -1 ? text : `${text.slice(0, end)}...`).replaceAll("\u001b", "^[");
}

function formatColumns(rows: readonly (readonly string[])[]): string {
  const widths: number[] = [];
  for (const row of rows) for (const [column, cell] of row.entries()) widths[column] = Math.max(widths[column] ?? minColumnWidth, [...cell].length + columnGap);
  return rows.map((row) => `${row.map((cell, column) => column === row.length - 1 ? cell : cell + " ".repeat((widths[column] ?? 0) - [...cell].length)).join("")}\n`).join("");
}

function formatAge(created: unknown): string {
  const time = typeof created === "string" ? Date.parse(created) : NaN;
  return Number.isNaN(time) ? "<unknown>" : formatDuration(Date.now() - time);
}

/** Shows a time span in the units that matter, such as "5m12s" or "3d4h". */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.trunc(milliseconds / 1000);
  if (seconds < -1) return "<invalid>";
  if (seconds < 120) return `${Math.max(0, seconds)}s`;
  const minutes = Math.trunc(seconds / 60);
  const hours = Math.trunc(minutes / 60);
  const days = Math.trunc(hours / 24);
  const years = Math.trunc(days / 365);
  const join = (value: number, unit: string, rest: number, restUnit: string): string => `${value}${unit}${rest === 0 ? "" : `${rest}${restUnit}`}`;
  if (minutes < 10) return join(minutes, "m", seconds % 60, "s");
  if (minutes < 180) return `${minutes}m`;
  if (hours < 8) return join(hours, "h", minutes % 60, "m");
  if (hours < 48) return `${hours}h`;
  if (days < 8) return join(days, "d", hours % 24, "h");
  if (years < 2) return `${days}d`;
  return years < 8 ? join(years, "y", days % 365, "d") : `${years}y`;
}
