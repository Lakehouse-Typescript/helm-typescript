/* Base64 and base32 decoding with the errors of Go's encoding packages. */

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function decodeGoBase64(source: Buffer): Buffer {
  const text = source.toString("latin1");
  const position = findBase64Problem(text);
  if (position !== undefined) throw new Error(`illegal base64 data at input byte ${position}`);
  return Buffer.from(text, "base64");
}

/** Finds the byte that Go's decoder complains about. Line breaks may stand anywhere. */
function findBase64Problem(text: string): number | undefined {
  const clean = text.replace(/[\r\n]/gu, "");
  if (clean.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(clean)) return undefined;
  const skipBreaks = (start: number): number => {
    let index = start;
    while (text[index] === "\n" || text[index] === "\r") index += 1;
    return index;
  };
  let index = 0;
  while (true) {
    for (let count = 0; count < 4; count += 1) {
      index = skipBreaks(index);
      const character = text[index];
      if (character === undefined) return count === 0 ? undefined : index - count;
      index += 1;
      if (base64Alphabet.includes(character)) continue;
      if (character !== "=" || count < 2) return index - 1;
      if (count === 2) {
        index = skipBreaks(index);
        if (index === text.length) return index;
        if (text[index] !== "=") return index - 1;
        index += 1;
      }
      index = skipBreaks(index);
      return index < text.length ? index : undefined;
    }
  }
}

export function decodeGoBase32(source: Buffer): Buffer {
  const text = source.toString("latin1").replace(/[\r\n]/gu, "");
  const fail = (position: number): never => {
    throw new Error(`illegal base32 data at input byte ${position}`);
  };
  const output: number[] = [];
  let index = 0;
  let isAtEnd = false;
  while (index < text.length && !isAtEnd) {
    let bits = 0n;
    let count = 0;
    while (count < 8) {
      const character = text[index];
      if (character === undefined) return fail(text.length - count);
      index += 1;
      const remaining = text.length - index;
      if (character === "=" && count >= 2 && remaining < 8) {
        if (remaining + count < 7) fail(text.length);
        for (let offset = 0; offset < 7 - count; offset += 1) {
          if (remaining > offset && text[index + offset] !== "=") fail(index + offset - 1);
        }
        if (count === 3 || count === 6) fail(index - 1);
        isAtEnd = true;
        break;
      }
      const value = base32Alphabet.indexOf(character);
      if (value < 0) fail(index - 1);
      bits = bits << 5n | BigInt(value);
      count += 1;
    }
    const byteCount = Math.floor(count * 5 / 8);
    bits >>= BigInt(count * 5 - byteCount * 8);
    for (let shift = byteCount - 1; shift >= 0; shift -= 1) output.push(Number(bits >> BigInt(shift * 8) & 0xffn));
  }
  return Buffer.from(output);
}

export function encodeBase32(source: Buffer): string {
  let output = "";
  for (let start = 0; start < source.length; start += 5) {
    const bytes = source.subarray(start, start + 5);
    const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")).join("");
    for (let index = 0; index < bits.length; index += 5) output += base32Alphabet[Number.parseInt(bits.slice(index, index + 5).padEnd(5, "0"), 2)] ?? "";
  }
  return output.padEnd(Math.ceil(output.length / 8) * 8, "=");
}
