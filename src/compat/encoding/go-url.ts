import { errorMessage } from "../go-errors.js";
import { parseGoAddress } from "../go-address.js";
import { joinGoPath } from "../go-path.js";
import { quoteGoString } from "../go-quote.js";
import { bytesToGoString, goStringToBytes } from "../go-string.js";

/** A URL as Go's net/url package splits it. */
export interface GoUrl {
  readonly scheme: string;
  readonly opaque: string;
  readonly user?: { readonly name: string; readonly password?: string };
  readonly host: string;
  readonly path: string;
  /** The path as written, when Go would not write it that way itself. */
  readonly rawPath: string;
  readonly rawQuery: string;
  readonly forceQuery: boolean;
  readonly omitHost: boolean;
  readonly fragment: string;
  readonly rawFragment: string;
}

type EscapeMode = "path" | "segment" | "host" | "zone" | "user" | "query" | "fragment";

const always = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~";
const unescapedCharacters: Readonly<Record<EscapeMode, string>> = {
  path: `${always}$&+,/:;=@`,
  segment: `${always}$&+:=@`,
  host: `${always}!$&'()*+,;=:[]<>"`,
  zone: `${always}!$&'()*+,;=:[]<>"`,
  user: `${always}$&+,;=`,
  query: always,
  fragment: `${always}$&+,/:;=?@!()*`,
};

// The functions below work on text that holds one byte in each character, as Go's strings do.
const toBytes = (text: string): string => goStringToBytes(text).toString("latin1");
const fromBytes = (bytes: string): string => bytesToGoString(Buffer.from(bytes, "latin1"));

export function parseGoUrl(text: string): GoUrl {
  const hash = text.indexOf("#");
  const beforeFragment = hash < 0 ? text : text.slice(0, hash);
  const url = parseOrThrow(beforeFragment, () => parse(toBytes(beforeFragment), false));
  const fragment = hash < 0 ? "" : text.slice(hash + 1);
  if (fragment === "") return url;
  const decoded = parseOrThrow(text, () => unescape(toBytes(fragment), "fragment"));
  return { ...url, fragment: fromBytes(decoded), rawFragment: escape(decoded, "fragment") === toBytes(fragment) ? "" : fragment };
}

/** Parses an absolute URL or an absolute path, like Go's url.ParseRequestURI. */
export function parseGoRequestUrl(text: string): GoUrl {
  return parseOrThrow(text, () => parse(toBytes(text), true));
}

export function formatGoUrl(url: GoUrl): string {
  let text = url.scheme === "" ? "" : `${url.scheme}:`;
  if (url.opaque !== "") text += url.opaque;
  else {
    const path = escapedPath(url);
    if (url.scheme !== "" || url.host !== "" || url.user) {
      if (!(url.omitHost && url.host === "" && !url.user)) {
        if (url.host !== "" || url.path !== "" || url.user) text += "//";
        if (url.user) text += `${formatGoUserinfo(url.user)}@`;
        if (url.host !== "") text += escape(toBytes(url.host), "host");
      }
    }
    if (path !== "" && !path.startsWith("/") && url.host !== "") text += "/";
    if (text === "" && path.split("/", 1)[0]?.includes(":")) text += "./";
    text += path;
  }
  if (url.forceQuery || url.rawQuery !== "") text += `?${url.rawQuery}`;
  if (url.fragment !== "") text += `#${escapedFragment(url)}`;
  return text;
}

export function formatGoUserinfo(user: { readonly name: string; readonly password?: string }): string {
  return escape(toBytes(user.name), "user") + (user.password === undefined ? "" : `:${escape(toBytes(user.password), "user")}`);
}

/** Go's url.QueryEscape. */
export function escapeGoQuery(text: string): string {
  return escape(toBytes(text), "query");
}

export function escapedPath(url: GoUrl): string {
  if (url.rawPath !== "" && isValidEscape(toBytes(url.rawPath), "path") && unescape(toBytes(url.rawPath), "path") === toBytes(url.path)) return url.rawPath;
  return url.path === "*" ? "*" : escape(toBytes(url.path), "path");
}

function escapedFragment(url: GoUrl): string {
  if (url.rawFragment !== "" && isValidEscape(toBytes(url.rawFragment), "fragment")) return url.rawFragment;
  return escape(toBytes(url.fragment), "fragment");
}

/** Adds parts to the path of a URL. A base without a scheme is treated as a plain path. */
export function joinGoUrl(base: string, ...parts: readonly string[]): string {
  let url: GoUrl;
  try {
    url = parseGoUrl(base);
  } catch {
    return joinGoPath(base, ...parts);
  }
  return formatGoUrl({ ...url, path: joinGoPath(url.path, ...parts) });
}

/** Finds the full URL of a reference within a repository. The query of the repository URL stays. */
export function resolveRepositoryUrl(repositoryUrl: string, reference: string): string {
  const parsePart = (text: string): GoUrl => {
    try {
      return parseGoUrl(text);
    } catch (error) {
      throw new Error(`failed to parse ${text} as URL: ${errorMessage(error)}`, { cause: error });
    }
  };
  const parsedReference = parsePart(reference);
  if (parsedReference.scheme !== "") return reference;
  const base = parsePart(repositoryUrl);
  const withSlash = (text: string): string => `${text.replace(/\/$/u, "")}/`;
  const directory = { ...base, path: withSlash(base.path), rawPath: withSlash(base.rawPath) };
  return formatGoUrl({ ...resolveReference(directory, parsedReference), rawQuery: base.rawQuery });
}

/** Whether two URLs are the same apart from the way their path is written. */
export function isSameGoUrl(left: string, right: string): boolean {
  const normalize = (text: string): string => {
    const url = parseGoUrl(text);
    return formatGoUrl({ ...url, path: joinGoPath(url.path === "" ? "/" : url.path) });
  };
  try {
    return normalize(left) === normalize(right);
  } catch {
    return left === right;
  }
}

/** Go's ResolveReference. */
export function resolveReference(base: GoUrl, reference: GoUrl): GoUrl {
  const scheme = reference.scheme || base.scheme;
  if (reference.scheme !== "" || reference.host !== "" || reference.user) return { ...reference, scheme, ...splitPath(resolvePath(escapedPath(reference), "")) };
  const { user: _user, ...withoutUser } = reference;
  if (reference.opaque !== "") return { ...withoutUser, scheme, host: "", path: "" };
  const inherited = reference.path !== "" || reference.forceQuery || reference.rawQuery !== "" ? {} : {
    rawQuery: base.rawQuery,
    ...(reference.fragment === "" ? { fragment: base.fragment, rawFragment: base.rawFragment } : {}),
  };
  if (reference.path === "" && base.opaque !== "") return { ...withoutUser, ...inherited, scheme, opaque: base.opaque, host: "", path: "" };
  return {
    ...reference,
    ...inherited,
    scheme,
    host: base.host,
    ...(base.user ? { user: base.user } : {}),
    ...splitPath(resolvePath(escapedPath(base), escapedPath(reference))),
  };
}

function resolvePath(base: string, reference: string): string {
  const full = reference === "" ? base : reference.startsWith("/") ? reference : base.slice(0, base.lastIndexOf("/") + 1) + reference;
  if (full === "") return "";
  let result = "/";
  let isFirst = true;
  const elements = full.split("/");
  for (const element of elements) {
    if (element === ".") isFirst = false;
    else if (element === "..") {
      const slash = result.lastIndexOf("/");
      result = slash > 0 ? result.slice(0, slash) : "/";
      isFirst = result === "/";
    } else {
      result += isFirst ? element : `/${element}`;
      isFirst = false;
    }
  }
  if ([".", ".."].includes(elements.at(-1) ?? "")) result += "/";
  return result.length > 1 && result[1] === "/" ? result.slice(1) : result;
}

function splitPath(rawPath: string): Pick<GoUrl, "path" | "rawPath"> {
  const path = unescape(toBytes(rawPath), "path");
  return { path: fromBytes(path), rawPath: escape(path, "path") === toBytes(rawPath) ? "" : rawPath };
}

/** Escapes text for one part of a URL path, like Go's url.PathEscape. */
export function escapeGoPathSegment(text: string): string {
  return escape(toBytes(text), "segment");
}

/** Go's url.PathUnescape. */
export function unescapeGoPath(text: string): string {
  return fromBytes(unescape(toBytes(text), "segment"));
}

function parseOrThrow<T>(text: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new Error(`parse ${quoteGoString(text)}: ${errorMessage(error)}`, { cause: error });
  }
}

function parse(source: string, viaRequest: boolean): GoUrl {
  const url = { scheme: "", opaque: "", host: "", path: "", rawPath: "", rawQuery: "", forceQuery: false, omitHost: false, fragment: "", rawFragment: "" };
  if (/[\x00-\x1f\x7f]/u.test(source)) throw new Error("net/url: invalid control character in URL");
  if (source === "" && viaRequest) throw new Error("empty url");
  if (source === "*") return { ...url, path: "*" };

  if (source.startsWith(":")) throw new Error("missing protocol scheme");
  const scheme = /^([a-zA-Z][a-zA-Z\d+.-]*):/u.exec(source)?.[1];
  let rest = scheme === undefined ? source : source.slice(scheme.length + 1);
  url.scheme = scheme?.toLowerCase() ?? "";

  const question = rest.indexOf("?");
  if (question >= 0) {
    url.forceQuery = question === rest.length - 1;
    url.rawQuery = fromBytes(rest.slice(question + 1));
    rest = rest.slice(0, question);
  }

  if (!rest.startsWith("/")) {
    if (url.scheme !== "") return { ...url, opaque: fromBytes(rest) };
    if (viaRequest) throw new Error("invalid URI for request");
    if (rest.split("/", 1)[0]?.includes(":")) throw new Error("first path segment in URL cannot contain colon");
  }

  let user: GoUrl["user"];
  if ((url.scheme !== "" || !viaRequest && !rest.startsWith("///")) && rest.startsWith("//")) {
    const slash = rest.indexOf("/", 2);
    const authority = slash < 0 ? rest.slice(2) : rest.slice(2, slash);
    rest = slash < 0 ? "" : rest.slice(slash);
    const at = authority.lastIndexOf("@");
    url.host = fromBytes(parseHost(url.scheme, authority.slice(at + 1)));
    if (at >= 0) user = parseUserinfo(authority.slice(0, at));
  } else if (url.scheme !== "" && rest.startsWith("/")) url.omitHost = true;

  const path = unescape(rest, "path");
  return {
    ...url,
    ...(user === undefined ? {} : { user }),
    path: fromBytes(path),
    rawPath: escape(path, "path") === rest ? "" : fromBytes(rest),
  };
}

function parseUserinfo(source: string): NonNullable<GoUrl["user"]> {
  if (!/^[A-Za-z\d\-._:~!$&'()*+,;=%@]*$/u.test(source)) throw new Error("net/url: invalid userinfo");
  const colon = source.indexOf(":");
  if (colon < 0) return { name: fromBytes(unescape(source, "user")) };
  return { name: fromBytes(unescape(source.slice(0, colon), "user")), password: fromBytes(unescape(source.slice(colon + 1), "user")) };
}

function parseHost(scheme: string, host: string): string {
  const openBracket = host.lastIndexOf("[");
  if (openBracket > 0) throw new Error("invalid IP-literal");
  if (openBracket === 0) {
    const closeBracket = host.lastIndexOf("]");
    if (closeBracket < 0) throw new Error("missing ']' in host");
    const port = host.slice(closeBracket + 1);
    checkPort(port);
    const name = host.slice(1, closeBracket);
    const zone = name.indexOf("%25");
    const address = zone < 0 ? unescape(name, "host") : unescape(name.slice(0, zone), "host") + unescape(name.slice(zone), "zone");
    let version: 4 | 6;
    try {
      ({ version } = parseGoAddress(fromBytes(address)));
    } catch (error) {
      throw new Error(`invalid host: ${errorMessage(error)}`, { cause: error });
    }
    if (version === 4) throw new Error("invalid IP-literal");
    return `[${address}]${unescape(port, "host")}`;
  }
  const firstColon = host.indexOf(":");
  if (firstColon >= 0) checkPort(host.slice(scheme === "http" || scheme === "https" ? firstColon : host.lastIndexOf(":")));
  return unescape(host, "host");
}

function checkPort(port: string): void {
  if (port !== "" && !/^:\d*$/u.test(port)) throw new Error(`invalid port ${quoteGoString(fromBytes(port))} after host`);
}

function unescape(source: string, mode: EscapeMode): string {
  const invalid = (text: string): Error => new Error(`invalid URL escape ${quoteGoString(fromBytes(text))}`);
  let result = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index);
    if (character !== "%") {
      if ((mode === "host" || mode === "zone") && character < "\x80" && !unescapedCharacters[mode].includes(character)) {
        throw new Error(`invalid character ${quoteGoString(character)} in host name`);
      }
      result += character === "+" && mode === "query" ? " " : character;
      continue;
    }
    const escaped = source.slice(index, index + 3);
    if (!/^%[\da-fA-F]{2}$/u.test(escaped)) throw invalid(escaped);
    const value = String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
    if (mode === "host" && value < "\x80" && escaped !== "%25") throw invalid(escaped);
    if (mode === "zone" && escaped !== "%25" && value !== " " && !unescapedCharacters.host.includes(value)) throw invalid(escaped);
    result += value;
    index += 2;
  }
  return result;
}

function escape(source: string, mode: EscapeMode): string {
  let result = "";
  for (const character of source) {
    if (unescapedCharacters[mode].includes(character)) result += character;
    else if (character === " " && mode === "query") result += "+";
    else result += `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return result;
}

function isValidEscape(source: string, mode: "path" | "fragment"): boolean {
  return [...source].every((character) => "!$&'()*+,;=:@[]%".includes(character) || unescapedCharacters[mode].includes(character));
}
