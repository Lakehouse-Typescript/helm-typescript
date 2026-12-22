import semver, { type SemVer } from "semver";
import { parseHelmVersion } from "./helm-version.js";

interface Constraint {
  readonly operator: string;
  readonly version: SemVer;
  readonly dirty: boolean;
  readonly minorDirty: boolean;
  readonly patchDirty: boolean;
}

const versionPattern = String.raw`v?[0-9xX*]+(?:\.[0-9xX*]+){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
const rangePattern = new RegExp(`(${versionPattern})\\s+-\\s+(${versionPattern})`, "gu");
const constraintPattern = new RegExp(`(>=|=>|<=|=<|!=|~>|[=<>~^])?\\s*(${versionPattern})`, "uy");

export function validHelmConstraint(constraint: string): boolean {
  return parseConstraints(constraint) !== undefined;
}

export function satisfiesHelmVersion(version: string, constraint: string): boolean {
  const normalized = parseHelmVersion(version);
  const parsedVersion = normalized === undefined ? null : semver.parse(normalized);
  const groups = parseConstraints(constraint);
  if (!parsedVersion || !groups) return false;
  return groups.some((group) => {
    if (parsedVersion.prerelease.length > 0 && !group.some((entry) => entry.version.prerelease.length > 0)) return false;
    return group.every((entry) => satisfiesConstraint(parsedVersion, entry));
  });
}

function parseConstraints(source: string): Constraint[][] | undefined {
  if (Buffer.byteLength(source) > 512) return undefined;
  const rewritten = (source.trim() || "*").replace(rangePattern, ">= $1, <= $2");
  const groups = rewritten.split("||");
  if (groups.length > 32) return undefined;
  const result: Constraint[][] = [];
  for (const group of groups) {
    const text = group.trim();
    if (text === "") return undefined;
    const entries: Constraint[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      constraintPattern.lastIndex = cursor;
      const match = constraintPattern.exec(text);
      if (!match) return undefined;
      const entry = parseConstraint(match[1] ?? "", match[2] ?? "");
      if (!entry) return undefined;
      entries.push(entry);
      cursor = constraintPattern.lastIndex;
      if (cursor === text.length) break;
      const separator = /^(?:\s*,\s*|\s+)/u.exec(text.slice(cursor));
      if (!separator) return undefined;
      cursor += separator[0].length;
      if (cursor === text.length) return undefined;
    }
    result.push(entries);
  }
  return result;
}

function parseConstraint(operator: string, source: string): Constraint | undefined {
  const match = /^v?([^+\-]+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(source);
  if (!match) return undefined;
  const parts = (match[1] ?? "").split(".");
  const wildcard = (value: string | undefined): boolean => value === undefined || /^[xX*]$/u.test(value);
  const majorDirty = wildcard(parts[0]);
  const minorDirty = !majorDirty && wildcard(parts[1]);
  const patchDirty = !majorDirty && !minorDirty && wildcard(parts[2]);
  const base = majorDirty ? "0.0.0" : `${parts[0]}.${minorDirty ? "0" : parts[1]}.${minorDirty || patchDirty ? "0" : parts[2]}`;
  const normalized = parseHelmVersion(`${base}${match[2] ?? ""}`);
  const version = normalized === undefined ? null : semver.parse(normalized);
  if (!version) return undefined;
  return { operator, version, dirty: majorDirty || minorDirty || patchDirty, minorDirty, patchDirty };
}

function satisfiesConstraint(value: SemVer, constraint: Constraint): boolean {
  const { operator, version: base, dirty, minorDirty, patchDirty } = constraint;
  const comparison = value.compare(base);
  const sameMajor = value.major === base.major;
  const sameMinor = value.minor === base.minor;
  switch (operator) {
    case ">=": case "=>": return comparison >= 0;
    case "<": return comparison < 0;
    case ">":
      if (!dirty) return comparison > 0;
      if (!sameMajor) return value.major > base.major;
      if (minorDirty) return false;
      if (patchDirty) return value.minor > base.minor;
      return comparison > 0;
    case "<=": case "=<":
      if (!dirty) return comparison <= 0;
      return value.major < base.major || (sameMajor && (minorDirty || value.minor <= base.minor));
    case "!=":
      if (!dirty) return comparison !== 0;
      if (!sameMajor) return true;
      if (minorDirty) return false;
      if (!sameMinor) return true;
      if (patchDirty) return value.prerelease.join(".") !== base.prerelease.join(".");
      return comparison !== 0;
    case "^":
      if (comparison < 0) return false;
      if (base.major > 0 || minorDirty) return sameMajor;
      if (value.major > 0) return false;
      if (base.minor > 0 || patchDirty) return sameMinor;
      return sameMinor && value.patch === base.patch;
    case "~": case "~>":
      return matchesTilde(value, base, minorDirty, patchDirty);
    case "": case "=":
      return dirty ? matchesTilde(value, base, minorDirty, patchDirty) : comparison === 0;
    default: return false;
  }
}

function matchesTilde(value: SemVer, base: SemVer, minorDirty: boolean, patchDirty: boolean): boolean {
  if (value.compare(base) < 0) return false;
  if (base.major === 0 && base.minor === 0 && base.patch === 0 && !minorDirty && !patchDirty) return true;
  return value.major === base.major && (minorDirty || value.minor === base.minor);
}
