import { errorMessage } from "../compat/go-errors.js";
import { canBackquote, quoteGoString } from "../compat/go-quote.js";
import { compileGoRegexp, type GoRegexp } from "../compat/go-regexp.js";
import { isGoUnicode17Decimal, isGoUnicode17Letter } from "../compat/go-unicode.js";
import { nilOf, stringListType } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { define, withStrictNames } from "./template-function.js";
import { createStringList } from "./template-text.js";

/* The functions of sprig for regular expressions. */

type Matcher = ReturnType<GoRegexp["matcher"]>;

/** Sprig's functions without "must" panic, which Go words in another way. */
function mustCompile(source: string): GoRegexp {
  try {
    return compileGoRegexp(source);
  } catch (error) {
    throw new Error(`regexp: Compile(${canBackquote(source) ? `\`${source}\`` : quoteGoString(source)}): ${errorMessage(error)}`, { cause: error });
  }
}

/** Finds up to `limit` matches from left to right. A negative limit means all. */
function* findMatches(pattern: GoRegexp, text: string, limit = -1): Generator<Matcher> {
  const matcher = pattern.matcher(text);
  let previousEnd = -1;
  for (let count = 0; count !== limit && matcher.find();) {
    // Go leaves out an empty match right after another match.
    if (matcher.start() === matcher.end() && matcher.start() === previousEnd) continue;
    previousEnd = matcher.end();
    count += 1;
    yield matcher;
  }
}

function replaceMatches(pattern: GoRegexp, text: string, getReplacement: (matcher: Matcher) => string): string {
  let output = "";
  let previousEnd = 0;
  for (const matcher of findMatches(pattern, text)) {
    output += text.slice(previousEnd, matcher.start()) + getReplacement(matcher);
    previousEnd = matcher.end();
  }
  return output + text.slice(previousEnd);
}

/** Puts the groups of a match in place of $1, ${1}, $name and ${name}. "$$" stands for "$". */
function expandReplacement(template: string, matcher: Matcher): string {
  let output = "";
  let offset = 0;
  while (true) {
    const dollar = template.indexOf("$", offset);
    if (dollar < 0) return output + template.slice(offset);
    output += template.slice(offset, dollar);
    offset = dollar + 1;
    if (template[offset] === "$") {
      output += "$";
      offset += 1;
      continue;
    }
    const isBraced = template[offset] === "{";
    let name = "";
    for (const character of template.slice(offset + (isBraced ? 1 : 0))) {
      if (!isGoUnicode17Letter(character) && !isGoUnicode17Decimal(character) && character !== "_") break;
      name += character;
    }
    const end = offset + name.length + (isBraced ? 1 : 0);
    if (name === "" || isBraced && template[end] !== "}") {
      output += "$";
      continue;
    }
    offset = isBraced ? end + 1 : end;
    output += getGroup(matcher, name);
  }
}

function getGroup(matcher: Matcher, name: string): string {
  const index = /^(?:0|[1-9]\d{0,8})$/u.test(name) ? Number(name) : Object.hasOwn(matcher.namedGroups, name) ? matcher.namedGroups[name] : undefined;
  return index === undefined || index > matcher.groupCount() ? "" : matcher.group(index) ?? "";
}

function findAll(pattern: GoRegexp, text: string, limit: number): object {
  const matches = Array.from(findMatches(pattern, text, limit < 0 ? -1 : limit), (matcher) => matcher.group() ?? "");
  return matches.length === 0 ? nilOf(stringListType) : createStringList(matches);
}

function split(pattern: GoRegexp, text: string, limit: number): object {
  if (limit === 0) return nilOf(stringListType);
  if (pattern.pattern() !== "" && text === "") return createStringList([""]);
  const parts: string[] = [];
  let start = 0;
  let end = 0;
  for (const matcher of findMatches(pattern, text, limit < 0 ? -1 : limit)) {
    if (limit > 0 && parts.length === limit - 1) break;
    end = matcher.start();
    if (matcher.end() !== 0) parts.push(text.slice(start, end));
    start = matcher.end();
  }
  if (end !== text.length) parts.push(text.slice(start));
  return createStringList(parts);
}

function find(pattern: GoRegexp, text: string): string {
  const matcher = pattern.matcher(text);
  return matcher.find() ? matcher.group() ?? "" : "";
}

/** The functions that differ from their "must" twins in how they report a wrong pattern. */
function createFunctions(read: (source: string) => GoRegexp): Readonly<Record<string, TemplateFunction>> {
  return {
    regexFind: define(["string", "string"], (source, text) => find(read(source), text)),
    regexFindAll: define(["string", "string", "int"], (source, text, limit) => findAll(read(source), text, limit)),
    regexReplaceAll: define(["string", "string", "string"], (source, text, replacement) =>
      replaceMatches(read(source), text, (matcher) => expandReplacement(replacement, matcher))),
    regexReplaceAllLiteral: define(["string", "string", "string"], (source, text, replacement) => replaceMatches(read(source), text, () => replacement)),
    regexSplit: define(["string", "string", "int"], (source, text, limit) => split(read(source), text, limit)),
  };
}

export const regexFunctions: Readonly<Record<string, TemplateFunction>> = {
  ...createFunctions(mustCompile),
  ...withStrictNames(createFunctions(compileGoRegexp)),
  regexMatch: define(["string", "string"], (source, text) => {
    try {
      return compileGoRegexp(source).matcher(text).find();
    } catch {
      return false;
    }
  }),
  mustRegexMatch: define(["string", "string"], (source, text) => compileGoRegexp(source).matcher(text).find()),
  regexQuoteMeta: define(["string"], (text) => text.replace(/[\\.+*?()|[\]{}^$]/gu, "\\$&")),
};
