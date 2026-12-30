import { errorMessage } from "./go-errors.js";
import { compareUtf8 } from "../string-order.js";
import { quoteGoString } from "./go-quote.js";

/*
 * Versions and version constraints with the rules of github.com/Masterminds/semver, which Helm uses
 * everywhere. They are looser than Semantic Versioning: "v1.2" is a version, and "1.2.x" a constraint.
 */

export interface Version {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  readonly prerelease: string;
  readonly metadata: string;
  /** The text that the version was read from. */
  readonly original: string;
}

export interface VersionConstraint {
  /** A version has to pass all comparisons of at least one group. */
  readonly groups: readonly ConstraintGroup[];
}

interface ConstraintGroup {
  readonly comparisons: readonly Comparison[];
  /** Prereleases only count when the group itself mentions one. */
  readonly allowsPrereleases: boolean;
}

interface Comparison {
  readonly operator: string;
  readonly version: Version;
  /** Which part a wildcard stands for, or was left out: "1" and "1.x" both have any minor version. */
  readonly wildcard: "none" | "major" | "minor" | "patch";
}

const maxVersionBytes = 256;
const maxConstraintBytes = 512;
const maxConstraintGroups = 32;
const maxUint64 = (1n << 64n) - 1n;

const suffix = String.raw`(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?`;
const versionPattern = new RegExp(String.raw`^v?([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?${suffix}$`, "u");
const wildcardVersion = String.raw`v?([0-9|xX*]+)(?:\.([0-9|xX*]+))?(?:\.([0-9|xX*]+))?${suffix}`;
const space = String.raw`[\t\n\f\r ]`;
const rangePattern = new RegExp(`${space}*(${wildcardVersion})${space}+-${space}+(${wildcardVersion})${space}*`, "gu");
const comparisonPattern = new RegExp(`^(!=|>=|=>|<=|=<|~>|[=<>~^]|)${space}*${wildcardVersion}`, "u");
const separatorPattern = new RegExp(`^(?:${space}*,${space}*|${space}+|$)`, "u");
const leadingSpace = new RegExp(`^${space}*`, "u");

/** Reads a version. Missing parts are zero, and a leading "v" and leading zeros are fine. */
export function parseVersion(text: string): Version {
  if (Buffer.byteLength(text) > maxVersionBytes) throw new Error(`version string is too long (max ${maxVersionBytes} bytes)`);
  const match = versionPattern.exec(text);
  if (!match) throw new Error("invalid semantic version");
  const [major, minor, patch] = [match[1], match[2], match[3]].map((segment) => {
    try {
      return parseSegment(segment ?? "0");
    } catch (error) {
      throw new Error(`error parsing version segment: ${errorMessage(error)}`, { cause: error });
    }
  }) as [bigint, bigint, bigint];
  const prerelease = match[4] ?? "";
  if (prerelease !== "") checkPrerelease(prerelease);
  return { major, minor, patch, prerelease, metadata: match[5] ?? "", original: text };
}

export function tryParseVersion(text: string): Version | undefined {
  try {
    return parseVersion(text);
  } catch {
    return undefined;
  }
}

/** Reads a version that follows Semantic Versioning to the letter. */
export function parseStrictVersion(text: string): Version {
  if (text === "") throw new Error("version string empty");
  if (Buffer.byteLength(text) > maxVersionBytes) throw new Error(`version string is too long (max ${maxVersionBytes} bytes)`);
  const [major, minor, ...others] = text.split(".");
  if (major === undefined || minor === undefined || others.length === 0) throw new Error("invalid semantic version");

  const [beforeMetadata, metadata] = cut(others.join("."), "+");
  if (metadata !== undefined) checkMetadata(metadata);
  const [patch, prerelease] = cut(beforeMetadata, "-");
  if (prerelease !== undefined) checkPrerelease(prerelease);
  for (const segment of [major, minor, patch]) {
    if (!/^[0-9]*$/u.test(segment)) throw new Error("invalid characters in version");
    if (/^0./u.test(segment)) throw new Error("version segment starts with 0");
  }
  return {
    major: parseSegment(major),
    minor: parseSegment(minor),
    patch: parseSegment(patch),
    prerelease: prerelease ?? "",
    metadata: metadata ?? "",
    original: text,
  };
}

export function isStrictVersion(text: string): boolean {
  try {
    parseStrictVersion(text);
    return true;
  } catch {
    return false;
  }
}

/** Writes a version in full, without the leading "v". */
export function formatVersion({ major, minor, patch, prerelease, metadata }: Version): string {
  return `${major}.${minor}.${patch}${prerelease === "" ? "" : `-${prerelease}`}${metadata === "" ? "" : `+${metadata}`}`;
}

/** Returns -1, 0 or 1. Metadata does not count. */
export function compareVersions(left: Version, right: Version): number {
  return compareNumbers(left.major, right.major) ||
    compareNumbers(left.minor, right.minor) ||
    compareNumbers(left.patch, right.patch) ||
    comparePrereleases(left.prerelease, right.prerelease);
}

/** Reads a constraint such as "^1.2", ">= 1.0, < 2" or "1.x || 3.x". */
export function parseConstraint(text: string): VersionConstraint {
  if (Buffer.byteLength(text) > maxConstraintBytes) throw new Error(`constraint string is too long (max ${maxConstraintBytes} bytes)`);
  const groups = replaceRanges(text).split("||");
  if (groups.length > maxConstraintGroups) throw new Error(`too many constraint groups (max ${maxConstraintGroups})`);
  return { groups: groups.map(parseGroup) };
}

export function isValidConstraint(text: string): boolean {
  try {
    parseConstraint(text);
    return true;
  } catch {
    return false;
  }
}

export function satisfiesConstraint(version: Version, { groups }: VersionConstraint): boolean {
  return groups.some(({ comparisons, allowsPrereleases }) =>
    (allowsPrereleases || version.prerelease === "") && comparisons.every((comparison) => passes(version, comparison)));
}

/** Checks a version against a range as they stand in a chart. Text that is not a version or a range never matches. */
export function isCompatibleRange(constraint: string, version: string): boolean {
  const parsed = tryParseVersion(version);
  return parsed !== undefined && isValidConstraint(constraint) && satisfiesConstraint(parsed, parseConstraint(constraint));
}

/** Turns "1.2 - 1.4" into ">= 1.2, <= 1.4 ". */
function replaceRanges(text: string): string {
  let result = text;
  for (const match of text.matchAll(rangePattern)) {
    const from = match[1] ?? "";
    const to = match[7] ?? "";
    result = result.replace(match[0], () => `>= ${from}, <= ${to} `);
  }
  return result;
}

function parseGroup(text: string): ConstraintGroup {
  const matches: RegExpExecArray[] = [];
  let rest = text.replace(leadingSpace, "");
  do {
    const match = comparisonPattern.exec(rest);
    rest = rest.slice(match?.[0].length);
    const separator = separatorPattern.exec(rest);
    if (!match || !separator) throw new Error(`improper constraint: ${quoteGoString(text)}`);
    matches.push(match);
    rest = rest.slice(separator[0].length);
    if (separator[0].includes(",") && rest === "") throw new Error(`improper constraint: ${quoteGoString(text)}`);
  } while (rest !== "");
  const comparisons = matches.map(toComparison);
  return { comparisons, allowsPrereleases: comparisons.some(({ version }) => version.prerelease !== "") };
}

function toComparison([, operator = "", major = "", minor = "", patch = "", prerelease]: RegExpExecArray): Comparison {
  const wildcard = isWildcard(major) ? "major" : isWildcard(minor) ? "minor" : isWildcard(patch) ? "patch" : "none";
  const numbers = {
    major: "0.0.0",
    minor: `${major}.0.0`,
    patch: `${major}.${minor}.0`,
    none: `${major}.${minor}.${patch}`,
  }[wildcard];
  const version = tryParseVersion(prerelease === undefined ? numbers : `${numbers}-${prerelease}`);
  if (!version) throw new Error("constraint parser error");
  return { operator, version, wildcard };
}

function isWildcard(segment: string): boolean {
  return ["", "x", "X", "*"].includes(segment);
}

function passes(version: Version, { operator, version: limit, wildcard }: Comparison): boolean {
  const order = compareVersions(version, limit);
  const sameMajor = version.major === limit.major;
  const sameMinor = version.minor === limit.minor;
  switch (operator) {
    case ">=": case "=>":
      return order >= 0;
    case "<":
      return order < 0;
    case ">":
      if (wildcard === "none" || wildcard === "major" && sameMajor) return order > 0;
      if (!sameMajor) return version.major > limit.major;
      return wildcard === "patch" && version.minor > limit.minor;
    case "<=": case "=<":
      if (wildcard === "none") return order <= 0;
      return version.major < limit.major || sameMajor && (wildcard === "minor" || version.minor <= limit.minor);
    case "!=":
      if (wildcard === "none" || wildcard === "major") return order !== 0;
      if (!sameMajor || wildcard === "patch" && !sameMinor) return true;
      return wildcard === "patch" && comparePrereleaseParts(version.prerelease, limit.prerelease) !== 0;
    case "^":
      if (order < 0) return false;
      if (limit.major > 0n || wildcard === "minor") return sameMajor;
      if (version.major > 0n) return false;
      if (limit.minor > 0n || wildcard === "patch") return sameMinor;
      return version.minor === 0n && version.patch === limit.patch;
    case "~": case "~>":
      return matchesTilde();
    default:
      return wildcard === "none" ? order === 0 : matchesTilde();
  }

  function matchesTilde(): boolean {
    if (order < 0) return false;
    // "~0.0.0" and "*" accept everything from there on.
    const isZero = limit.major === 0n && limit.minor === 0n && limit.patch === 0n;
    if (isZero && (wildcard === "none" || wildcard === "major")) return true;
    return sameMajor && (sameMinor || wildcard === "minor");
  }
}

function comparePrereleases(left: string, right: string): number {
  if (left === "" || right === "") return left === right ? 0 : left === "" ? 1 : -1;
  return comparePrereleaseParts(left, right);
}

function comparePrereleaseParts(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index] ?? "";
    const rightPart = rightParts[index] ?? "";
    if (leftPart === rightPart) continue;
    if (leftPart === "" || rightPart === "") return leftPart === "" ? -1 : 1;
    const leftNumber = parseUint64(leftPart);
    const rightNumber = parseUint64(rightPart);
    if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber > rightNumber ? 1 : -1;
    // Numbers come before words.
    if (leftNumber !== undefined || rightNumber !== undefined) return leftNumber === undefined ? 1 : -1;
    return compareUtf8(leftPart, rightPart) > 0 ? 1 : -1;
  }
  return 0;
}

function compareNumbers(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function checkPrerelease(prerelease: string): void {
  for (const part of prerelease.split(".")) {
    if (!/^[0-9A-Za-z-]+$/u.test(part)) throw new Error("invalid prerelease string");
    if (/^0[0-9]+$/u.test(part)) throw new Error("version segment starts with 0");
  }
}

export function checkMetadata(metadata: string): void {
  if (!metadata.split(".").every((part) => /^[0-9A-Za-z-]+$/u.test(part))) throw new Error("invalid metadata string");
}

function parseSegment(text: string): bigint {
  const value = parseUint64(text);
  if (value === undefined) throw new Error(`strconv.ParseUint: parsing ${quoteGoString(text)}: ${text === "" ? "invalid syntax" : "value out of range"}`);
  return value;
}

function parseUint64(text: string): bigint | undefined {
  if (!/^[0-9]+$/u.test(text)) return undefined;
  const value = BigInt(text);
  return value > maxUint64 ? undefined : value;
}

function cut(text: string, separator: string): readonly [string, string | undefined] {
  const index = text.indexOf(separator);
  return index < 0 ? [text, undefined] : [text.slice(0, index), text.slice(index + 1)];
}
