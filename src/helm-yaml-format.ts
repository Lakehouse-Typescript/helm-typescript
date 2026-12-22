import { isMap, isScalar, isSeq, parseDocument, Scalar, stringify, type Pair } from "yaml";

type StringStyle = "plain" | "single" | "double" | "literal";
interface Replacement { readonly start: number; readonly end: number; readonly text: string }
interface HelmYamlFormatOptions {
  readonly sortMapEntries: boolean | ((left: Pair, right: Pair) => number);
  readonly indentSeq: boolean;
}

export function stringifyHelmChartMetadata(metadata: Record<string, unknown>): string {
  return stringifyHelmYamlDocument(metadata, {
    sortMapEntries: (left, right) => compareKeys(String(left.key), String(right.key)),
    indentSeq: false,
  });
}

export function stringifyHelmTemplateYaml(value: unknown, pretty = false): string {
  return stringifyHelmYamlDocument(value, {
    sortMapEntries: !pretty,
    indentSeq: pretty,
  }).replace(/\n$/u, "");
}

function stringifyHelmYamlDocument(value: unknown, options: HelmYamlFormatOptions): string {
  const source = stringify(quoteStrings(value), {
    version: "1.1",
    indentSeq: options.indentSeq,
    lineWidth: 0,
    doubleQuotedAsJSON: true,
    sortMapEntries: options.sortMapEntries,
  });
  const document = parseDocument(source, { version: "1.1" });
  const replacements: Replacement[] = [];
  const columnAt = (offset: number): number => Array.from(source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset)).length;
  const replaceScalar = (node: unknown, indent: number, key: boolean): void => {
    if (!isScalar(node) || typeof node.value !== "string" || !node.range) return;
    const [start, end] = node.range;
    const value = node.value;
    const style = stringStyle(value, key);
    const endOffset = style === "literal" && /[\u2028\u2029]$/u.test(value) && source[end] === "\n" ? end + 1 : end;
    replacements.push({ start, end: endOffset, text: formatString(value, style, columnAt(start), indent, !key) });
  };
  const visit = (node: unknown, indent: number): void => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = pair.key;
        const keyColumn = isScalar(key) && key.range ? columnAt(key.range[0]) : indent;
        replaceScalar(key, keyColumn + 2, true);
        visit(pair.value, keyColumn + 2);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        const itemIndent = isScalar(item) && item.range ? columnAt(item.range[0]) : indent + 2;
        visit(item, itemIndent);
      }
    } else {
      replaceScalar(node, indent, false);
    }
  };
  visit(document.contents, 2);
  let result = source;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, replacement.start) + replacement.text + result.slice(replacement.end);
  }
  return result;
}

function quoteStrings(value: unknown): unknown {
  if (typeof value === "string") {
    const scalar = new Scalar(foldYamlJsonLineBreaks(value));
    scalar.type = Scalar.QUOTE_DOUBLE;
    return scalar;
  }
  if (Array.isArray(value)) return value.map(quoteStrings);
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [foldYamlJsonLineBreaks(key), quoteStrings(child)]));
  }
  return value;
}

function foldYamlJsonLineBreaks(value: string): string {
  return value.replace(/ *\u0085(?: *\u0085)* */gu, (breaks) => {
    const count = Array.from(breaks).filter((character) => character === "\u0085").length;
    return count === 1 ? " " : "\n".repeat(count - 1);
  });
}

function stringStyle(value: string, key: boolean): StringStyle {
  const special = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ud800-\udfff\ufeff\ufffe\uffff\u{10000}-\u{10ffff}]/u.test(value);
  if (special) return "double";
  if (value.includes("\n")) return key || / (?:[\n\u2028\u2029]|$)/u.test(value) ? "double" : "literal";
  if (/[\u2028\u2029]/u.test(value)) return key || /(?: [\u2028\u2029]|[\u2028\u2029] )/u.test(value) ? "double" : "single";
  if (/^(?:|~|null|Null|NULL|y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF|\.nan|\.NaN|\.NAN|[+-]?\.(?:inf|Inf|INF))$/u.test(value) ||
      /^[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?[\d_]+)?$/u.test(value) ||
      /^[+-]?0(?:[xX][\da-fA-F_]+|[oO][0-7_]+|[bB][01_]+)$/u.test(value) ||
      /^[+-]?\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?$/u.test(value) ||
      isGoYamlTimestamp(value)) return "double";
  if (/^ | $|^[#,\[\]{}&*!|>'"%@`]|^[-?:](?:\s|$)|^(?:---|\.\.\.)|:(?: |$)|(?:^| )#/u.test(value)) return "single";
  return "plain";
}

function isGoYamlTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt](\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.,]\d+)?(?:Z|[+-](\d{2}):(\d{2}))| (\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.,]\d+)?)?$/u.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0)) return false;
  const hour = Number(match[4] ?? match[9] ?? 0);
  const minute = Number(match[5] ?? match[10] ?? 0);
  const second = Number(match[6] ?? match[11] ?? 0);
  return hour < 24 && minute < 60 && second < 60 && Number(match[7] ?? 0) <= 24 && Number(match[8] ?? 0) <= 60;
}

function formatString(value: string, style: StringStyle, column: number, indent: number, wrap: boolean): string {
  if (style === "literal") {
    const leading = /^[ \n\u2028\u2029]/u.test(value) ? "2" : "";
    const chomp = !/[\n\u2028\u2029]$/u.test(value) ? "-" : /^[\n\u2028\u2029]$|[\n\u2028\u2029]{2}$/u.test(value) ? "+" : "";
    const body = value.endsWith("\n") ? value.slice(0, -1) : value;
    return `|${leading}${chomp}\n${body.replace(/(^|[\n\u2028\u2029])([^\n\u2028\u2029])/gu, (_, prefix: string, character: string) => prefix + " ".repeat(indent) + character)}`;
  }
  const characters = Array.from(value);
  const leadingBom = value.startsWith("\uFEFF");
  let result = style === "single" ? "'" : style === "double" ? '"' : "";
  column += result.length;
  let previousSpace = false;
  let afterBreak = false;
  for (const [index, character] of characters.entries()) {
    if (style === "single" && (character === "\u2028" || character === "\u2029")) {
      result += character;
      column = 0;
      afterBreak = true;
      previousSpace = false;
      continue;
    }
    if (afterBreak) {
      result += " ".repeat(indent);
      column = indent;
      afterBreak = false;
    }
    const nextSpace = characters[index + 1] === " ";
    if (wrap && character === " " && !previousSpace && column > 80 && index > 0 && index < characters.length - 1 && (style === "double" || !nextSpace)) {
      result += "\n" + " ".repeat(indent) + (style === "double" && nextSpace ? "\\" : "");
      column = indent + (style === "double" && nextSpace ? 1 : 0);
    } else {
      const encoded = style === "double"
        ? leadingBom && index > 0 ? escapeDoubleAfterLeadingBom(character) : escapeDouble(character)
        : style === "single" && character === "'" ? "''" : character;
      result += encoded;
      column += Array.from(encoded).length;
    }
    previousSpace = character === " ";
  }
  return result + (style === "single" ? "'" : style === "double" ? '"' : "");
}

function escapeDouble(character: string): string {
  const escapes: Record<string, string> = {
    "\0": "\\0", "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", "\x1b": "\\e",
    '"': '\\"', "\\": "\\\\", "\u0085": "\\N", "\u00a0": "\\_", "\u2028": "\\L", "\u2029": "\\P",
  };
  const escaped = escapes[character];
  if (escaped !== undefined) return escaped;
  const code = character.codePointAt(0) ?? 0;
  if (code >= 0x10000) return `\\U${code.toString(16).toUpperCase().padStart(8, "0")}`;
  if (code < 0x20 || code >= 0x7f && code < 0xa0) return `\\x${code.toString(16).toUpperCase().padStart(2, "0")}`;
  if (code >= 0xd800 && code <= 0xdfff || code === 0xfeff || code >= 0xfffe) return `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  return character;
}

function escapeDoubleAfterLeadingBom(character: string): string {
  if (character === "\u00a0" || character === '"' || character === "\\" ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/u.test(character)) {
    return escapeDouble(character);
  }
  const code = character.codePointAt(0) ?? 0;
  if (code <= 0xff) return "\\x" + code.toString(16).toUpperCase().padStart(2, "0");
  if (code <= 0xffff) return "\\u" + code.toString(16).toUpperCase().padStart(4, "0");
  return "\\U" + code.toString(16).toUpperCase().padStart(8, "0");
}

function compareKeys(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const digit = (c: string | undefined): boolean => c !== undefined && /^\p{Nd}$/u.test(c);
  const letter = (c: string): boolean => /^\p{L}$/u.test(c);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const ac = a[index] ?? "";
    const bc = b[index] ?? "";
    if (ac === bc) continue;
    const al = letter(ac);
    const bl = letter(bc);
    if (al && bl) return (ac.codePointAt(0) ?? 0) - (bc.codePointAt(0) ?? 0);
    if (al || bl) return bl ? -1 : 1;
    let an = 0n;
    let bn = 0n;
    if (ac === "0" || bc === "0") {
      for (let j = index - 1; j >= 0 && digit(a[j]); j--) {
        if (a[j] !== "0") { an = 1n; bn = 1n; break; }
      }
    }
    let ai = index;
    let bi = index;
    while (digit(a[ai])) { an = BigInt.asIntN(64, an * 10n + BigInt((a[ai]?.codePointAt(0) ?? 48) - 48)); ai++; }
    while (digit(b[bi])) { bn = BigInt.asIntN(64, bn * 10n + BigInt((b[bi]?.codePointAt(0) ?? 48) - 48)); bi++; }
    if (an !== bn) return an < bn ? -1 : 1;
    if (ai !== bi) return ai - bi;
    return (ac.codePointAt(0) ?? 0) - (bc.codePointAt(0) ?? 0);
  }
  return a.length - b.length;
}
