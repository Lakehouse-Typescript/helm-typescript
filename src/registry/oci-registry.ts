import { stat } from "node:fs/promises";
import path from "node:path";
import { goChartMetadata } from "../charts/chart-metadata.js";
import { loadChart, metadataType, type ChartMetadata } from "../charts/chart.js";
import { decodeJsonValue } from "../compat/encoding/go-decode.js";
import { isMissingFile, readFile, withErrorPrefix } from "../compat/go-errors.js";
import { encodeGoJson, parseGoJson } from "../compat/encoding/go-json.js";
import { goBaseName, joinGoPath } from "../compat/go-path.js";
import {
  compareVersions, formatVersion, isStrictVersion, parseConstraint, parseStrictVersion, satisfiesConstraint, tryParseVersion,
} from "../compat/go-semver.js";
import { sortLikeGo } from "../compat/go-sort.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { formatGoUrl, parseGoUrl } from "../compat/encoding/go-url.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatHelmLog } from "../helm-log.js";
import { helmConfigHome } from "../helm-paths.js";
import {
  checkRegistryName,
  formatChartReference,
  getRegistryHost,
  parseChartReference,
  parseRegistryReference,
  type ChartReference,
} from "./oci-reference.js";
import { createContent, decodeManifest, imageIndexType, imageManifestType, OciRepository, toDescriptor, type Content } from "./oci-repository.js";
import { getCredentialServer, emptyCredential, openCredentialStore, type CredentialStore } from "./registry-credentials.js";
import { createResponseError, RegistryHttpClient } from "./registry-http.js";
import { compareUtf8 } from "../string-order.js";
import { loadTlsOptions, type TlsFileOptions } from "../network/tls-options.js";

const configType = "application/vnd.cncf.helm.config.v1+json";
const chartType = "application/vnd.cncf.helm.chart.content.v1.tar+gzip";
const provenanceType = "application/vnd.cncf.helm.chart.provenance.v1.prov";
const legacyChartType = "application/tar+gzip";
const pluginType = "application/vnd.helm.plugin.v1+json";
const pluginLayerTypes = ["application/vnd.oci.image.layer.v1.tar", "application/vnd.oci.image.layer.v1.tar+gzip"];
const annotationPrefix = "org.opencontainers.image.";
const titleAnnotation = `${annotationPrefix}title`;

export interface RegistryAuthOptions extends TlsFileOptions {
  /** The most time for one request. Without it there is no limit. */
  readonly timeoutMs?: number;
  readonly plainHttp?: boolean;
  /** The file with the credentials of registries. */
  readonly registryConfig?: string;
  readonly onMessage?: (message: string) => void;
  readonly onWarning?: (message: string) => void;
}

export interface PushOciChartOptions extends RegistryAuthOptions {
  readonly username?: string;
  readonly password?: string;
}

export interface OciRegistryOptions extends PushOciChartOptions {
  readonly version?: string;
  /** Without a version, also accept development versions. */
  readonly devel?: boolean;
}

export interface RegistryClientOptions extends PushOciChartOptions {
  /** The registry that gets the username and password. Without it, every registry gets them. */
  readonly credentialRegistry?: string;
}

export interface OciChartArtifact {
  readonly archive: Buffer;
  readonly archiveName: string;
  readonly url: string;
}

export interface OciPluginArtifact extends OciChartArtifact {
  readonly pluginName: string;
  readonly provenance?: Buffer;
}

export interface PushOciChartResult {
  readonly reference: string;
  readonly manifestDigest: string;
}

/** A client for charts and plugins in registries. It logs in to each registry once. */
export interface RegistryClient {
  /** Lists the versions of a chart, newest first. Tags that are not a version are left out. */
  readonly listVersions: (reference: string) => Promise<readonly string[]>;
  /** Finds the URL of a chart for a version, a version range, or the newest version when it is empty. */
  readonly resolve: (reference: string, version: string) => Promise<string>;
  readonly downloadChart: (url: string) => Promise<Buffer>;
  readonly downloadProvenance: (url: string) => Promise<Buffer>;
  readonly downloadPlugin: (url: string) => Promise<OciPluginArtifact>;
}

export function defaultRegistryConfigPath(): string {
  return process.env.HELM_REGISTRY_CONFIG || path.join(helmConfigHome(), "registry/config.json");
}

export async function createRegistryClient(options: RegistryClientOptions = {}): Promise<RegistryClient> {
  const { http } = await connect(options);
  const report = options.onMessage ?? (() => undefined);
  const open = (reference: Pick<ChartReference, "registry" | "repository">): OciRepository => new OciRepository(http, reference, options.plainHttp ?? false);
  const download = async (url: string, types: readonly string[]): Promise<Download> => {
    const reference = parseChartReference(url);
    parseRegistryReference(formatChartReference(reference));
    const { root, contents } = await open(reference).download(reference.tag || reference.digest, new Set(types));
    return { name: formatChartReference(reference), root, contents };
  };
  const listVersions = async (reference: string): Promise<readonly string[]> => {
    const versions = (await open(parseRegistryReference(reference.replace(/^oci:\/\//u, ""))).listTags())
      .map((tag) => tag.replaceAll("_", "+")).filter(isStrictVersion).map(parseStrictVersion);
    sortLikeGo(versions, (left, right) => compareVersions(left, right) > 0);
    return versions.map(formatVersion);
  };
  return {
    listVersions,
    resolve: (reference, version) => resolveChartUrl(reference, version, listVersions, open),
    async downloadChart(url) {
      const pulled = await download(url, [imageIndexType, imageManifestType, configType, chartType, legacyChartType]);
      const chart = findChartContent(pulled, chartType, report);
      reportPull("Pulled", pulled, report);
      return chart.data;
    },
    async downloadProvenance(url) {
      const pulled = await download(url, [imageIndexType, imageManifestType, configType, provenanceType]);
      const provenance = findChartContent(pulled, provenanceType, report);
      reportPull("Pulled", pulled, report);
      return provenance.data;
    },
    async downloadPlugin(url) {
      const pluginName = goBaseName(parseChartReference(url).repository);
      const pulled = await download(url, [imageManifestType, ...pluginLayerTypes]);
      const { archive, archiveName, provenance, provenanceName } = await findPluginContent(pulled, pluginName);
      reportPull("Pulled plugin", pulled, report, provenanceName);
      return { archive, archiveName, pluginName, ...(provenance === undefined ? {} : { provenance }), url: `oci://${pulled.name}` };
    },
  };
}

/** Finds the version of a chart in a registry that matches a version or a version range. */
export async function resolveOciChartVersion(reference: string, version: string, options: OciRegistryOptions = {}): Promise<string> {
  const { registry } = parseChartReference(reference);
  const client = await createRegistryClient({ ...options, credentialRegistry: registry });
  const url = await client.resolve(reference, version || (options.devel ? ">0.0.0-0" : ""));
  const { path: name } = parseGoUrl(url);
  return name.includes("@") ? name.slice(name.indexOf("@") + 1) : name.slice(name.lastIndexOf(":") + 1);
}

export async function downloadOciPlugin(reference: string, options: OciRegistryOptions = {}): Promise<OciPluginArtifact> {
  const { registry, tag, digest } = parseChartReference(reference);
  const client = await createRegistryClient({ ...options, credentialRegistry: registry });
  // The tag of a plugin need not be a version.
  if (!options.version && (tag !== "" || digest !== "")) return client.downloadPlugin(reference);
  return client.downloadPlugin(await client.resolve(reference, options.version || (options.devel ? ">0.0.0-0" : "")));
}

/** The name that Helm gives the archive of a chart from a registry. */
export function getOciArchiveName(url: string): string {
  const name = goBaseName(parseGoUrl(url).path);
  const colon = name.lastIndexOf(":");
  return `${name.slice(0, colon)}-${name.slice(colon + 1)}.tgz`;
}

export async function pushOciChart(chartPath: string, remote: string, options: PushOciChartOptions = {}): Promise<PushOciChartResult> {
  const { registry } = await withErrorPrefix("parsing remote", () => parseChartReference(remote));
  const { http } = await withErrorPrefix("missing registry client", () => connect({ ...options, credentialRegistry: registry }));
  const { scheme } = parseGoUrl(remote);
  if (scheme === "") throw new Error('scheme prefix missing from remote (e.g. "oci://")');
  if (scheme !== "oci") throw new Error(`scheme ${quoteGoString(scheme)} not supported`);

  const { mtime } = await getArchiveStats(chartPath);
  const { metadata } = await loadChart(chartPath, { anyApiVersion: true });
  const chart = createContent(chartType, await readFile(chartPath));
  const provenance = await readOptionalFile(`${chartPath}.prov`);
  const reference = parseChartReference(`${joinGoPath(remote.slice("oci://".length), metadata.name)}:${metadata.version}`);

  const config = createContent(configType, Buffer.from(encodeGoJson(goChartMetadata(metadata))));
  const layers = [chart, ...(provenance === undefined ? [] : [createContent(provenanceType, provenance)])]
    .sort((left, right) => compareUtf8(left.descriptor.digest, right.descriptor.digest));
  const manifest = createContent(imageManifestType, Buffer.from(encodeGoJson({
    schemaVersion: 2,
    config: config.descriptor,
    layers: layers.map(({ descriptor }) => descriptor),
    annotations: createAnnotations(metadata, mtime),
  })));
  await new OciRepository(http, reference, options.plainHttp ?? false).upload(manifest, [config, ...layers], reference.tag);

  const name = formatChartReference(reference);
  reportTransfer("Pushed", name, manifest.descriptor.digest, options.onMessage ?? (() => undefined));
  return { reference: name, manifestDigest: manifest.descriptor.digest };
}

/** Checks the credentials with the registry, and stores them. */
export async function loginOciRegistry(host: string, username: string, password: string, options: RegistryAuthOptions = {}): Promise<void> {
  if (host.includes("/")) {
    options.onWarning?.(formatHelmLog("WARN", "registry login currently only supports registry hostname, not a repository path", [
      ["host", host], ["suggested", host.slice(0, host.indexOf("/"))],
    ]));
  }
  const { http, store } = await connect({ ...options, username, password, credentialRegistry: host });
  checkRegistryName(host);
  const problem = `authenticating to ${quoteGoString(host)}`;
  if (username === "" && password === "") throw new Error(`${problem}: no username/password credential set`);
  const ping = async (): Promise<void> => {
    const response = await http.send({ url: `${options.plainHttp ? "http" : "https"}://${getRegistryHost(host)}/v2/` });
    if (response.statusCode === 404) throw new Error("not found");
    if (response.statusCode !== 200) throw createResponseError(response);
  };
  http.prefersOAuth2 = true;
  try {
    await ping();
  } catch {
    http.prefersOAuth2 = false;
    await withErrorPrefix(problem, ping);
  }
  await store.put(getCredentialServer(host), { ...emptyCredential, username, password });
  options.onMessage?.("Login Succeeded\n");
}

export async function logoutOciRegistry(host: string, options: Pick<RegistryAuthOptions, "registryConfig" | "onMessage"> = {}): Promise<void> {
  const server = getCredentialServer(host);
  const store = await openCredentialStore(options.registryConfig ?? defaultRegistryConfigPath());
  await withErrorPrefix(`failed to delete the credential for ${server}`, () => store.delete(server));
  options.onMessage?.(`Removing login credentials for ${host}\n`);
}

async function connect(options: RegistryClientOptions): Promise<{ readonly http: RegistryHttpClient; readonly store: CredentialStore }> {
  const { credentialRegistry, password = "", username = "" } = options;
  const tls = await loadTlsOptions(options);
  const store = await openCredentialStore(options.registryConfig ?? defaultRegistryConfigPath());
  const credential = { ...emptyCredential, username, password };
  const hasCredential = username !== "" && password !== "";
  const http = new RegistryHttpClient({
    tls,
    timeoutMs: options.timeoutMs,
    async findCredential(host) {
      if (hasCredential && (credentialRegistry === undefined || host === getRegistryHost(credentialRegistry))) return credential;
      return store.get(getCredentialServer(host));
    },
  });
  return { http, store };
}

async function resolveChartUrl(
  text: string,
  requestedVersion: string,
  listVersions: RegistryClient["listVersions"],
  open: (reference: ChartReference) => OciRepository,
): Promise<string> {
  let url: ReturnType<typeof parseGoUrl>;
  try {
    url = parseGoUrl(text);
  } catch (error) {
    throw new Error(`invalid chart URL format: ${text}`, { cause: error });
  }
  const reference = parseChartReference(`${url.host}${url.path}`);
  const { digest, repository, tag } = reference;
  const version = requestedVersion || tag;
  if (tag !== "" && tag !== version) throw new Error(`chart reference and version mismatch: ${version} is not ${tag}`);
  const createUrl = (path: string): string => formatGoUrl({ ...url, path, rawPath: "" });

  if (digest !== "") {
    if (version === "") return formatGoUrl(url);
    // Helm uses the digest when it cannot check the version.
    const found = await open(reference).resolve(version).catch(() => undefined);
    if (found !== undefined && found.digest !== digest) throw new Error(`chart reference digest mismatch: ${found.digest} is not ${digest}`);
    return createUrl(`${repository}@${digest}`);
  }
  if (tryParseVersion(version)) return createUrl(`${repository}:${version}`);
  const versions = await listVersions(text);
  if (versions.length === 0) throw new Error(`unable to locate any tags in provided repository: ${text}`);
  return createUrl(`${repository}:${findMatchingVersion(versions, version)}`);
}

function findMatchingVersion(versions: readonly string[], version: string): string {
  if (versions.includes(version)) return version;
  const constraint = parseConstraint(version || "*");
  const match = versions.find((candidate) => {
    const parsed = tryParseVersion(candidate);
    return parsed !== undefined && satisfiesConstraint(parsed, constraint);
  });
  if (match === undefined) throw new Error(`could not locate a version matching provided version string ${version}`);
  return match;
}

interface Download {
  /** The reference as Helm shows it. */
  readonly name: string;
  readonly root: Content;
  readonly contents: readonly Content[];
}

/** Finds the chart or the provenance file in what was downloaded, after the checks that Helm does. */
function findChartContent({ contents, root }: Download, wantedType: string, report: (message: string) => void): Content {
  const minimum = 2;
  if (contents.length < minimum) {
    throw new Error(`manifest does not contain minimum number of descriptors (${minimum}), descriptors found: ${contents.length}`);
  }
  const findContent = (...types: readonly string[]): Content | undefined => contents.filter(({ descriptor }) => types.includes(descriptor.mediaType)).at(-1);
  if (findContent(legacyChartType)) report(`Warning: chart media type ${legacyChartType} is deprecated\n`);
  const config = findContent(configType);
  if (!config) throw new Error(`could not load config with mediatype ${configType}`);
  const content = findContent(wantedType, ...(wantedType === chartType ? [legacyChartType] : []));
  if (!content) throw new Error(`manifest does not contain a layer with mediatype ${wantedType}`);
  if (!contents.includes(root)) throw new Error(`unable to retrieve blob with digest ${root.descriptor.digest}: ${describeMissingContent(root)}`);
  decodeJsonValue(parseGoJson(config.data.toString()), metadataType);
  return content;
}

async function findPluginContent({ contents, root }: Download, pluginName: string): Promise<{
  readonly archive: Buffer;
  readonly archiveName: string;
  readonly provenance?: Buffer;
  readonly provenanceName?: string;
}> {
  if (!contents.includes(root)) throw new Error(`unable to retrieve manifest: ${describeMissingContent(root)}`);
  const { artifactType = "", config, layers = [] } = await withErrorPrefix("unable to parse manifest", () => decodeManifest(root.data));
  if (artifactType !== "" && artifactType !== pluginType) throw new Error(`expected artifact type ${pluginType}, got ${artifactType}`);
  if (artifactType === "" && config?.mediaType !== pluginType) {
    throw new Error(`expected config media type ${pluginType} for legacy compatibility, got ${config?.mediaType ?? ""}`);
  }
  const findLayer = (suffix: string, description: string): { readonly title: string; readonly data: Buffer } | undefined => {
    const layer = layers.find((candidate) => {
      const title = candidate?.annotations?.[titleAnnotation] ?? "";
      return title.startsWith(`${pluginName}-`) && title.endsWith(suffix);
    });
    if (!layer) return undefined;
    const descriptor = toDescriptor(layer);
    const content = contents.find(({ descriptor: { digest, mediaType } }) => digest === descriptor.digest && mediaType === descriptor.mediaType);
    if (!content) throw new Error(`unable to retrieve ${description} data with digest ${descriptor.digest}: ${describeMissingContent({ descriptor })}`);
    return { title: descriptor.annotations?.[titleAnnotation] ?? "", data: content.data };
  };
  const archive = findLayer(".tgz", "plugin");
  if (!archive) throw new Error(`required layer matching pattern ${pluginName}-VERSION.tgz not found in manifest`);
  const provenance = findLayer(".tgz.prov", "provenance");
  return {
    archive: archive.data,
    archiveName: archive.title,
    ...(provenance === undefined ? {} : { provenance: provenance.data, provenanceName: provenance.title }),
  };
}

function describeMissingContent({ descriptor: { digest, mediaType } }: Pick<Content, "descriptor">): string {
  return `${digest}: ${mediaType}: not found`;
}

function reportPull(action: string, { name, root }: Download, report: (message: string) => void, provenanceName?: string): void {
  reportTransfer(action, name, root.descriptor.digest, report, provenanceName);
}

function reportTransfer(action: string, name: string, digest: string, report: (message: string) => void, provenanceName?: string): void {
  report(`${action}: ${name}\nDigest: ${digest}\n${provenanceName === undefined ? "" : `Provenance: ${provenanceName}\n`}`);
  if (!name.includes("_")) return;
  report(`${name} contains an underscore.

OCI artifact references (e.g. tags) do not support the plus sign (+). To support
storing semantic versions, Helm adopts the convention of changing plus (+) to
an underscore (_) in chart version tags when pushing to a registry and back to
a plus (+) when pulling from a registry.
`);
}

async function getArchiveStats(chartPath: string): Promise<{ readonly mtime: Date }> {
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(chartPath);
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`${chartPath}: no such file`, { cause: error });
    throw error;
  }
  if (stats.isDirectory()) throw new Error("cannot push directory, must provide chart archive (.tgz)");
  return stats;
}

async function readOptionalFile(filePath: string): Promise<Buffer | undefined> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

/** Describes a chart with the standard annotations of images. The chart's own annotations win, except for its name and version. */
function createAnnotations(metadata: ChartMetadata, modifiedAt: Date): Record<string, string> {
  const authors = (metadata.maintainers ?? []).map(({ name = "", email = "" }) => `${name}${email === "" ? "" : ` (${email})`}`).join(", ");
  const wholeSeconds = new Date(Math.floor(modifiedAt.getTime() / 1000) * 1000);
  const fixed = { title: metadata.name, version: metadata.version };
  const described = {
    description: metadata.description,
    url: metadata.home,
    created: formatGoLocalTime(wholeSeconds),
    source: metadata.sources?.[0],
    authors,
  };
  const withPrefix = (fields: Readonly<Record<string, string | undefined>>): (readonly [string, string])[] =>
    Object.entries(fields).flatMap(([name, value]) => value === undefined || value.trim() === "" ? [] : [[`${annotationPrefix}${name}`, value]]);
  const annotations = new Map([...withPrefix(described), ...Object.entries(metadata.annotations ?? {}), ...withPrefix(fixed)]);
  return Object.fromEntries([...annotations].sort(([left], [right]) => compareUtf8(left, right)));
}
