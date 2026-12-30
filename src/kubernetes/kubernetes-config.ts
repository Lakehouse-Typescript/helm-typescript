import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeJsonValue, goAny, goBool, goBytes, goString, goStringList, goStringMap, type GoStructType, type GoType } from "../compat/encoding/go-decode.js";
import { errorMessage, isMissingFile } from "../compat/go-errors.js";
import { sortKeys } from "../compat/encoding/go-json.js";
import { parseGoBoolean } from "../compat/go-parse.js";
import { quoteGoString } from "../compat/go-quote.js";
import { bytesToGoString } from "../compat/go-string.js";
import { formatGoUrl, parseGoRequestUrl, parseGoUrl } from "../compat/encoding/go-url.js";
import { decodeYaml, yamlToJsonValue } from "../compat/yaml/go-yaml.js";
import { isRecord } from "../record.js";

/*
 * Finds out how to reach a Kubernetes cluster: from kubeconfig files, Helm's options and environment
 * variables, and the service account of a pod. The rules and error texts are those of client-go.
 */

/** Settings that override the kubeconfig files. Helm's environment variables stand in for missing ones. */
export interface KubernetesConnectionOptions {
  readonly namespace?: string;
  readonly kubeConfig?: string;
  readonly kubeContext?: string;
  readonly kubeApiServer?: string;
  readonly kubeToken?: string;
  readonly kubeAsUser?: string;
  readonly kubeAsGroups?: readonly string[];
  readonly kubeCaFile?: string;
  readonly kubeInsecureSkipTlsVerify?: boolean;
  readonly kubeTlsServerName?: string;
}

export interface KubernetesTlsSettings {
  readonly caFile: string;
  readonly caData: Buffer;
  readonly certFile: string;
  readonly certData: Buffer;
  readonly keyFile: string;
  readonly keyData: Buffer;
  readonly serverName: string;
  readonly insecure: boolean;
}

export interface KubernetesExecPlugin {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
  readonly apiVersion: string;
  readonly installHint: string;
  readonly provideClusterInfo: boolean;
  readonly interactiveMode: string;
}

export interface KubernetesAuthProvider {
  readonly name: string;
  readonly config: Readonly<Record<string, string>>;
}

export interface KubernetesImpersonation {
  readonly user: string;
  readonly uid: string;
  readonly groups: readonly string[];
  readonly extra: Readonly<Record<string, readonly string[]>>;
}

/** Everything that is needed to send requests to a cluster. */
export interface KubernetesConnection {
  readonly server: string;
  readonly proxyUrl: string;
  readonly disableCompression: boolean;
  readonly tls: KubernetesTlsSettings;
  readonly token: string;
  readonly tokenFile: string;
  readonly username: string;
  readonly password: string;
  readonly impersonation: KubernetesImpersonation;
  readonly exec?: KubernetesExecPlugin;
  /** Data for the credential plugin from the cluster's entry. */
  readonly execClusterConfig?: unknown;
  readonly authProvider?: KubernetesAuthProvider;
  /** The kubeconfig entry of the user, for a login provider that stores new tokens. */
  readonly userEntry?: { readonly name: string; readonly file: string };
}

interface Cluster {
  readonly server: string;
  readonly tlsServerName: string;
  readonly insecure: boolean;
  readonly caFile: string;
  readonly caData: Buffer;
  readonly proxyUrl: string;
  readonly disableCompression: boolean;
  readonly extensions: ReadonlyMap<string, unknown>;
}

interface User {
  readonly certFile: string;
  readonly certData: Buffer;
  readonly keyFile: string;
  readonly keyData: Buffer;
  readonly token: string;
  readonly tokenFile: string;
  readonly impersonation: KubernetesImpersonation;
  readonly username: string;
  readonly password: string;
  readonly authProvider?: KubernetesAuthProvider;
  readonly exec?: KubernetesExecPlugin;
  readonly file: string;
}

interface Context {
  readonly cluster: string;
  readonly user: string;
  readonly namespace: string;
}

interface KubeConfig {
  readonly currentContext: string;
  readonly clusters: ReadonlyMap<string, Cluster>;
  readonly users: ReadonlyMap<string, User>;
  readonly contexts: ReadonlyMap<string, Context>;
}

interface Overrides {
  readonly context: string;
  readonly namespace: string;
  readonly server: string;
  readonly token: string;
  readonly impersonateUser: string;
  readonly impersonateGroups: readonly string[];
  readonly caFile: string;
  readonly insecure: boolean;
  readonly tlsServerName: string;
}

const noData = Buffer.alloc(0);
const noImpersonation: KubernetesImpersonation = { user: "", uid: "", groups: [], extra: {} };
const emptyCluster: Cluster = {
  server: "", tlsServerName: "", insecure: false, caFile: "", caData: noData, proxyUrl: "", disableCompression: false, extensions: new Map(),
};
const emptyUser: User = {
  certFile: "", certData: noData, keyFile: "", keyData: noData, token: "", tokenFile: "", impersonation: noImpersonation, username: "", password: "", file: "",
};
const emptyContext: Context = { cluster: "", user: "", namespace: "" };
const emptyConfig: KubeConfig = { currentContext: "", clusters: new Map(), users: new Map(), contexts: new Map() };

const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const clusterExtension = "client.authentication.k8s.io/exec";

/** Reads the settings for requests to the selected cluster. */
export function loadKubernetesConnection(options: KubernetesConnectionOptions = {}): KubernetesConnection {
  const overrides = readOverrides(options);
  const config = loadKubeConfig(options.kubeConfig);
  const connection = selectConnection(config, overrides);
  return isDefaultConnection(connection) && runsInCluster() ? getInClusterConnection(overrides) : connection;
}

/** The namespace that commands use without --namespace. */
export function getKubernetesNamespace(options: KubernetesConnectionOptions = {}): string {
  const overrides = readOverrides(options);
  const config = loadKubeConfig(options.kubeConfig);
  if (overrides.namespace !== "") return overrides.namespace;
  checkUsable(config, overrides);
  const { namespace } = getContext(config, overrides);
  if (namespace !== "") return namespace;
  return runsInCluster() ? getInClusterNamespace() : "default";
}

/** The contexts of the kubeconfig files with the name of their cluster. */
export function listKubernetesContexts(options: Pick<KubernetesConnectionOptions, "kubeConfig"> = {}): ReadonlyMap<string, { readonly cluster: string }> {
  return loadKubeConfig(options.kubeConfig).contexts;
}

function readOverrides(options: KubernetesConnectionOptions): Overrides {
  const setting = (value: string | undefined, name: string): string => value ?? process.env[name] ?? "";
  const groups = (process.env.HELM_KUBEASGROUPS ?? "").replace(/^[, ]+|[, ]+$/gu, "");
  return {
    context: setting(options.kubeContext, "HELM_KUBECONTEXT"),
    namespace: setting(options.namespace, "HELM_NAMESPACE"),
    server: setting(options.kubeApiServer, "HELM_KUBEAPISERVER"),
    token: setting(options.kubeToken, "HELM_KUBETOKEN"),
    impersonateUser: setting(options.kubeAsUser, "HELM_KUBEASUSER"),
    impersonateGroups: options.kubeAsGroups ?? (groups === "" ? [] : groups.split(",")),
    caFile: setting(options.kubeCaFile, "HELM_KUBECAFILE"),
    insecure: options.kubeInsecureSkipTlsVerify ?? parseGoBoolean(process.env.HELM_KUBEINSECURE_SKIP_TLS_VERIFY ?? "") ?? false,
    tlsServerName: setting(options.kubeTlsServerName, "HELM_KUBETLS_SERVER_NAME"),
  };
}

// Files

function loadKubeConfig(explicitFile = ""): KubeConfig {
  const problems: string[] = [];
  const configs: KubeConfig[] = [];
  if (explicitFile !== "") {
    try {
      statSync(explicitFile);
    } catch (error) {
      if (isMissingFile(error)) throw new Error(errorMessage(error), { cause: error });
    }
  }
  for (const file of explicitFile === "" ? getDefaultFiles() : [explicitFile]) {
    try {
      configs.push(readKubeConfig(file));
    } catch (error) {
      if (!isMissingFile(error)) problems.push(`error loading config file "${file}": ${errorMessage(error)}`);
    }
  }
  if (problems.length > 0) throw new Error(joinProblems(problems));
  // The first file that has an entry wins.
  return configs.reduceRight((merged, config) => ({
    currentContext: config.currentContext || merged.currentContext,
    clusters: new Map([...merged.clusters, ...config.clusters]),
    users: new Map([...merged.users, ...config.users]),
    contexts: new Map([...merged.contexts, ...config.contexts]),
  }), emptyConfig);
}

function getDefaultFiles(): readonly string[] {
  const files = process.env.KUBECONFIG ?? "";
  if (files === "") return [path.join(os.homedir(), ".kube", "config")];
  return [...new Set(files.split(path.delimiter))].filter((file) => file !== "");
}

const struct = (name: string, fields: Readonly<Record<string, GoType>>): GoStructType => ({ kind: "struct", name, type: `v1.${name}`, fields });
const listOf = (name: string, element: GoType): GoType => ({ kind: "list", element, name: `[]v1.${name}` });

const extensionsType = listOf("NamedExtension", struct("NamedExtension", { name: goString, extension: goAny }));
const clusterType = struct("Cluster", {
  server: goString,
  "tls-server-name": goString,
  "insecure-skip-tls-verify": goBool,
  "certificate-authority": goString,
  "certificate-authority-data": goBytes,
  "proxy-url": goString,
  "disable-compression": goBool,
  extensions: extensionsType,
});
const execType = struct("ExecConfig", {
  command: goString,
  args: goStringList,
  env: listOf("ExecEnvVar", struct("ExecEnvVar", { name: goString, value: goString })),
  apiVersion: goString,
  installHint: goString,
  provideClusterInfo: goBool,
  interactiveMode: { kind: "string", name: "v1.ExecInteractiveMode" },
});
const userType = struct("AuthInfo", {
  "client-certificate": goString,
  "client-certificate-data": goBytes,
  "client-key": goString,
  "client-key-data": goBytes,
  token: goString,
  tokenFile: goString,
  as: goString,
  "as-uid": goString,
  "as-groups": goStringList,
  "as-user-extra": { kind: "map", element: goStringList, name: "map[string][]string" },
  username: goString,
  password: goString,
  "auth-provider": struct("AuthProviderConfig", { name: goString, config: goStringMap }),
  exec: execType,
  extensions: extensionsType,
});
const contextType = struct("Context", { cluster: goString, user: goString, namespace: goString, extensions: extensionsType });
const configType = struct("Config", {
  kind: goString,
  apiVersion: goString,
  preferences: struct("Preferences", { colors: goBool, extensions: extensionsType }),
  clusters: listOf("NamedCluster", struct("NamedCluster", { name: goString, cluster: clusterType })),
  users: listOf("NamedAuthInfo", struct("NamedAuthInfo", { name: goString, user: userType })),
  contexts: listOf("NamedContext", struct("NamedContext", { name: goString, context: contextType })),
  "current-context": goString,
  extensions: extensionsType,
});

type Fields = Readonly<Record<string, unknown>>;

function readKubeConfig(file: string): KubeConfig {
  const source = readFileSync(file);
  if (source.length === 0) return emptyConfig;
  // Go checks the entries in this order, which decides the problem that it reports.
  const content = sortKeys(yamlToJsonValue(decodeYaml(bytesToGoString(source))));
  checkVersionAndKind(content);
  const config = (decodeJsonValue(content, configType, { caseSensitive: true }) ?? {}) as Fields;
  readExtensions((config.preferences as Fields | undefined)?.extensions);
  const directory = path.resolve(path.dirname(file));
  const resolve = (name: string): string => name === "" ? "" : path.resolve(directory, name);

  return {
    currentContext: text(config["current-context"]),
    clusters: collect("NamedCluster", "Cluster", config.clusters, "cluster", (cluster) => ({
      server: text(cluster.server),
      tlsServerName: text(cluster["tls-server-name"]),
      insecure: cluster["insecure-skip-tls-verify"] === true,
      caFile: resolve(text(cluster["certificate-authority"])),
      caData: data(cluster["certificate-authority-data"]),
      proxyUrl: text(cluster["proxy-url"]),
      disableCompression: cluster["disable-compression"] === true,
      extensions: readExtensions(cluster.extensions),
    })),
    users: collect("NamedAuthInfo", "AuthInfo", config.users, "user", (user) => {
      const { exec, "auth-provider": provider } = user;
      readExtensions(user.extensions);
      return {
        certFile: resolve(text(user["client-certificate"])),
        certData: data(user["client-certificate-data"]),
        keyFile: resolve(text(user["client-key"])),
        keyData: data(user["client-key-data"]),
        token: text(user.token),
        tokenFile: resolve(text(user.tokenFile)),
        impersonation: {
          user: text(user.as),
          uid: text(user["as-uid"]),
          groups: (user["as-groups"] ?? []) as readonly string[],
          extra: (user["as-user-extra"] ?? {}) as Readonly<Record<string, readonly string[]>>,
        },
        username: text(user.username),
        password: text(user.password),
        file,
        ...(isRecord(provider) ? { authProvider: { name: text(provider.name), config: (provider.config ?? {}) as Readonly<Record<string, string>> } } : {}),
        ...(isRecord(exec) ? { exec: readExecPlugin(exec, resolve) } : {}),
      };
    }),
    contexts: collect("NamedContext", "Context", config.contexts, "context", (context) => {
      readExtensions(context.extensions);
      return { cluster: text(context.cluster), user: text(context.user), namespace: text(context.namespace) };
    }),
  };
}

/** Reads the data of other programs. Only that for credential plugins is used, but all of it must have different names. */
function readExtensions(list: unknown): ReadonlyMap<string, unknown> {
  return collect("NamedExtension", "", list, undefined, ({ extension }) => extension);
}


const text = (value: unknown): string => typeof value === "string" ? value : "";
const data = (value: unknown): Buffer => Buffer.isBuffer(value) ? value : noData;

function readExecPlugin(exec: Fields, resolve: (file: string) => string): KubernetesExecPlugin {
  const command = text(exec.command);
  const apiVersion = text(exec.apiVersion);
  const mayDefault = apiVersion === "client.authentication.k8s.io/v1beta1" || apiVersion === "client.authentication.k8s.io/v1alpha1";
  return {
    command: command.includes(path.sep) ? resolve(command) : command,
    args: (exec.args ?? []) as readonly string[],
    env: ((exec.env ?? []) as readonly (Fields | null)[]).map((variable) => ({ name: text(variable?.name), value: text(variable?.value) })),
    apiVersion,
    installHint: text(exec.installHint),
    provideClusterInfo: exec.provideClusterInfo === true,
    interactiveMode: text(exec.interactiveMode) || (mayDefault ? "IfAvailable" : ""),
  };
}

function checkVersionAndKind(content: unknown): void {
  let head: Fields;
  try {
    head = (decodeJsonValue(content, {
      kind: "struct",
      name: "",
      type: 'struct { APIVersion string "json:\\"apiVersion,omitempty\\""; Kind string "json:\\"kind,omitempty\\"" }',
      fields: { apiVersion: goString, kind: goString },
    }) ?? {}) as Fields;
  } catch (error) {
    throw new Error(`couldn't get version/kind; json parse error: ${errorMessage(error)}`, { cause: error });
  }
  const apiVersion = text(head.apiVersion);
  const kind = text(head.kind) || "Config";
  const parts = apiVersion.split("/");
  if (parts.length > 2) throw new Error(`unexpected GroupVersion string: ${apiVersion}`);
  const [group = "", version = ""] = parts.length === 2 ? parts : ["", parts[0]];
  const scheme = "in scheme \"pkg/runtime/scheme.go:111\"";
  if (group === "" && (version === "" || version === "v1") && kind === "Config") return;
  const groupVersion = group === "" ? version || "v1" : `${group}/${version || "v1"}`;
  throw new Error(`no kind ${quoteGoString(kind)} is registered for version ${quoteGoString(groupVersion)} ${scheme}`);
}

function collect<T>(listName: string, itemName: string, list: unknown, field: string | undefined, read: (item: Fields) => T): Map<string, T> {
  const result = new Map<string, T>();
  for (const entry of (list ?? []) as readonly (Fields | null)[]) {
    const name = text(entry?.name);
    // Go also prints the whole list here, with every password in it.
    if (result.has(name)) {
      const target = itemName === "" ? "map[string]runtime.Object" : `map[string]*api.${itemName}`;
      throw new Error(`error converting *[]${listName} into *${target}: duplicate name "${name}" in list`);
    }
    result.set(name, read((field === undefined ? entry : entry?.[field] as Fields | undefined) ?? {}));
  }
  return result;
}

// Selection

function getContextName(config: KubeConfig, overrides: Overrides): string {
  return overrides.context || config.currentContext;
}

function getContext(config: KubeConfig, overrides: Overrides): Context {
  const context = config.contexts.get(getContextName(config, overrides));
  if (context === undefined && overrides.context !== "") throw new Error(`context ${quoteGoString(overrides.context)} does not exist`);
  return { ...(context ?? emptyContext), ...(overrides.namespace === "" ? {} : { namespace: overrides.namespace }) };
}

/** Like the function above, for places where Go ignores a missing context. */
function findContext(config: KubeConfig, overrides: Overrides): Context {
  return config.contexts.get(getContextName(config, overrides)) ?? emptyContext;
}

function getUser(config: KubeConfig, overrides: Overrides): User {
  const user = config.users.get(findContext(config, overrides).user) ?? emptyUser;
  const { impersonation } = user;
  return {
    ...user,
    ...(overrides.token === "" ? {} : { token: overrides.token }),
    impersonation: {
      ...impersonation,
      user: overrides.impersonateUser || impersonation.user,
      groups: overrides.impersonateGroups.length > 0 ? overrides.impersonateGroups : impersonation.groups,
    },
  };
}

function getCluster(config: KubeConfig, overrides: Overrides): Cluster {
  const cluster = config.clusters.get(findContext(config, overrides).cluster) ?? emptyCluster;
  return {
    ...cluster,
    server: overrides.server || cluster.server || getDefaultServer(),
    ...(overrides.insecure || overrides.caFile !== "" ? { insecure: overrides.insecure, caFile: overrides.caFile, caData: noData } : {}),
    ...(overrides.tlsServerName !== "" || overrides.server !== "" ? { tlsServerName: overrides.tlsServerName } : {}),
  };
}

function getDefaultServer(): string {
  return process.env.KUBERNETES_MASTER || "http://localhost:8080";
}

function selectConnection(config: KubeConfig, overrides: Overrides): KubernetesConnection {
  const user = getUser(config, overrides);
  getContext(config, overrides);
  const cluster = getCluster(config, overrides);
  checkUsable(config, overrides);

  const { impersonation } = user;
  const server = cleanServerUrl(cluster.server);
  const connection: KubernetesConnection = {
    server,
    proxyUrl: cluster.proxyUrl,
    disableCompression: cluster.disableCompression,
    tls: { caFile: "", caData: noData, certFile: "", certData: noData, keyFile: "", keyData: noData, serverName: "", insecure: false },
    token: "",
    tokenFile: "",
    username: "",
    password: "",
    impersonation: impersonation.user === "" ? noImpersonation : impersonation,
  };
  // Credentials never go to a server without TLS.
  if (!isTlsServer(server)) return connection;

  const { certFile, certData, keyFile, keyData, token, tokenFile, username, password, exec, authProvider } = user;
  const execClusterConfig = cluster.extensions.get(clusterExtension);
  return {
    ...connection,
    tls: {
      caFile: cluster.caFile,
      caData: cluster.caData,
      ...(certFile === "" && certData.length === 0 ? { certFile: "", certData: noData, keyFile: "", keyData: noData } : { certFile, certData, keyFile, keyData }),
      serverName: cluster.tlsServerName,
      insecure: cluster.insecure,
    },
    token: token || (tokenFile === "" ? "" : readTokenFile(tokenFile)),
    tokenFile,
    username,
    password,
    ...(exec === undefined ? {} : { exec: { ...exec, installHint: cleanControlCharacters(exec.installHint) } }),
    ...(execClusterConfig === undefined ? {} : { execClusterConfig }),
    ...(authProvider === undefined ? {} : { authProvider }),
    userEntry: { name: findContext(config, overrides).user, file: user.file },
  };
}

function readTokenFile(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(errorMessage(error), { cause: error });
  }
}

function cleanServerUrl(server: string): string {
  try {
    const url = parseGoRequestUrl(server);
    return url.opaque === "" && url.path.length > 1 ? formatGoUrl({ ...url, rawQuery: "", fragment: "", rawFragment: "" }) : server;
  } catch {
    return server;
  }
}

function isTlsServer(server: string): boolean {
  try {
    const { scheme, host } = parseGoUrl(server);
    return scheme === "https" && host !== "";
  } catch {
    return false;
  }
}

/** Keeps text of a kubeconfig file from controlling the terminal. */
function cleanControlCharacters(value: string): string {
  return value.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S}\p{Z}\t-\r]/gu, (character) => `U+${character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}`);
}

// Checks

function checkUsable(config: KubeConfig, overrides: Overrides): void {
  const problems: string[] = [];
  const contextName = getContextName(config, overrides);
  const context = findContext(config, overrides);
  if (contextName !== "" && !config.contexts.has(contextName)) problems.push(`context was not found for specified context: ${contextName}`);
  problems.push(...describeUserProblems(context.user, getUser(config, overrides)));
  problems.push(...describeClusterProblems(context.cluster, getCluster(config, overrides)));
  if (problems.length > 0) throw new Error(`invalid configuration: ${joinProblems(problems)}`);
}

function describeUserProblems(name: string, user: User): readonly string[] {
  const problems: string[] = [];
  const { token, username, password, certFile, certData, keyFile, keyData, exec, authProvider, impersonation } = user;
  if (certFile !== "" || certData.length > 0) {
    if (certFile !== "" && certData.length > 0) problems.push(`client-cert-data and client-cert are both specified for ${name}. client-cert-data will override.`);
    if (keyFile !== "" && keyData.length > 0) problems.push(`client-key-data and client-key are both specified for ${name}; client-key-data will override`);
    if (keyFile === "" && keyData.length === 0) problems.push(`client-key-data or client-key must be specified for ${name} to use the clientCert authentication method.`);
    problems.push(...describeFileProblem("client-cert", certFile, name), ...describeFileProblem("client-key", keyFile, name));
  }
  if (exec !== undefined) {
    const suffix = `${name} to use exec authentication plugin`;
    if (authProvider !== undefined) problems.push(`authProvider cannot be provided in combination with an exec plugin for ${name}`);
    if (exec.command === "") problems.push(`command must be specified for ${suffix}`);
    if (exec.apiVersion === "") problems.push(`apiVersion must be specified for ${suffix}`);
    for (const variable of exec.env) if (variable.name === "") problems.push(`env variable name must be specified for ${suffix}`);
    if (exec.interactiveMode === "") problems.push(`interactiveMode must be specified for ${suffix}`);
    else if (!["Never", "IfAvailable", "Always"].includes(exec.interactiveMode)) problems.push(`invalid interactiveMode for ${name}: ${quoteGoString(exec.interactiveMode)}`);
  }
  if (token !== "" && (username !== "" || password !== "")) {
    problems.push(`more than one authentication method found for ${name}; found [token basicAuth], only one is allowed`);
  }
  if (impersonation.user === "" && (impersonation.uid !== "" || impersonation.groups.length > 0 || Object.keys(impersonation.extra).length > 0)) {
    problems.push(`requesting uid, groups or user-extra for ${name} without impersonating a user`);
  }
  return problems;
}

function describeClusterProblems(name: string, { proxyUrl, caFile, caData }: Cluster): readonly string[] {
  const problems: string[] = [];
  if (proxyUrl !== "") {
    try {
      parseProxyUrl(proxyUrl);
    } catch (error) {
      problems.push(`invalid 'proxy-url' ${quoteGoString(proxyUrl)} for cluster ${quoteGoString(name)}: ${errorMessage(error)}`);
    }
  }
  if (caFile !== "" && caData.length > 0) {
    problems.push(`certificate-authority-data and certificate-authority are both specified for ${name}. certificate-authority-data will override.`);
  }
  problems.push(...describeFileProblem("certificate-authority", caFile, name));
  return problems;
}

function parseProxyUrl(proxyUrl: string): void {
  let scheme: string;
  try {
    ({ scheme } = parseGoUrl(proxyUrl));
  } catch (error) {
    throw new Error(`could not parse: ${proxyUrl}`, { cause: error });
  }
  if (!["http", "https", "socks5"].includes(scheme)) throw new Error(`unsupported scheme ${quoteGoString(scheme)}, must be http, https, or socks5`);
}

function describeFileProblem(setting: string, file: string, name: string): readonly string[] {
  if (file === "") return [];
  try {
    closeSync(openSync(file, "r"));
    return [];
  } catch (error) {
    return [`unable to read ${setting} ${file} for ${name} due to ${errorMessage(error)}`];
  }
}

/** Several problems as Kubernetes prints them: each one once, in brackets. */
export function joinProblems(problems: readonly string[]): string {
  const distinct = [...new Set(problems)];
  return distinct.length === 1 ? distinct[0] ?? "" : `[${distinct.join(", ")}]`;
}

// Inside a pod

function runsInCluster(): boolean {
  if (!process.env.KUBERNETES_SERVICE_HOST || !process.env.KUBERNETES_SERVICE_PORT) return false;
  return statSync(`${serviceAccount}/token`, { throwIfNoEntry: false })?.isDirectory() === false;
}

function isDefaultConnection({ server, proxyUrl, disableCompression, impersonation }: KubernetesConnection): boolean {
  return server === getDefaultServer() && !isTlsServer(server) && proxyUrl === "" && !disableCompression && impersonation.user === "";
}

function getInClusterConnection(overrides: Overrides): KubernetesConnection {
  const host = process.env.KUBERNETES_SERVICE_HOST ?? "";
  const caFile = `${serviceAccount}/ca.crt`;
  return {
    server: overrides.server || `https://${host.includes(":") ? `[${host}]` : host}:${process.env.KUBERNETES_SERVICE_PORT}`,
    proxyUrl: "",
    disableCompression: false,
    tls: {
      caFile: overrides.caFile || (statSync(caFile, { throwIfNoEntry: false }) === undefined ? "" : caFile),
      caData: noData,
      certFile: "",
      certData: noData,
      keyFile: "",
      keyData: noData,
      serverName: "",
      insecure: false,
    },
    ...(overrides.token === "" ? { token: readTokenFile(`${serviceAccount}/token`), tokenFile: `${serviceAccount}/token` } : { token: overrides.token, tokenFile: "" }),
    username: "",
    password: "",
    impersonation: noImpersonation,
  };
}

function getInClusterNamespace(): string {
  if (process.env.POD_NAMESPACE) return process.env.POD_NAMESPACE;
  try {
    return readFileSync(`${serviceAccount}/namespace`, "utf8").trim() || "default";
  } catch {
    return "default";
  }
}
