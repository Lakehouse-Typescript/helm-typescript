import { goStringToBytes } from "../go-string.js";

export interface YamlInput {
  readonly text: string;
  /** What is wrong with a character in the text. */
  readonly problem: string;
  /** Where the part of the text starts that can't be read because of that character. */
  readonly unreadableFrom: number;
}

const byteOrderMark = "\ufeff";
const utf16Mark = /^(?:\udcff\udcfe|\udcfe\udcff)/u;
const blockSize = 512;
/** Control characters, and halves of characters, which stand for invalid bytes. */
const forbiddenCharacter = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ud800-\udfff\ufffe\uffff]/u;

/** Decodes UTF-8 or UTF-16 like the YAML libraries that Helm uses, which read blocks of 512 bytes and check each one as a whole. */
export function readYamlInput(source: string): YamlInput {
  if (utf16Mark.test(source)) return readUtf16(source);
  const mark = source.startsWith(byteOrderMark) ? 1 : 0;
  const text = source.slice(mark);
  const position = text.search(forbiddenCharacter);
  if (position < 0) return { text, problem: "", unreadableFrom: Infinity };
  const problem = describeProblem(goStringToBytes(text.slice(position, position + 4)));
  // Only the end of the text shows that a character is not complete, so everything before it can be read.
  if (problem.startsWith("incomplete")) return { text, problem, unreadableFrom: position };
  const bytes = goStringToBytes(source.slice(0, position + mark));
  const start = findBlockStart(bytes.length, (offset) => {
    while (((bytes[offset] ?? 0) & 0xc0) === 0x80) offset -= 1;
    return offset;
  });
  return {
    text,
    problem,
    unreadableFrom: Math.max(0, bytes.toString("utf8", 0, start).length - mark),
  };
}

function readUtf16(source: string): YamlInput {
  const bytes = goStringToBytes(source);
  const length = bytes.length - bytes.length % 2;
  if (bytes[0] === 0xfe) bytes.subarray(0, length).swap16();
  const text = bytes.toString("utf16le", 2, length);
  let position = text.search(forbiddenCharacter);
  let problem = "control characters are not allowed";
  if (position < 0) {
    if (length === bytes.length) return { text, problem: "", unreadableFrom: Infinity };
    position = text.length;
    problem = "incomplete UTF-16 character";
  } else {
    const code = text.charCodeAt(position);
    if (code >= 0xdc00 && code <= 0xdfff) problem = "unexpected low surrogate area";
    else if (code >= 0xd800 && code <= 0xdbff) problem = position + 1 === text.length ? "incomplete UTF-16 surrogate pair" : "expected low surrogate area";
  }
  if (problem.startsWith("incomplete")) return { text, problem, unreadableFrom: position };
  const start = findBlockStart(2 + position * 2, (offset) => /[\udc00-\udfff]/.test(text[offset / 2 - 1] ?? "") ? offset - 2 : offset);
  return { text, problem, unreadableFrom: Math.max(0, start / 2 - 1) };
}

/** Finds the block with a byte. A character at the end of a block that doesn't fit belongs to the next one. */
function findBlockStart(offset: number, toCharacterStart: (offset: number) => number): number {
  let start = 0;
  while (start + blockSize <= offset) start = toCharacterStart(start + blockSize);
  return start;
}

function describeProblem(bytes: Uint8Array): string {
  const first = bytes[0] ?? 0;
  if (first < 0x80) return "control characters are not allowed";
  const size = first >= 0xc0 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf7 ? 4 : 0;
  if (size === 0) return "invalid leading UTF-8 octet";
  if (size > bytes.length) return "incomplete UTF-8 octet sequence";
  let value = first & 0xff >> size + 1;
  for (const byte of bytes.subarray(1, size)) {
    if ((byte & 0xc0) !== 0x80) return "invalid trailing UTF-8 octet";
    value = value << 6 | byte & 0x3f;
  }
  if (value < (size === 2 ? 0x80 : size === 3 ? 0x800 : 0x10000)) return "invalid length of a UTF-8 sequence";
  return value >= 0xd800 && value <= 0xdfff || value > 0x10ffff ? "invalid Unicode character" : "control characters are not allowed";
}
