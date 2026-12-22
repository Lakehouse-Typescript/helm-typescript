import { readFileSync } from "node:fs";
import { getHelmEnvironment } from "./environment.js";
import { parseGoFloat32 } from "./go-float.js";
import { defaultKeyringPath } from "./keyring-path.js";

const commandAliases: Readonly<Record<string, string>> = {
  dep: "dependency",
  dependencies: "dependency",
  fetch: "pull",
  hist: "history",
  inspect: "show",
  ls: "list",
  remove: "uninstall",
  rm: "uninstall",
  un: "uninstall",
};

const subcommandAliases: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  dependency: { up: "update" },
  plugin: { add: "install", ls: "list", rm: "uninstall", remove: "uninstall", up: "update" },
  repo: { ls: "list", rm: "remove", up: "update" },
};

export function getCommandHelpSnapshot(commandName: string, arguments_: readonly string[]): string | undefined {
  const normalizedArguments = [...arguments_];
  const lastArgument = normalizedArguments.at(-1);
  if (lastArgument === "--help" || lastArgument === "-h") normalizedArguments.pop();

  const normalizedCommand = Object.hasOwn(commandAliases, commandName) ? commandAliases[commandName] ?? commandName : commandName;
  const aliases = Object.hasOwn(subcommandAliases, normalizedCommand) ? subcommandAliases[normalizedCommand] : undefined;
  const subcommand = normalizedArguments[0];
  if (aliases && subcommand !== undefined && Object.hasOwn(aliases, subcommand)) {
    normalizedArguments[0] = aliases[subcommand] ?? subcommand;
  }
  const keyParts = [normalizedCommand, ...normalizedArguments];
  if (keyParts.some((part) => !/^[a-z][a-z0-9-]*$/u.test(part))) return undefined;

  let help: string;
  try {
    help = readFileSync(new URL(`./command-help/${keyParts.join("-")}.txt`, import.meta.url), "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }

  const environment = getHelmEnvironment();
  const replacements: ReadonlyArray<readonly [string, string]> = [
    ["/__HELM_CONTENT_CACHE__", environmentValue(environment, "HELM_CONTENT_CACHE")],
    ["/__HELM_REGISTRY_CONFIG__", environmentValue(environment, "HELM_REGISTRY_CONFIG")],
    ["/__HELM_REPOSITORY_CACHE__", environmentValue(environment, "HELM_REPOSITORY_CACHE")],
    ["/__HELM_REPOSITORY_CONFIG__", environmentValue(environment, "HELM_REPOSITORY_CONFIG")],
    ["/__HELM_PLUGINS__", environmentValue(environment, "HELM_PLUGINS")],
    ["/__HELM_GNUPG_HOME__/pubring.gpg", defaultKeyringPath()],
  ];
  for (const [placeholder, value] of replacements) help = help.replaceAll(JSON.stringify(placeholder), JSON.stringify(value));
  const namespace = process.env.HELM_NAMESPACE;
  if (namespace) help = help.replace("scope for this request\n", `scope for this request (default ${JSON.stringify(namespace)})\n`);
  help = help.replaceAll("(default 271828)", `(default ${environmentValue(environment, "HELM_MAX_HISTORY")})`);
  help = help.replaceAll("(default 314159)", `(default ${environmentValue(environment, "HELM_BURST_LIMIT")})`);
  const qps = qpsHelpDefault();
  help = qps === undefined
    ? help.replaceAll(" (default 31.4159)", "")
    : help.replaceAll("(default 31.4159)", `(default ${qps})`);
  help = help.replaceAll('default "never"', `default ${JSON.stringify(colorModeDefault())}`);
  return help;
}

export function colorModeDefault(): string {
  if (process.env.NO_COLOR) return "never";
  const color = process.env.HELM_COLOR?.toLowerCase();
  return color !== undefined && ["never", "auto", "always"].includes(color) ? color : "auto";
}

function environmentValue(environment: Readonly<Record<string, string>>, name: string): string {
  const value = environment[name];
  if (value === undefined) throw new Error(`Helm environment is missing ${name}`);
  return value;
}

function qpsHelpDefault(): string | undefined {
  const raw = process.env.HELM_QPS;
  let value = 0;
  if (raw !== undefined) {
    try {
      value = parseGoFloat32(raw);
    } catch {
      value = 0;
    }
  }

  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  if (value === 0) return undefined;

  let shortest = "";
  for (let precision = 1; precision <= 9; precision += 1) {
    const candidate = value.toPrecision(precision);
    if (Math.fround(Number(candidate)) === value) {
      shortest = candidate;
      break;
    }
  }
  if (shortest === "") shortest = value.toString();
  const exponent = Math.floor(Math.log10(Math.abs(value)));
  if (exponent < -4 || exponent >= 6) {
    const shortestMantissa = shortest.split("e")[0] ?? shortest;
    const significantDigits = shortestMantissa.replace(/[.-]/gu, "").replace(/^0+/u, "").length || 1;
    const exponential = value.toExponential(Math.max(0, significantDigits - 1));
    const [formattedMantissa, exponentText] = exponential.split("e");
    if (formattedMantissa !== undefined && exponentText !== undefined) {
      const numericExponent = Number(exponentText);
      const sign = numericExponent < 0 ? "-" : "+";
      return `${formattedMantissa}e${sign}${String(Math.abs(numericExponent)).padStart(2, "0")}`;
    }
  }
  return shortest;
}
