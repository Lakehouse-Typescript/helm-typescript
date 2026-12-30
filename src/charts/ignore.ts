import path from "node:path";
import { checkGoPathPattern, matchGoPath } from "../compat/go-match.js";

interface IgnorePattern {
  readonly match: (name: string) => boolean;
  readonly negate: boolean;
  readonly mustBeDirectory: boolean;
}

export function parseIgnoreRules(source: string): IgnorePattern[] {
  const rules: IgnorePattern[] = [];
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/u);

  for (const rawLine of lines) {
    let rule = rawLine.trim();
    if (rule === "" || rule.startsWith("#")) continue;
    if (rule.includes("**")) {
      throw new Error("double-star (**) syntax is not supported");
    }
    checkGoPathPattern(rule);

    const negate = rule.startsWith("!");
    if (negate) rule = rule.slice(1);
    const mustBeDirectory = rule.endsWith("/");
    if (mustBeDirectory) rule = rule.slice(0, -1);
    const rooted = rule.startsWith("/");
    if (rooted) rule = rule.slice(1);
    const matchBase = !rooted && !rule.includes("/");
    const pattern = rule;

    rules.push({
      negate,
      mustBeDirectory,
      match: (name) => matchGoPath(pattern, matchBase ? path.posix.basename(name) : name),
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
