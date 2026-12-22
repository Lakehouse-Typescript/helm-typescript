const unicode17PrintableRanges = [
  [0x088f, 0x088f],
  [0x0c5c, 0x0c5c],
  [0x0cdc, 0x0cdc],
  [0x1acf, 0x1add],
  [0x1ae0, 0x1aeb],
  [0x20c1, 0x20c1],
  [0x2b96, 0x2b96],
  [0xa7ce, 0xa7cf],
  [0xa7d2, 0xa7d2],
  [0xa7d4, 0xa7d4],
  [0xa7f1, 0xa7f1],
  [0xfbc3, 0xfbd2],
  [0xfd90, 0xfd91],
  [0xfdc8, 0xfdce],
  [0x10940, 0x10959],
  [0x10ec5, 0x10ec7],
  [0x10ed0, 0x10ed8],
  [0x10efa, 0x10efb],
  [0x11b60, 0x11b67],
  [0x11db0, 0x11ddb],
  [0x11de0, 0x11de9],
  [0x16ea0, 0x16eb8],
  [0x16ebb, 0x16ed3],
  [0x16ff2, 0x16ff6],
  [0x187f8, 0x187ff],
  [0x18d09, 0x18d1e],
  [0x18d80, 0x18df2],
  [0x1ccfa, 0x1ccfc],
  [0x1ceba, 0x1ced0],
  [0x1cee0, 0x1cef0],
  [0x1e6c0, 0x1e6de],
  [0x1e6e0, 0x1e6f5],
  [0x1e6fe, 0x1e6ff],
  [0x1f6d8, 0x1f6d8],
  [0x1f777, 0x1f77a],
  [0x1f8d0, 0x1f8d8],
  [0x1fa54, 0x1fa57],
  [0x1fa8a, 0x1fa8a],
  [0x1fa8e, 0x1fa8e],
  [0x1fac8, 0x1fac8],
  [0x1facd, 0x1facd],
  [0x1faea, 0x1faea],
  [0x1faef, 0x1faef],
  [0x1fbfa, 0x1fbfa],
  [0x2b73a, 0x2b73f],
  [0x2cea2, 0x2cead],
  [0x323b0, 0x33479],
] as const;

const unicode17LetterRanges = [
  [0x088f, 0x088f],
  [0x0c5c, 0x0c5c],
  [0x0cdc, 0x0cdc],
  [0xa7ce, 0xa7cf],
  [0xa7d2, 0xa7d2],
  [0xa7d4, 0xa7d4],
  [0xa7f1, 0xa7f1],
  [0x10940, 0x10959],
  [0x10ec5, 0x10ec7],
  [0x11db0, 0x11ddb],
  [0x16ea0, 0x16eb8],
  [0x16ebb, 0x16ed3],
  [0x16ff2, 0x16ff3],
  [0x187f8, 0x187ff],
  [0x18d09, 0x18d1e],
  [0x18d80, 0x18df2],
  [0x1e6c0, 0x1e6de],
  [0x1e6e0, 0x1e6e2],
  [0x1e6e4, 0x1e6e5],
  [0x1e6e7, 0x1e6ed],
  [0x1e6f0, 0x1e6f4],
  [0x1e6fe, 0x1e6ff],
  [0x2b73a, 0x2b73f],
  [0x2cea2, 0x2cead],
  [0x323b0, 0x33479],
] as const;

const unicode17MarkRanges = [
  [0x1acf, 0x1add],
  [0x1ae0, 0x1aeb],
  [0x10efa, 0x10efb],
  [0x11b60, 0x11b67],
  [0x1e6e3, 0x1e6e3],
  [0x1e6e6, 0x1e6e6],
  [0x1e6ee, 0x1e6ef],
  [0x1e6f5, 0x1e6f5],
] as const;

const unicode17NumberRanges = [
  [0x11de0, 0x11de9],
  [0x16ff4, 0x16ff6],
] as const;

const unicode17PunctuationRanges = [[0x10ed0, 0x10ed0]] as const;
const unicode17SymbolRanges = [
  [0x20c1, 0x20c1],
  [0x2b96, 0x2b96],
  [0xfbc3, 0xfbd2],
  [0xfd90, 0xfd91],
  [0xfdc8, 0xfdce],
  [0x10ed1, 0x10ed8],
  [0x1ccfa, 0x1ccfc],
  [0x1ceba, 0x1ced0],
  [0x1cee0, 0x1cef0],
  [0x1f6d8, 0x1f6d8],
  [0x1f777, 0x1f77a],
  [0x1f8d0, 0x1f8d8],
  [0x1fa54, 0x1fa57],
  [0x1fa8a, 0x1fa8a],
  [0x1fa8e, 0x1fa8e],
  [0x1fac8, 0x1fac8],
  [0x1facd, 0x1facd],
  [0x1faea, 0x1faea],
  [0x1faef, 0x1faef],
  [0x1fbfa, 0x1fbfa],
] as const;

const unicode17UppercaseRanges = [
  [0xa7ce, 0xa7ce],
  [0xa7d2, 0xa7d2],
  [0xa7d4, 0xa7d4],
  [0x16ea0, 0x16eb8],
] as const;

const unicode17LowercaseRanges = [
  [0xa7cf, 0xa7cf],
  [0x16ebb, 0x16ed3],
] as const;

const unicode17DecimalRanges = [[0x11de0, 0x11de9]] as const;

const unicode17NewLowercasePattern = /[\uA7CE\uA7D2\uA7D4\u{16EA0}-\u{16EB8}]/gu;
const unicode17LetterPattern = /\p{L}/u;
const unicode17MarkPattern = /\p{M}/u;
const unicode17NumberPattern = /\p{N}/u;
const unicode17PunctuationPattern = /\p{P}/u;
const unicode17SymbolPattern = /\p{S}/u;
const unicode17UppercasePattern = /\p{Lu}/u;
const unicode17LowercasePattern = /\p{Ll}/u;
const unicode17TitlecasePattern = /\p{Lt}/u;
const unicode17DecimalPattern = /\p{Nd}/u;
const unicode17PrintablePattern = /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u;
const unicode17SpacePattern = /\p{White_Space}/u;

export function upperGoUnicode17(value: string): string {
  return [...value].map((character) => {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) return character;
    if (codePoint >= 0x1f80 && codePoint <= 0x1f87) return String.fromCodePoint(codePoint + 8);
    if (codePoint >= 0x1f90 && codePoint <= 0x1f97) return String.fromCodePoint(codePoint + 8);
    if (codePoint >= 0x1fa0 && codePoint <= 0x1fa7) return String.fromCodePoint(codePoint + 8);
    if (codePoint === 0x1fb3) return "ᾼ";
    if (codePoint === 0x1fc3) return "ῌ";
    if (codePoint === 0x1ff3) return "ῼ";
    if (codePoint === 0xa7cf || codePoint === 0xa7d3 || codePoint === 0xa7d5) return String.fromCodePoint(codePoint - 1);
    if (codePoint >= 0x16ebb && codePoint <= 0x16ed3) return String.fromCodePoint(codePoint - 0x1b);
    const converted = character.toUpperCase();
    return [...converted].length === 1 ? converted : character;
  }).join("");
}

export function lowerGoUnicode17(value: string): string {
  return value
    .replaceAll("\u0130", "i")
    .replaceAll("\u03A3", "\u03C3")
    .replace(unicode17NewLowercasePattern, (character) => {
      const codePoint = character.codePointAt(0);
      if (codePoint === undefined) return character;
      if (codePoint >= 0x16ea0 && codePoint <= 0x16eb8) return String.fromCodePoint(codePoint + 0x1b);
      return String.fromCodePoint(codePoint + 1);
    })
    .toLowerCase();
}

export function equalFoldGoUnicode17Ascii(value: string, asciiTarget: string): boolean {
  if (![...asciiTarget].every((character) => character.codePointAt(0)! <= 0x7f)) return false;
  const characters = [...value];
  const target = [...asciiTarget];
  if (characters.length !== target.length) return false;
  return characters.every((character, index) => {
    const targetCharacter = target[index]?.toLowerCase();
    return targetCharacter !== undefined && (
      lowerGoUnicode17(character) === targetCharacter || (character === "ſ" && targetCharacter === "s")
    );
  });
}

export function isGoUnicode17Letter(character: string): boolean {
  return matchesUnicode17Property(character, unicode17LetterPattern, unicode17LetterRanges);
}

export function isGoUnicode17Mark(character: string): boolean {
  return matchesUnicode17Property(character, unicode17MarkPattern, unicode17MarkRanges);
}

export function isGoUnicode17Number(character: string): boolean {
  return matchesUnicode17Property(character, unicode17NumberPattern, unicode17NumberRanges);
}

export function isGoUnicode17Punctuation(character: string): boolean {
  return matchesUnicode17Property(character, unicode17PunctuationPattern, unicode17PunctuationRanges);
}

export function isGoUnicode17Symbol(character: string): boolean {
  return matchesUnicode17Property(character, unicode17SymbolPattern, unicode17SymbolRanges);
}

export function isGoUnicode17Uppercase(character: string): boolean {
  return matchesUnicode17Property(character, unicode17UppercasePattern, unicode17UppercaseRanges);
}

export function isGoUnicode17Lowercase(character: string): boolean {
  const codePoint = character.codePointAt(0);
  return codePoint !== 0x0295 && matchesUnicode17Property(character, unicode17LowercasePattern, unicode17LowercaseRanges);
}

export function isGoUnicode17Titlecase(character: string): boolean {
  return unicode17TitlecasePattern.test(character);
}

export function isGoUnicode17Decimal(character: string): boolean {
  return matchesUnicode17Property(character, unicode17DecimalPattern, unicode17DecimalRanges);
}

export function isGoUnicode17Space(character: string): boolean {
  return unicode17SpacePattern.test(character);
}

export function isGoUnicode17Printable(character: string): boolean {
  if (character === " ") return true;
  const codePoint = character.codePointAt(0);
  return unicode17PrintablePattern.test(character) || (codePoint !== undefined && isUnicode17Printable(codePoint));
}

export function sanitizeGoUnicode17(value: string): string {
  return value
    .replace(unicode17SpacePattern, " ")
    .replace(/\p{C}/gu, (character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && isUnicode17Printable(codePoint) ? character : "";
    });
}

function matchesUnicode17Property(
  character: string,
  pattern: RegExp,
  ranges: readonly (readonly [number, number])[],
): boolean {
  const codePoint = character.codePointAt(0);
  return pattern.test(character) || (codePoint !== undefined && isUnicode17CodePointInRanges(codePoint, ranges));
}

function isUnicode17Printable(codePoint: number): boolean {
  return isUnicode17CodePointInRanges(codePoint, unicode17PrintableRanges);
}

function isUnicode17CodePointInRanges(codePoint: number, ranges: readonly (readonly [number, number])[]): boolean {
  let minimum = 0;
  let maximum = ranges.length - 1;
  while (minimum <= maximum) {
    const middle = Math.floor((minimum + maximum) / 2);
    const range = ranges[middle];
    if (range === undefined) return false;
    if (codePoint < range[0]) maximum = middle - 1;
    else if (codePoint > range[1]) minimum = middle + 1;
    else return true;
  }
  return false;
}
