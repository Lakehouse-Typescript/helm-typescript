import { randomInt } from "node:crypto";
import { lookup as lookupHost } from "node:dns/promises";
import { formatHelmLog } from "../helm-log.js";
import { builtinFunctions, typeFunctions } from "./template-builtins.js";
import { documentFunctions, jsonFunctions } from "./template-data.js";
import { dateFunctions, helmDurationFunctions } from "./template-dates.js";
import type { TemplateFunction } from "./template-exec.js";
import { define } from "./template-function.js";
import { listFunctions } from "./template-lists.js";
import { numberFunctions } from "./template-numbers.js";
import { regexFunctions } from "./template-regex.js";
import { secretFunctions } from "./template-secrets.js";
import { textFunctions } from "./template-text.js";
import { urlFunctions } from "./template-urls.js";
import { versionFunctions } from "./template-versions.js";

/* The functions that each kind of template has. */

export type FunctionTable = ReadonlyMap<string, TemplateFunction>;

/** The functions of Go's text/template alone, as for "helm version --template". */
export const goFunctions: FunctionTable = new Map(Object.entries(builtinFunctions));

async function resolveHostName(name: string): Promise<string> {
  const addresses = await lookupHost(name, { all: true, verbatim: true }).catch(() => []);
  // Go picks one at random, and that is what fails when there is none.
  if (addresses.length === 0) throw new Error("invalid argument to Intn");
  return addresses[randomInt(addresses.length)]?.address ?? "";
}

function expandVariables(text: string): string {
  return text.replace(/\$(?:\{([^}]*)\}|([A-Za-z_]\w*|[*#$@!?\-\d]))/gu, (_match, braced?: string, name?: string) => process.env[braced ?? name ?? ""] ?? "");
}

const sprigOnlyFunctions = {
  hello: define([], () => "Hello!"),
  fail: define(["string"], (message) => { throw new Error(message); }),
  env: define(["string"], (name) => process.env[name] ?? ""),
  expandenv: define(["string"], expandVariables),
};

/** Those of Go and of sprig, as for "helm install --name-template". */
export const sprigFunctions: FunctionTable = new Map(Object.entries({
  ...builtinFunctions, ...textFunctions, ...numberFunctions, ...listFunctions, ...typeFunctions, ...dateFunctions, ...regexFunctions, ...urlFunctions,
  ...secretFunctions, ...versionFunctions, ...jsonFunctions, ...sprigOnlyFunctions,
  getHostByName: define(["string"], resolveHostName),
}));

const errorStart = "HELM_ERR_START";
const errorEnd = "HELM_ERR_END";

/** Finds the text that "fail" or "required" stopped a template with. */
export function findFailureMessage(text: string): string | undefined {
  return new RegExp(`${errorStart}(.*)${errorEnd}`, "su").exec(text)?.[1];
}

export interface HelmFunctionOptions {
  /** Lets "getHostByName" look for addresses. It returns an empty text otherwise. */
  readonly enableDns?: boolean;
  /** Makes "fail" and "required" go on with an empty text, and warn instead. */
  readonly isLinting?: boolean;
  /** Gets lines for the log. They go to stderr by default. */
  readonly onWarning?: (line: string) => void;
}

/** The functions of the templates in charts. */
export function createHelmFunctions(options: HelmFunctionOptions = {}): Map<string, TemplateFunction> {
  const functions = new Map(sprigFunctions);
  functions.delete("env");
  functions.delete("expandenv");
  const { onWarning = (line) => { process.stderr.write(line); } } = options;
  const own: Readonly<Record<string, TemplateFunction>> = {
    ...documentFunctions,
    ...helmDurationFunctions,
    include: { ...define(["string", "any"], () => ""), special: "include" },
    tpl: { ...define(["string", "any"], () => ""), special: "tpl" },
    lookup: define(["string", "string", "string", "string"], () => ({})),
    required: define(["string", "any"], (message, value) => {
      if (value !== null && value !== "") return value;
      if (!options.isLinting) throw new Error(errorStart + message + errorEnd);
      onWarning(formatHelmLog("WARN", value === null ? "missing required value" : "missing required values", [["message", message]]));
      return "";
    }),
    fail: define(["string"], (message) => {
      if (!options.isLinting) throw new Error(errorStart + message + errorEnd);
      onWarning(formatHelmLog("INFO", "funcMap fail", [["message", message]]));
      return "";
    }),
  };
  for (const [name, target] of Object.entries(own)) functions.set(name, target);
  if (!options.enableDns) functions.set("getHostByName", define(["string"], () => ""));
  return functions;
}
