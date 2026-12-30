import { ambiguousWidthRanges, doubleWidthRanges, zeroWidthRanges, type CodePointRange } from "./text-width-ranges.js";

const terminalSequence = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PRZcf-ntqry=><~]))/gu;

const eastAsianEncodings = new Set([
  "jis", "eucjp", "euckr", "euccn", "sjis", "cp932", "cp51932", "cp936", "cp949", "cp950", "big5", "gbk", "gb2312",
]);

export interface TableOptions {
  /** Longer texts are cut off. The default is no limit. */
  readonly maxColumnWidth?: number;
  readonly separator?: string;
}

/** Lines up the columns of a table like Helm. The result ends with a newline. */
export function formatTable(rows: readonly (readonly string[])[], { maxColumnWidth = 0, separator = "\t" }: TableOptions = {}): string {
  const widths: number[] = [];
  for (const row of rows) {
    for (const [column, text] of row.entries()) {
      const width = Math.max(...text.split("\n").map(getTextWidth));
      widths[column] = Math.max(widths[column] ?? 0, maxColumnWidth > 0 ? Math.min(width, maxColumnWidth) : width);
    }
  }
  return `${rows.map((row) => formatRow(row, widths, separator)).join("\n")}\n`;
}

/** A text of several lines makes its row take several lines. */
function formatRow(row: readonly string[], widths: readonly number[], separator: string): string {
  const cells = row.map((text, column) => resizeText(text, widths[column] ?? 0).split("\n"));
  const lineCount = Math.max(1, ...cells.map((lines) => lines.length));
  return Array.from({ length: lineCount }, (_value, index) =>
    cells.map((lines, column) => resizeText(lines[index] ?? " ", widths[column] ?? 0)).join(separator)).join("\n");
}

function resizeText(text: string, width: number): string {
  if (width === 0) return text;
  const textWidth = getTextWidth(text);
  if (textWidth <= width) return text + " ".repeat(width - textWidth);
  let result = "";
  let resultWidth = 0;
  for (const character of text) {
    result += character;
    const characterWidth = getCharacterWidth(character);
    if (resultWidth + characterWidth >= width - 3) break;
    resultWidth += characterWidth;
  }
  return `${result}...`;
}

/** The number of terminal columns that a text takes. Color codes take none. */
export function getTextWidth(text: string): number {
  if (/^[ -~]*$/u.test(text)) return text.length;
  let width = 0;
  for (const character of text.replace(terminalSequence, "")) width += getCharacterWidth(character);
  return width;
}

function getCharacterWidth(character: string): number {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint >= 0x20 && codePoint < 0x7f) return 1;
  if (isInRanges(codePoint, zeroWidthRanges)) return 0;
  return isInRanges(codePoint, doubleWidthRanges) || usesEastAsianWidth() && isInRanges(codePoint, ambiguousWidthRanges) ? 2 : 1;
}

function isInRanges(codePoint: number, ranges: readonly CodePointRange[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [first, last] = ranges[middle] as CodePointRange;
    if (codePoint < first) high = middle - 1;
    else if (codePoint > last) low = middle + 1;
    else return true;
  }
  return false;
}

/** Whether the locale is Chinese, Japanese or Korean. Terminals then show some symbols two columns wide. */
function usesEastAsianWidth(): boolean {
  const { RUNEWIDTH_EASTASIAN: setting, LC_ALL, LC_CTYPE, LANG } = process.env;
  if (setting) return setting === "1";
  const locale = LC_ALL || LC_CTYPE || LANG || "";
  if (/^(?:POSIX|C|C[.-].*)$/u.test(locale)) return false;
  const encoding = (/^[a-z]{2,3}(?:_[A-Z]{2})?\.(.+)/u.exec(locale)?.[1] ?? locale).toLowerCase();
  if (encoding.endsWith("@cjk_narrow")) return false;
  const encodingName = encoding.split("@", 1)[0] ?? "";
  if (["utf-8", "utf8"].includes(encodingName)) return /^(?:ja|ko|zh)/u.test(locale);
  return eastAsianEncodings.has(encodingName);
}
