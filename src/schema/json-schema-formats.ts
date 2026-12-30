import { parseGoAddress } from "../compat/go-address.js";
import { errorMessage } from "../compat/go-errors.js";
import { parseGoDecimalInteger } from "../compat/go-parse.js";
import { quoteGoRune } from "../compat/go-quote.js";
import { compileGoRegexp } from "../compat/go-regexp.js";
import { goStringLength, goStringToBytes, sliceGoString } from "../compat/go-string.js";
import { parseGoTime } from "../compat/time/go-time.js";
import { utc } from "../compat/time/go-time-zone.js";
import { parseGoUrl, unescapeGoPath, type GoUrl } from "../compat/encoding/go-url.js";

/* The formats that the JSON Schema library of Helm knows, github.com/santhosh-tekuri/jsonschema. */

/** Checks text, and throws an error that says what is wrong. */
export type FormatCheck = (text: string) => void;

function fail(message: string): never {
  throw new Error(message);
}

function checkPart(description: string, check: FormatCheck, text: string): void {
  try {
    check(text);
  } catch (error) {
    throw new Error(`${description}: ${errorMessage(error)}`, { cause: error });
  }
}

function quoteCharacter(character: string): string {
  return quoteGoRune(character.codePointAt(0) ?? 0);
}

function findCharacterOutside(allowed: RegExp, text: string): string | undefined {
  return Array.from(text).find((character) => !allowed.test(character));
}

/** Splits text like strings.SplitN: the last part keeps the separators that are left. */
function splitUpTo(text: string, separator: string, count: number): string[] {
  const parts = text.split(separator);
  return parts.length <= count ? parts : [...parts.slice(0, count - 1), parts.slice(count - 1).join(separator)];
}

function checkJsonPointer(text: string): void {
  if (text === "") return;
  if (!text.startsWith("/")) fail("not starting with /");
  if (/~(?![01])/u.test(text)) fail("~ must be followed by 0 or 1");
}

function checkRelativeJsonPointer(text: string): void {
  const digits = /^[0-9]*/u.exec(text)?.[0] ?? "";
  if (digits === "") fail("must start with non-negative integer");
  if (digits.length > 1 && digits.startsWith("0")) fail("starts with zero");
  const rest = text.slice(digits.length);
  if (rest !== "#") checkJsonPointer(rest);
}

function checkUuid(text: string): void {
  const lengths = [8, 4, 4, 4, 12];
  const groups = text.split("-");
  if (groups.length !== lengths.length) fail(`must have ${lengths.length} elements`);
  for (const [index, group] of groups.entries()) {
    if (goStringLength(group) !== lengths[index]) fail(`element ${index + 1} must be ${lengths[index]} characters long`);
    const wrong = findCharacterOutside(/[0-9a-fA-F]/u, group);
    if (wrong !== undefined) fail(`non-hex character ${quoteCharacter(wrong)}`);
  }
}

function checkDuration(text: string): void {
  if (!text.startsWith("P")) fail("must start with P");
  if (text === "P") fail("nothing after P");
  if (text.endsWith("W")) {
    const weeks = text.slice(1, -1);
    if (weeks === "") fail("no number in week");
    if (!/^[0-9]+$/u.test(weeks)) fail("invalid week");
    return;
  }
  for (const [index, part] of text.slice(1).split("T").entries()) {
    if (index > 0 && part === "") fail("no time elements");
    const allUnits = ["YMD", "HMS"][index];
    if (allUnits === undefined) return fail("more than one T");
    let units = allUnits;
    let rest = part;
    while (rest !== "") {
      const digits = /^[0-9]*/u.exec(rest)?.[0] ?? "";
      if (digits === "") fail("missing number");
      rest = rest.slice(digits.length);
      if (rest === "") fail("missing unit");
      // Go looks at the first byte.
      const unit = goStringToBytes(rest).toString("latin1", 0, 1);
      const position = units.indexOf(unit);
      if (position < 0) fail(allUnits.includes(unit) ? `unit ${quoteCharacter(unit)} out of order` : `invalid unit ${quoteCharacter(unit)}`);
      units = units.slice(position + 1);
      rest = rest.slice(1);
    }
  }
}

function checkIPv4(text: string): void {
  const groups = text.split(".");
  if (groups.length !== 4) fail("expected four decimals");
  for (const group of groups) {
    if (group.length > 1 && group.startsWith("0")) fail("leading zeros");
    const value = parseGoDecimalInteger(group);
    if (value < 0n || value > 255n) fail("decimal must be between 0 and 255");
  }
}

function checkIPv6(text: string): void {
  if (!text.includes(":")) fail("missing colon");
  if (parseGoAddress(text).zone !== "") fail("zone id is not a part of ipv6 address");
}

function checkHostname(text: string): void {
  const name = text.replace(/\.$/u, "");
  if (goStringLength(name) > 253) fail("more than 253 characters long");
  for (const label of name.split(".")) {
    const length = goStringLength(label);
    if (length < 1 || length > 63) fail("label must be 1 to 63 characters long");
    if (label.startsWith("-")) fail("label starts with hyphen");
    if (label.endsWith("-")) fail("label ends with hyphen");
    const wrong = findCharacterOutside(/[a-zA-Z0-9-]/u, label);
    if (wrong !== undefined) fail(`invalid character ${quoteCharacter(wrong)}`);
  }
}

function checkEmail(text: string): void {
  if (goStringLength(text) > 254) fail("more than 255 characters long");
  const at = text.lastIndexOf("@");
  if (at < 0) fail("missing @");
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (goStringLength(local) > 64) fail("local part more than 64 characters long");
  if (local.length > 1 && local.startsWith('"') && local.endsWith('"')) {
    if (/[\\"]/u.test(local.slice(1, -1))) fail("backslash and quote are not allowed within quoted local part");
  } else {
    if (local.startsWith(".")) fail("starts with dot");
    if (local.endsWith(".")) fail("ends with dot");
    if (local.includes("..")) fail("consecutive dots");
    const wrong = findCharacterOutside(/[a-zA-Z0-9.!#$%&'*+\-/=?^_`{|}~]/u, local);
    if (wrong !== undefined) fail(`invalid character ${quoteCharacter(wrong)}`);
  }
  if (domain.startsWith("[") && domain.endsWith("]")) {
    const address = domain.slice(1, -1);
    if (address.startsWith("IPv6:")) checkPart("invalid ipv6 address", checkIPv6, address.slice("IPv6:".length));
    else checkPart("invalid ipv4 address", checkIPv4, address);
  } else checkPart("invalid domain", checkHostname, domain);
}

function checkDate(text: string): void {
  parseGoTime("2006-01-02", text, utc);
}

function parseClockParts(parts: readonly string[], description: string): number[] {
  return parts.map((part) => {
    let value: bigint;
    try {
      value = parseGoDecimalInteger(part);
    } catch {
      return fail(`invalid ${description}`);
    }
    if (value < 0n) fail(`non-positive ${description}`);
    return Number(value);
  });
}

function checkTime(text: string): void {
  // One character for each byte.
  const source = goStringToBytes(text).toString("latin1");
  if (source.length < 9) fail("less than 9 characters long");
  if (source[2] !== ":" || source[5] !== ":") fail("missing colon in correct place");
  let [hour = 0, minute = 0, second = 0] = parseClockParts(splitUpTo(source.slice(0, 8), ":", 3), "hour/min/sec");
  if (hour > 23 || minute > 59 || second > 60) fail("hour/min/sec out of range");
  let rest = source.slice(8);
  if (rest.startsWith(".")) {
    const digits = /^\.[0-9]*/u.exec(rest)?.[0] ?? "";
    if (digits === ".") fail("no digits in second fraction");
    rest = rest.slice(digits.length);
  }
  if (rest !== "z" && rest !== "Z") {
    if (rest.length !== 6) fail("offset must be 6 characters long");
    if (!/^[+-]/u.test(rest)) fail("offset must begin with plus/minus");
    if (rest[3] !== ":") fail("missing colon in offset in correct place");
    const [offsetHour = 0, offsetMinute = 0] = parseClockParts(splitUpTo(rest.slice(1), ":", 2), "hour/min in offset");
    if (offsetHour > 23 || offsetMinute > 59) fail("hour/min in offset out of range");
    const total = hour * 60 + minute + (rest.startsWith("+") ? -1 : 1) * (offsetHour * 60 + offsetMinute);
    const time = total < 0 ? total + 24 * 60 : total;
    hour = Math.floor(time / 60);
    minute = time % 60;
  }
  if (second >= 60 && (hour !== 23 || minute !== 59)) fail("invalid leap second");
}

function checkDateTime(text: string): void {
  if (goStringLength(text) < 20) fail("less than 20 characters long");
  if (!/^[tT]$/u.test(sliceGoString(text, 10, 11))) fail("11th character must be t or T");
  checkPart("invalid date element", checkDate, sliceGoString(text, 0, 10));
  checkPart("invalid time element", checkTime, sliceGoString(text, 11));
}

function checkPeriod(text: string): void {
  const slash = text.indexOf("/");
  if (slash < 0) fail("missing slash");
  const start = text.slice(0, slash);
  const end = text.slice(slash + 1);
  if (start.startsWith("P")) {
    checkPart("invalid start duration", checkDuration, start);
    checkPart("invalid end date-time", checkDateTime, end);
  } else {
    checkPart("invalid start date-time", checkDateTime, start);
    if (end.startsWith("P")) checkPart("invalid end duration", checkDuration, end);
    else checkPart("invalid end date-time", checkDateTime, end);
  }
}

function parseUrl(text: string): GoUrl {
  const url = parseGoUrl(text);
  const address = /^\[([^\]]*)\]/u.exec(url.host)?.[1];
  if (address?.includes(":")) checkPart("invalid ipv6 address", checkIPv6, address);
  return url;
}

function checkUri(text: string): void {
  if (parseUrl(text).scheme === "") fail("relative url");
}

function checkUriReference(text: string): void {
  if (text.includes("\\")) fail("contains \\");
  parseUrl(text);
}

function checkUriTemplate(text: string): void {
  for (const part of parseUrl(text).rawPath.split("/")) {
    let isOpen = false;
    for (const [brace] of unescapeGoPath(part).matchAll(/[{}]/gu)) {
      if (brace === "{" === isOpen) fail("nested curly braces");
      isOpen = !isOpen;
    }
    if (isOpen) fail("no matching closing brace");
  }
}

function checkSemver(text: string): void {
  let version = text;
  const plus = version.indexOf("+");
  if (plus >= 0) {
    const build = version.slice(plus + 1);
    if (build === "") fail("build is empty");
    for (const identifier of build.split(".")) {
      if (identifier === "") fail("build identifier is empty");
      const wrong = findCharacterOutside(/[0-9a-zA-Z-]/u, identifier);
      if (wrong !== undefined) fail(`invalid character ${quoteCharacter(wrong)} in build identifier`);
    }
    version = version.slice(0, plus);
  }
  const dash = version.indexOf("-");
  if (dash >= 0) {
    for (const identifier of version.slice(dash + 1).split(".")) {
      if (identifier === "") fail("pre-release identifier is empty");
      const wrong = findCharacterOutside(/[0-9a-zA-Z-]/u, identifier);
      if (wrong !== undefined) fail(`invalid character ${quoteCharacter(wrong)} in pre-release identifier`);
      if (/^0[0-9]+$/u.test(identifier)) fail("pre-release numeric identifier starts with zero");
    }
    version = version.slice(0, dash);
  }
  const numbers = version.split(".");
  if (numbers.length !== 3) fail("versionCore must have 3 numbers separated by dot");
  for (const [index, name] of ["major", "minor", "patch"].entries()) {
    const number = numbers[index] ?? "";
    if (number === "") fail(`${name} is empty`);
    if (number.length > 1 && number.startsWith("0")) fail(`${name} starts with zero`);
    if (!/^[0-9]+$/u.test(number)) fail(`${name} contains non-digit`);
  }
}

export const schemaFormats: ReadonlyMap<string, FormatCheck> = new Map([
  ["json-pointer", checkJsonPointer],
  ["relative-json-pointer", checkRelativeJsonPointer],
  ["uuid", checkUuid],
  ["duration", checkDuration],
  ["period", checkPeriod],
  ["ipv4", checkIPv4],
  ["ipv6", checkIPv6],
  ["hostname", checkHostname],
  ["email", checkEmail],
  ["date", checkDate],
  ["time", checkTime],
  ["date-time", checkDateTime],
  ["uri", checkUri],
  ["iri", checkUri],
  ["uri-reference", checkUriReference],
  ["iri-reference", checkUriReference],
  ["uri-template", checkUriTemplate],
  ["semver", checkSemver],
  ["regex", (text) => void compileGoRegexp(text)],
]);
