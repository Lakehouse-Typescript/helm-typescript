import path from "node:path";
import type { ChartDependency, ChartFile, ChartMetadata } from "./chart.js";
import { compileFileGlob } from "../compat/go-match.js";
import { quoteGoString } from "../compat/go-quote.js";
import { encodeTemplateYaml } from "../compat/encoding/go-serialize.js";
import { bytesToGoString } from "../compat/go-string.js";
import {
  anyType, bytesType, getEntry, GoStruct, isMap, setEntry, stringListType, stringMapType, stringType, toInt, typeOf, viewAs, withType,
  type GoFunction, type GoMap, type GoType,
} from "../compat/go-values.js";
import { HELM_VERSION_INFO } from "../helm-build-info.js";
import type { KubeVersion } from "../kubernetes/kube-version.js";
import { defineMethod } from "../templates/template-function.js";

/* The objects that the templates of a chart can use: .Values, .Chart, .Release, .Files and .Capabilities. */

const defaultApiVersions = [
  "v1",
  "admissionregistration.k8s.io/v1",
  "admissionregistration.k8s.io/v1alpha1",
  "admissionregistration.k8s.io/v1beta1",
  "internal.apiserver.k8s.io/v1alpha1",
  "apps/v1",
  "apps/v1beta1",
  "apps/v1beta2",
  "authentication.k8s.io/v1",
  "authentication.k8s.io/v1alpha1",
  "authentication.k8s.io/v1beta1",
  "authorization.k8s.io/v1",
  "authorization.k8s.io/v1beta1",
  "autoscaling/v1",
  "autoscaling/v2",
  "batch/v1",
  "batch/v1beta1",
  "certificates.k8s.io/v1",
  "certificates.k8s.io/v1beta1",
  "certificates.k8s.io/v1alpha1",
  "coordination.k8s.io/v1alpha2",
  "coordination.k8s.io/v1beta1",
  "coordination.k8s.io/v1",
  "discovery.k8s.io/v1",
  "discovery.k8s.io/v1beta1",
  "events.k8s.io/v1",
  "events.k8s.io/v1beta1",
  "extensions/v1beta1",
  "flowcontrol.apiserver.k8s.io/v1",
  "flowcontrol.apiserver.k8s.io/v1beta1",
  "flowcontrol.apiserver.k8s.io/v1beta2",
  "flowcontrol.apiserver.k8s.io/v1beta3",
  "lifecycle.k8s.io/v1alpha1",
  "networking.k8s.io/v1",
  "networking.k8s.io/v1beta1",
  "node.k8s.io/v1",
  "node.k8s.io/v1alpha1",
  "node.k8s.io/v1beta1",
  "policy/v1",
  "policy/v1beta1",
  "rbac.authorization.k8s.io/v1",
  "rbac.authorization.k8s.io/v1beta1",
  "rbac.authorization.k8s.io/v1alpha1",
  "resource.k8s.io/v1",
  "resource.k8s.io/v1beta2",
  "resource.k8s.io/v1beta1",
  "resource.k8s.io/v1alpha3",
  "scheduling.k8s.io/v1alpha3",
  "scheduling.k8s.io/v1beta1",
  "scheduling.k8s.io/v1",
  "storage.k8s.io/v1beta1",
  "storage.k8s.io/v1",
  "storage.k8s.io/v1alpha1",
  "storagemigration.k8s.io/v1",
  "storagemigration.k8s.io/v1beta1",
  "apiextensions.k8s.io/v1beta1",
  "apiextensions.k8s.io/v1",
];

const kubeVersionMethods: Record<string, GoFunction> = {
  String: defineMethod([], ({ fields }: GoStruct) => getComparableText(fields)),
  GitVersion: defineMethod([], ({ fields }: GoStruct) => fields.Version),
};

function getComparableText(fields: GoStruct["fields"]): unknown {
  return fields.normalizedVersion === "" ? fields.Version : fields.normalizedVersion;
}

const kubeVersionType: GoType = {
  name: "common.KubeVersion",
  kind: "struct",
  fields: ["Version", "normalizedVersion", "Major", "Minor"].map((name) => ({ name, type: stringType })),
  methods: kubeVersionMethods,
  toOutput: ({ fields }: GoStruct) => String(getComparableText(fields)),
};

const versionSetType: GoType = {
  name: "common.VersionSet",
  kind: "slice",
  element: stringType,
  underlying: stringListType.name,
  methods: { Has: defineMethod(["string"], (versions: readonly string[], version) => versions.includes(version)) },
};

const buildInfoType = {
  name: "version.BuildInfo",
  kind: "struct",
  fields: [
    { name: "Version", type: stringType, json: "version", omitEmpty: true },
    { name: "GitCommit", type: stringType, json: "git_commit", omitEmpty: true },
    { name: "GitTreeState", type: stringType, json: "git_tree_state", omitEmpty: true },
    { name: "GoVersion", type: stringType, json: "go_version", omitEmpty: true },
    { name: "KubeClientVersion", type: stringType, json: "kube_client_version" },
  ],
} satisfies GoType;

/** Our own version for "version --template". The fields after those of Helm tell more about helm-typescript. */
const toolInfoType: GoType = {
  ...buildInfoType,
  fields: [...buildInfoType.fields, { name: "HelmVersion", type: stringType, json: "helm_version" }, { name: "NodeVersion", type: stringType, json: "node_version" }],
};

const capabilitiesType: GoType = {
  name: "*common.Capabilities",
  kind: "ptr",
  fields: [{ name: "KubeVersion", type: kubeVersionType }, { name: "APIVersions", type: versionSetType }, { name: "HelmVersion", type: buildInfoType }],
};

export function createToolInfo(info: Readonly<Record<keyof typeof HELM_VERSION_INFO | "HelmVersion" | "NodeVersion", string>>): GoStruct {
  return new GoStruct(toolInfoType, info);
}

export interface CapabilitiesOptions {
  readonly kubeVersion: KubeVersion;
  /** The versions of a cluster, instead of those that Helm knows. */
  readonly serverVersions?: readonly string[];
  readonly additionalVersions?: readonly string[];
}

export function createCapabilities({ kubeVersion, serverVersions = defaultApiVersions, additionalVersions = [] }: CapabilitiesOptions): GoStruct {
  const { version, normalizedVersion = "", major, minor } = kubeVersion;
  return new GoStruct(capabilitiesType, {
    KubeVersion: new GoStruct(kubeVersionType, { Version: version, normalizedVersion, Major: major, Minor: minor }),
    APIVersions: withType([...serverVersions, ...additionalVersions], versionSetType),
    HelmVersion: new GoStruct(buildInfoType, HELM_VERSION_INFO),
  });
}

export interface ReleaseContext {
  readonly name: string;
  readonly namespace: string;
  readonly revision: number;
  readonly isInstall: boolean;
  readonly isUpgrade: boolean;
  readonly service: string;
}

export function createRelease({ name, namespace, revision, isInstall, isUpgrade, service }: ReleaseContext): GoMap {
  return { Name: name, Namespace: namespace, IsUpgrade: isUpgrade, IsInstall: isInstall, Revision: toInt(revision), Service: service };
}

export function createChartMetadata(metadata: ChartMetadata, isRoot: boolean): GoMap {
  const annotations: GoMap = {};
  for (const [name, value] of Object.entries(metadata.annotations ?? {})) setEntry(annotations, name, value);
  return {
    Name: metadata.name,
    Home: metadata.home ?? "",
    Sources: [...metadata.sources ?? []],
    Version: metadata.version,
    Description: metadata.description ?? "",
    Keywords: [...metadata.keywords ?? []],
    Maintainers: (metadata.maintainers ?? []).map(({ name = "", email = "", url = "" }) => ({ Name: name, Email: email, URL: url })),
    Icon: metadata.icon ?? "",
    APIVersion: metadata.apiVersion,
    Condition: metadata.condition ?? "",
    Tags: metadata.tags ?? "",
    AppVersion: metadata.appVersion ?? "",
    Deprecated: metadata.deprecated ?? false,
    Annotations: withType(annotations, metadata.annotations ? stringMapType : { ...stringMapType, isNil: true }),
    KubeVersion: metadata.kubeVersion ?? "",
    Dependencies: (metadata.dependencies ?? []).map(createDependency),
    Type: metadata.type ?? "",
    IsRoot: isRoot,
  };
}

function createDependency(dependency: ChartDependency): GoMap {
  return {
    Name: dependency.name,
    Version: dependency.version ?? "",
    Repository: dependency.repository ?? "",
    Condition: dependency.condition ?? "",
    Tags: [...dependency.tags ?? []],
    Enabled: dependency.enabled ?? false,
    ImportValues: [...dependency["import-values"] ?? []],
    Alias: dependency.alias ?? "",
  };
}

const fileMethods: Record<string, GoFunction> = {};
const filesType: GoType = { name: "engine.files", kind: "map", element: bytesType, methods: fileMethods };

/** Creates the value for .Files, which also is a map from the names of files to their bytes. */
export function createFiles(files: Iterable<readonly [name: string, data: Uint8Array]>): GoMap {
  const map: GoMap = {};
  for (const [name, data] of files) setEntry(map, name, data);
  return withType(map, filesType);
}

export function listFiles(files: readonly ChartFile[]): (readonly [string, Buffer])[] {
  return files.map(({ name, data }) => [name, data]);
}

type FileMap = Record<string, Uint8Array>;

const readFile = (files: FileMap, name: string): Uint8Array => getEntry(files, name) as Uint8Array | undefined ?? Buffer.alloc(0);

/** Writes the files as a YAML map from their base names, or nothing if that is impossible. */
function writeFiles(files: FileMap, convert: (data: Buffer) => string): string {
  const result: GoMap = {};
  for (const name of Object.keys(files)) setEntry(result, path.posix.basename(name), convert(Buffer.from(files[name] ?? [])));
  try {
    return encodeTemplateYaml(result);
  } catch {
    return "";
  }
}

Object.assign(fileMethods, {
  Get: defineMethod(["string"], (files: FileMap, name) => bytesToGoString(Buffer.from(readFile(files, name)))),
  GetBytes: defineMethod(["string"], readFile),
  Glob: defineMethod(["string"], (files: FileMap, pattern) => {
    const glob = compileFileGlob(pattern);
    return createFiles(Object.entries(files).filter(([name]) => glob.test(name)));
  }),
  AsConfig: defineMethod([], (files: FileMap) => writeFiles(files, bytesToGoString)),
  AsSecrets: defineMethod([], (files: FileMap) => writeFiles(files, (data) => data.toString("base64"))),
  Lines: defineMethod(["string"], (files: FileMap, name) => {
    const text = bytesToGoString(Buffer.from(readFile(files, name)));
    return withType(text === "" ? [] : text.replace(/\n$/u, "").split("\n"), stringListType);
  }),
});

const valuesMethods: Record<string, GoFunction> = {};
const valuesType: GoType = { name: "common.Values", kind: "map", element: anyType, underlying: "map[string]interface {}", methods: valuesMethods };

/** Shows a map as the .Values of a chart. The parent chart still sees it as a plain map. */
export function createValues(values: GoMap): GoMap {
  return viewAs(values, valuesType);
}

const isTable = (value: unknown): value is GoMap => isMap(value) && ["map[string]interface {}", valuesType.name].includes(typeOf(value)?.name ?? "");

function findTable(values: GoMap, tablePath: string): GoMap {
  let table = values;
  for (const name of tablePath.split(".")) {
    const next = getEntry(table, name);
    if (!isTable(next)) throw new Error(`${quoteGoString(name)} is not a table`);
    table = next;
  }
  return table;
}

function findValue(values: GoMap, valuePath: string): unknown {
  if (valuePath === "") throw new Error("YAML path cannot be empty");
  const separator = valuePath.lastIndexOf(".");
  const name = valuePath.slice(separator + 1);
  const problem = `${quoteGoString(name)} is not a value`;
  let table = values;
  if (separator >= 0) {
    try {
      table = findTable(values, valuePath.slice(0, separator));
    } catch (error) {
      throw new Error(problem, { cause: error });
    }
  }
  const value = getEntry(table, name);
  if (value === undefined || isTable(value)) throw new Error(problem);
  return value;
}

Object.assign(valuesMethods, {
  YAML: defineMethod([], (values: GoMap) => `${encodeTemplateYaml(values)}\n`),
  AsMap: defineMethod([], (values: GoMap) => Object.keys(values).length === 0 ? {} : values),
  Table: defineMethod(["string"], (values: GoMap, tablePath) => createValues(findTable(values, tablePath))),
  PathValue: defineMethod(["string"], findValue),
});
