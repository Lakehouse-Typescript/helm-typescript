import { errorMessage } from "../compat/go-errors.js";
import { formatGoUrl, formatGoUserinfo, parseGoUrl, type GoUrl } from "../compat/encoding/go-url.js";
import type { GoMap } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { define, requireKind } from "./template-function.js";

/* Sprig's functions for URLs. */

function parse(text: string, problem: string): GoUrl {
  try {
    return parseGoUrl(text);
  } catch (error) {
    throw new Error(`${problem}: ${errorMessage(error)}`, { cause: error });
  }
}

function split(text: string): GoMap {
  const url = parse(text, "unable to parse url");
  return {
    scheme: url.scheme,
    host: url.host,
    hostname: getHostname(url.host),
    path: url.path,
    query: url.rawQuery,
    opaque: url.opaque,
    fragment: url.fragment,
    userinfo: url.user ? formatGoUserinfo(url.user) : "",
  };
}

/** Leaves out the port and the brackets around an IPv6 address. */
function getHostname(host: string): string {
  const withoutPort = host.replace(/:\d*$/u, "");
  return /^\[.*\]$/u.test(withoutPort) ? withoutPort.slice(1, -1) : withoutPort;
}

function join(parts: GoMap): string {
  const read = (key: string): string => {
    if (!Object.hasOwn(parts, key)) return "";
    const kind = requireKind(parts[key]);
    if (kind !== "string") throw new Error(`unable to parse ${key} key, must be of type string, but ${kind} found`);
    return parts[key] as string;
  };
  const url = {
    scheme: read("scheme"), host: read("host"), path: read("path"), rawPath: "", forceQuery: false, rawQuery: read("query"),
    opaque: read("opaque"), fragment: read("fragment"), rawFragment: "", omitHost: false,
  };
  const userinfo = read("userinfo");
  const user = userinfo === "" ? undefined : parse(`proto://${userinfo}@host`, "unable to parse userinfo in dict").user;
  return formatGoUrl(user ? { ...url, user } : url);
}

export const urlFunctions: Readonly<Record<string, TemplateFunction>> = {
  urlParse: define(["string"], split),
  urlJoin: define(["map"], join),
};
