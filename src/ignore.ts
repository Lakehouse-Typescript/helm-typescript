import path from "node:path";

interface IgnorePattern {
  readonly match: (name: string) => boolean;
  readonly negate: boolean;
  readonly mustBeDirectory: boolean;
}

interface GlobChunk {
  readonly star: boolean;
  readonly start: number;
  readonly end: number;
  readonly nextPatternOffset: number;
}

interface ChunkMatch {
  readonly matches: boolean;
  readonly nameOffset: number;
}

interface DecodedRune {
  readonly value: number;
  readonly width: number;
  readonly invalid: boolean;
}

export function parseIgnoreRules(source: string): IgnorePattern[] {
  const rules: IgnorePattern[] = [];
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/u);

  for (const rawLine of lines) {
    let rule = rawLine.trim();
    if (rule === "" || rule.startsWith("#")) continue;
    if (rule.includes("**")) {
      throw new Error("double-star (**) syntax is not supported in .helmignore");
    }
    validateGlobPattern(rule);

    const negate = rule.startsWith("!");
    if (negate) rule = rule.slice(1);
    const mustBeDirectory = rule.endsWith("/");
    if (mustBeDirectory) rule = rule.slice(0, -1);
    const rooted = rule.startsWith("/");
    if (rooted) rule = rule.slice(1);
    const matchBase = !rooted && !rule.includes("/");
    const matcher = compileGlobMatcher(rule);

    rules.push({
      negate,
      mustBeDirectory,
      match: (name) => matcher(matchBase ? path.posix.basename(name) : name),
    });
  }

  return rules;
}

export function isIgnored(name: string, isDirectory: boolean, rules: IgnorePattern[]): boolean {
  if (name === "" || name === "." || name === "./") return false;

  for (const rule of rules) {
    if (rule.negate) {
      if (rule.mustBeDirectory && !isDirectory) return true;
      if (!rule.match(name)) return true;
      continue;
    }

    if (rule.mustBeDirectory && !isDirectory) continue;
    if (rule.match(name)) return true;
  }

  return false;
}

function compileGlobMatcher(pattern: string): (name: string) => boolean {
  const patternBytes = Buffer.from(pattern, "utf8");
  return (name) => {
    try {
      return matchGlob(patternBytes, Buffer.from(name, "utf8"));
    } catch {
      return false;
    }
  };
}

function validateGlobPattern(pattern: string): void {
  try {
    matchGlob(Buffer.from(pattern, "utf8"), Buffer.from("abc", "utf8"));
  } catch {
    throw new Error("syntax error in pattern");
  }
}

function matchGlob(pattern: Buffer, name: Buffer): boolean {
  let patternOffset = 0;
  let nameOffset = 0;

  patternLoop: while (patternOffset < pattern.length) {
    const chunk = scanChunk(pattern, patternOffset);
    if (chunk.star && chunk.start === chunk.end) {
      return name.indexOf(0x2f, nameOffset) < 0;
    }

    let result = matchChunk(pattern, chunk, name, nameOffset);
    if (result.matches && (result.nameOffset === name.length || chunk.nextPatternOffset < pattern.length)) {
      nameOffset = result.nameOffset;
      patternOffset = chunk.nextPatternOffset;
      continue;
    }

    if (chunk.star) {
      for (let index = nameOffset; index < name.length && name[index] !== 0x2f; index += 1) {
        result = matchChunk(pattern, chunk, name, index + 1);
        if (!result.matches) continue;
        if (chunk.nextPatternOffset === pattern.length && result.nameOffset < name.length) continue;
        nameOffset = result.nameOffset;
        patternOffset = chunk.nextPatternOffset;
        continue patternLoop;
      }
    }

    return false;
  }

  return nameOffset === name.length;
}

function scanChunk(pattern: Buffer, startOffset: number): GlobChunk {
  let offset = startOffset;
  let star = false;
  while (pattern[offset] === 0x2a) {
    offset += 1;
    star = true;
  }

  const start = offset;
  let inRange = false;
  while (offset < pattern.length) {
    switch (pattern[offset]) {
      case 0x5c:
        if (offset + 1 < pattern.length) offset += 1;
        break;
      case 0x5b:
        inRange = true;
        break;
      case 0x5d:
        inRange = false;
        break;
      case 0x2a:
        if (!inRange) return { star, start, end: offset, nextPatternOffset: offset };
        break;
    }
    offset += 1;
  }

  return { star, start, end: pattern.length, nextPatternOffset: pattern.length };
}

function matchChunk(pattern: Buffer, chunk: GlobChunk, name: Buffer, initialNameOffset: number): ChunkMatch {
  let patternOffset = chunk.start;
  let nameOffset = initialNameOffset;
  let failed = false;

  while (patternOffset < chunk.end) {
    failed ||= nameOffset === name.length;
    const character = pattern[patternOffset] ?? 0;
    if (character === 0x5b) {
      let rune = 0;
      if (!failed) {
        const decoded = decodeRune(name, nameOffset);
        rune = decoded.value;
        nameOffset += decoded.width;
      }

      patternOffset += 1;
      const negate = pattern[patternOffset] === 0x5e;
      if (negate) patternOffset += 1;
      let matched = false;
      let rangeCount = 0;
      while (true) {
        if (patternOffset < chunk.end && pattern[patternOffset] === 0x5d && rangeCount > 0) {
          patternOffset += 1;
          break;
        }
        const low = readClassRune(pattern, patternOffset, chunk.end);
        patternOffset = low.nextOffset;
        let high = low.value;
        if (pattern[patternOffset] === 0x2d) {
          const upper = readClassRune(pattern, patternOffset + 1, chunk.end);
          high = upper.value;
          patternOffset = upper.nextOffset;
        }
        matched ||= low.value <= rune && rune <= high;
        rangeCount += 1;
      }
      failed ||= matched === negate;
    } else if (character === 0x3f) {
      if (!failed) {
        failed = name[nameOffset] === 0x2f;
        nameOffset += decodeRune(name, nameOffset).width;
      }
      patternOffset += 1;
    } else {
      if (character === 0x5c) {
        patternOffset += 1;
        if (patternOffset === chunk.end) throw new Error("syntax error in pattern");
      }
      if (!failed) {
        failed = pattern[patternOffset] !== name[nameOffset];
        nameOffset += 1;
      }
      patternOffset += 1;
    }
  }

  return { matches: !failed, nameOffset };
}

function readClassRune(
  pattern: Buffer,
  initialOffset: number,
  chunkEnd: number,
): { readonly value: number; readonly nextOffset: number } {
  let offset = initialOffset;
  if (offset >= chunkEnd || pattern[offset] === 0x2d || pattern[offset] === 0x5d) {
    throw new Error("syntax error in pattern");
  }
  if (pattern[offset] === 0x5c) {
    offset += 1;
    if (offset === chunkEnd) throw new Error("syntax error in pattern");
  }

  const decoded = decodeRune(pattern, offset);
  offset += decoded.width;
  if (decoded.invalid || offset >= chunkEnd) throw new Error("syntax error in pattern");
  return { value: decoded.value, nextOffset: offset };
}

function decodeRune(value: Buffer, offset: number): DecodedRune {
  const first = value[offset];
  if (first === undefined) return { value: 0xfffd, width: 0, invalid: true };
  if (first < 0x80) return { value: first, width: 1, invalid: false };

  const second = value[offset + 1];
  if (first >= 0xc2 && first <= 0xdf && isContinuation(second)) {
    return { value: ((first & 0x1f) << 6) | (second & 0x3f), width: 2, invalid: false };
  }

  const third = value[offset + 2];
  if (first >= 0xe0 && first <= 0xef && isValidSecondByte(first, second) && isContinuation(third)) {
    return {
      value: ((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f),
      width: 3,
      invalid: false,
    };
  }

  const fourth = value[offset + 3];
  if (first >= 0xf0 && first <= 0xf4 && isValidSecondByte(first, second) && isContinuation(third) && isContinuation(fourth)) {
    return {
      value: ((first & 0x07) << 18) | ((second & 0x3f) << 12) | ((third & 0x3f) << 6) | (fourth & 0x3f),
      width: 4,
      invalid: false,
    };
  }

  return { value: 0xfffd, width: 1, invalid: true };
}

function isContinuation(value: number | undefined): value is number {
  return value !== undefined && value >= 0x80 && value <= 0xbf;
}

function isValidSecondByte(first: number, second: number | undefined): second is number {
  if (second === undefined) return false;
  if (first === 0xe0) return second >= 0xa0 && second <= 0xbf;
  if (first === 0xed) return second >= 0x80 && second <= 0x9f;
  if (first === 0xf0) return second >= 0x90 && second <= 0xbf;
  if (first === 0xf4) return second >= 0x80 && second <= 0x8f;
  return second >= 0x80 && second <= 0xbf;
}
