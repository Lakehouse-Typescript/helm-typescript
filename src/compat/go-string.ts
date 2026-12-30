/*
 * Go strings hold bytes, which don't have to be valid UTF-8. Here they are JavaScript strings in which each
 * invalid byte 0x80 to 0xff is one lone surrogate, U+DC80 to U+DCFF. No other lone surrogates occur.
 */

const invalidByte = /[\udc80-\udcff]/u;
const invalidBytes = /[\udc80-\udcff]/gu;

// Everything that Go's unicode.IsSpace accepts. JavaScript's \s differs in U+0085 and U+FEFF.
const goSpaces = "\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const leadingGoSpace = new RegExp(`^[${goSpaces}]+`, "u");
const trailingGoSpace = new RegExp(`[${goSpaces}]+$`, "u");

export function hasInvalidBytes(text: string): boolean {
  return invalidByte.test(text);
}

export function bytesToGoString(bytes: Uint8Array): string {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = buffer.toString("utf8");
  if (!text.includes("\ufffd") || Buffer.from(text).equals(buffer)) return text;
  const parts: string[] = [];
  let start = 0;
  for (let offset = 0; offset < buffer.length;) {
    const size = characterSize(buffer, offset);
    if (size > 0) {
      offset += size;
      continue;
    }
    if (offset > start) parts.push(buffer.toString("utf8", start, offset));
    parts.push(String.fromCharCode(0xdc00 + (buffer[offset] ?? 0)));
    offset += 1;
    start = offset;
  }
  parts.push(buffer.toString("utf8", start));
  return parts.join("");
}

export function goStringToBytes(text: string): Buffer {
  if (!hasInvalidBytes(text)) return Buffer.from(text);
  const parts: Uint8Array[] = [];
  let start = 0;
  for (const match of text.matchAll(invalidBytes)) {
    if (match.index > start) parts.push(Buffer.from(text.slice(start, match.index)));
    parts.push(Uint8Array.of(match[0].charCodeAt(0) - 0xdc00));
    start = match.index + 1;
  }
  parts.push(Buffer.from(text.slice(start)));
  return Buffer.concat(parts);
}

/** The number of bytes, which is what Go's len returns. */
export function goStringLength(text: string): number {
  return hasInvalidBytes(text) ? goStringToBytes(text).length : Buffer.byteLength(text);
}

/** Go's text[start:end], which counts bytes and may cut a character in two. */
export function sliceGoString(text: string, start: number, end?: number): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\0-\x7f]*$/u.test(text)) return text.slice(start, end);
  return bytesToGoString(goStringToBytes(text).subarray(start, end));
}

/** Joins bytes that belong to one character, which can end up next to each other when texts are joined. */
export function joinBytes(text: string): string {
  return hasInvalidBytes(text) ? bytesToGoString(goStringToBytes(text)) : text;
}

/** Does the same, and replaces the invalid bytes that are left. */
export function toValidText(text: string): string {
  return replaceInvalidBytes(joinBytes(text));
}

/** Replaces each invalid byte, as Go does when it goes through a string character by character. */
export function replaceInvalidBytes(text: string): string {
  return text.replace(invalidBytes, "\ufffd");
}

/** The length of the valid UTF-8 character at an offset, or 0. */
function characterSize(bytes: Uint8Array, offset: number): number {
  const first = bytes[offset] ?? 0;
  if (first < 0x80) return 1;
  const size = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
  if (size === 0 || offset + size > bytes.length) return 0;
  const second = bytes[offset + 1] ?? 0;
  const lowest = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const highest = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  if (second < lowest || second > highest) return 0;
  for (let index = 2; index < size; index += 1) {
    if (((bytes[offset + index] ?? 0) & 0xc0) !== 0x80) return 0;
  }
  return size;
}

export function trimGoSpaceStart(value: string): string {
  return value.replace(leadingGoSpace, "");
}

export function trimGoSpace(value: string): string {
  return trimGoSpaceStart(value).replace(trailingGoSpace, "");
}
