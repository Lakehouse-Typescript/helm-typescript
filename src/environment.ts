import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { helmCacheHome, helmConfigHome, helmDataHome } from "./helm-paths.js";
import { parseGoFloat32 } from "./go-float.js";
import { parseYamlDocument } from "./yaml.js";

export interface HelmEnvironmentOptions {
  readonly binary?: string;
  readonly namespace?: string;
  readonly kubeConfig?: string;
  readonly kubeContext?: string;
  readonly kubeToken?: string;
  readonly kubeAsUser?: string;
  readonly kubeAsGroups?: readonly string[];
  readonly kubeApiServer?: string;
  readonly kubeCaFile?: string;
  readonly kubeInsecureSkipTlsVerify?: boolean;
  readonly kubeTlsServerName?: string;
  readonly debug?: boolean;
  readonly pluginsDirectory?: string;
  readonly registryConfig?: string;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly contentCache?: string;
  readonly maxHistory?: number;
  readonly burstLimit?: number;
  readonly qps?: number;
}

export function getHelmEnvironment(options: HelmEnvironmentOptions = {}): Readonly<Record<string, string>> {
  const configHome = helmConfigHome();
  const cacheHome = helmCacheHome();
  const dataHome = helmDataHome();
  const environment: Record<string, string> = {
    HELM_BIN: options.binary ?? process.argv[1] ?? process.argv[0] ?? "helm",
    HELM_CACHE_HOME: cacheHome,
    HELM_CONFIG_HOME: configHome,
    HELM_DATA_HOME: dataHome,
    HELM_DEBUG: formatBoolean(options.debug ?? parseBoolean(process.env.HELM_DEBUG, false)),
    HELM_PLUGINS: setting(options, "pluginsDirectory", "HELM_PLUGINS", path.join(dataHome, "plugins")),
    HELM_REGISTRY_CONFIG: setting(options, "registryConfig", "HELM_REGISTRY_CONFIG", path.join(configHome, "registry", "config.json")),
    HELM_REPOSITORY_CACHE: setting(options, "repositoryCache", "HELM_REPOSITORY_CACHE", path.join(cacheHome, "repository")),
    HELM_CONTENT_CACHE: setting(options, "contentCache", "HELM_CONTENT_CACHE", path.join(cacheHome, "content")),
    HELM_REPOSITORY_CONFIG: setting(options, "repositoryConfig", "HELM_REPOSITORY_CONFIG", path.join(configHome, "repositories.yaml")),
    HELM_NAMESPACE: namespaceFromKubeConfig(options),
    HELM_MAX_HISTORY: formatInteger(options.maxHistory ?? parseInteger(process.env.HELM_MAX_HISTORY, 10)),
    HELM_BURST_LIMIT: options.burstLimit === undefined
      ? formatIntegerSetting(process.env.HELM_BURST_LIMIT, 100)
      : formatInteger(options.burstLimit),
    HELM_QPS: formatFloat32(options.qps ?? parseFloat32(process.env.HELM_QPS, 0)),
    HELM_KUBECONTEXT: optionOrEnvironment(options.kubeContext, "HELM_KUBECONTEXT", ""),
    HELM_KUBETOKEN: optionOrEnvironment(options.kubeToken, "HELM_KUBETOKEN", ""),
    HELM_KUBEASUSER: optionOrEnvironment(options.kubeAsUser, "HELM_KUBEASUSER", ""),
    HELM_KUBEASGROUPS: options.kubeAsGroups?.join(",") ?? parseCsv(process.env.HELM_KUBEASGROUPS),
    HELM_KUBEAPISERVER: optionOrEnvironment(options.kubeApiServer, "HELM_KUBEAPISERVER", ""),
    HELM_KUBECAFILE: optionOrEnvironment(options.kubeCaFile, "HELM_KUBECAFILE", ""),
    HELM_KUBEINSECURE_SKIP_TLS_VERIFY: formatBoolean(options.kubeInsecureSkipTlsVerify ?? parseBoolean(process.env.HELM_KUBEINSECURE_SKIP_TLS_VERIFY, false)),
    HELM_KUBETLS_SERVER_NAME: optionOrEnvironment(options.kubeTlsServerName, "HELM_KUBETLS_SERVER_NAME", ""),
  };
  const kubeConfig = options.kubeConfig ?? "";
  if (kubeConfig !== "") environment.KUBECONFIG = kubeConfig;
  return environment;
}

function setting(options: HelmEnvironmentOptions, optionName: keyof HelmEnvironmentOptions, environmentName: string, fallback: string): string {
  const option = options[optionName];
  if (typeof option === "string") return option;
  return process.env[environmentName] ?? fallback;
}

function optionOrEnvironment(option: string | undefined, environmentName: string, fallback: string): string {
  return option ?? process.env[environmentName] ?? fallback;
}

function namespaceFromKubeConfig(options: HelmEnvironmentOptions): string {
  if (options.namespace !== undefined) {
    if (options.namespace !== "") return options.namespace;
  } else if (process.env.HELM_NAMESPACE) {
    return process.env.HELM_NAMESPACE;
  }

  const explicitContext = options.kubeContext ?? process.env.HELM_KUBECONTEXT ?? "";
  let currentContext = "";
  const contexts = new Map<string, string>();
  const configPaths = options.kubeConfig
    ? [options.kubeConfig]
    : process.env.KUBECONFIG
      ? process.env.KUBECONFIG.split(path.delimiter).filter(Boolean)
      : [path.join(os.homedir(), ".kube", "config")];
  for (const configPath of configPaths) {
    let config: unknown;
    try {
      config = parseYamlDocument(readFileSync(configPath, "utf8"), configPath);
    } catch {
      continue;
    }
    if (!isRecord(config)) continue;
    if (currentContext === "" && typeof config["current-context"] === "string") currentContext = config["current-context"];
    if (!Array.isArray(config.contexts)) continue;
    for (const item of config.contexts) {
      if (!isRecord(item) || typeof item.name !== "string" || contexts.has(item.name)) continue;
      const context = isRecord(item.context) ? item.context : {};
      contexts.set(item.name, typeof context.namespace === "string" ? context.namespace : "");
    }
  }

  const namespace = contexts.get(explicitContext || currentContext);
  return namespace || "default";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) return true;
  if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) return false;
  return fallback;
}

function formatBoolean(value: boolean): string {
  return value ? "true" : "false";
}

function parseInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^[+-]?\d+$/u.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function formatInteger(value: number): string {
  return String(value);
}

function formatIntegerSetting(value: string | undefined, fallback: number): string {
  if (value === undefined || !/^[+-]?\d+$/u.test(value)) return String(fallback);
  const parsed = BigInt(value);
  if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) return String(fallback);
  return parsed.toString();
}

function parseFloat32(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  try {
    return parseGoFloat32(value);
  } catch {
    return fallback;
  }
}

function formatFloat32(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  const float32 = Math.fround(value);
  const bitsView = new DataView(new ArrayBuffer(4));
  bitsView.setFloat32(0, float32);
  const bits = bitsView.getUint32(0);
  const negative = (bits >>> 31) === 1;
  const exponentBits = (bits >>> 23) & 0xff;
  const fractionBits = bits & 0x7fffff;
  const significand = BigInt(exponentBits === 0 ? fractionBits : fractionBits | 0x800000);
  const binaryExponent = exponentBits === 0 ? -149 : exponentBits - 127 - 23;
  const scaledSignificand = significand * 100n;

  let roundedCents: bigint;
  if (binaryExponent >= 0) {
    roundedCents = scaledSignificand << BigInt(binaryExponent);
  } else {
    const denominator = 1n << BigInt(-binaryExponent);
    const quotient = scaledSignificand / denominator;
    const remainder = scaledSignificand % denominator;
    const twiceRemainder = remainder * 2n;
    roundedCents = twiceRemainder > denominator || (twiceRemainder === denominator && quotient % 2n === 1n)
      ? quotient + 1n
      : quotient;
  }

  const digits = roundedCents.toString().padStart(3, "0");
  const decimal = `${digits.slice(0, -2)}.${digits.slice(-2)}`;
  return negative ? `-${decimal}` : decimal;
}

function parseCsv(value: string | undefined): string {
  return (value ?? "").replace(/^[, ]+|[, ]+$/gu, "");
}
