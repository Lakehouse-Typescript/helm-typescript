import { isRecord } from "./record.js";
import { satisfiesHelmVersion, validHelmConstraint } from "./helm-constraints.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { STATUS_CODES, type IncomingHttpHeaders } from "node:http";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { MAX_CHART_BYTES } from "./chart.js";
import { loadChart, type ChartMetadata } from "./chart.js";
import { sanitizeGoUnicode17 } from "./go-unicode.js";
import { compareUtf8 } from "./string-order.js";
import { helmConfigHome } from "./helm-paths.js";
import { requestBounded } from "./http-request.js";

const HELM_CONFIG_BASENAME = "registry/config.json";
const MAX_REGISTRY_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REGISTRY_REDIRECTS = 10;
const MAX_MANIFEST_DEPTH = 8;
const CONFIG_MEDIA_TYPE = "application/vnd.cncf.helm.config.v1+json";
const CHART_MEDIA_TYPE = "application/vnd.cncf.helm.chart.content.v1.tar+gzip";
const PROVENANCE_MEDIA_TYPE = "application/vnd.cncf.helm.chart.provenance.v1.prov";
const PLUGIN_ARTIFACT_TYPE = "application/vnd.helm.plugin.v1+json";
const LEGACY_CHART_MEDIA_TYPE = "application/tar+gzip";
const REGISTRY_UNDERSCORE_MESSAGE = "\nOCI artifact references (e.g. tags) do not support the plus sign (+). To support\nstoring semantic versions, Helm adopts the convention of changing plus (+) to\nan underscore (_) in chart version tags when pushing to a registry and back to\na plus (+) when pulling from a registry.";
const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";
const MANIFEST_ACCEPT = [OCI_MANIFEST_MEDIA_TYPE, OCI_INDEX_MEDIA_TYPE].join(", ");
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REDIRECT_STATUSES_WITHOUT_BODY = new Set([301, 302, 303]);

export interface OciRegistryOptions {
  readonly version?: string;
  readonly devel?: boolean;
  readonly timeoutMs?: number;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly onMessage?: (message: string) => void;
}

export interface OciChartArtifact {
  readonly archive: Buffer;
  readonly archiveName: string;
  readonly url: string;
}

export interface OciProvenanceArtifact {
  readonly provenance: Buffer;
  readonly digest: string;
}

export interface OciPluginArtifact {
  readonly archive: Buffer;
  readonly archiveName: string;
  readonly pluginName: string;
  readonly provenance?: Buffer;
  readonly url: string;
}

export interface PushOciChartOptions {
  readonly timeoutMs?: number;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly onMessage?: (message: string) => void;
}

export interface PushOciChartResult {
  readonly reference: string;
  readonly manifestDigest: string;
}

export interface RegistryAuthOptions {
  readonly timeoutMs?: number;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly onMessage?: (message: string) => void;
}

interface ParsedReference {
  readonly registry: string;
  readonly repository: string;
  readonly tag?: string;
  readonly digest?: string;
}

interface ResolvedReference {
  readonly registry: string;
  readonly repository: string;
  readonly reference: string;
  readonly archiveReference: string;
  readonly url: string;
  readonly protocol: "http:" | "https:";
}

interface Descriptor {
  readonly mediaType?: string;
  readonly digest?: string;
  readonly size?: number;
  readonly [key: string]: unknown;
}

interface RegistryResponse {
  readonly statusCode: number;
  readonly statusMessage: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  readonly requestUrl: string;
}

interface RegistryCredential {
  readonly username?: string;
  readonly password?: string;
  readonly refreshToken?: string;
  readonly accessToken?: string;
}

interface RegistryConfig {
  readonly auths?: Record<string, RegistryAuthEntry>;
  readonly credHelpers?: Record<string, string>;
  readonly credsStore?: string;
}

interface RegistryAuthEntry {
  readonly auth?: string;
  readonly username?: string;
  readonly password?: string;
  readonly identitytoken?: string;
  readonly registrytoken?: string;
}

interface ManifestPullResult {
  readonly manifestDigest: string;
  readonly configData?: Buffer;
  readonly chartData?: Buffer;
  readonly provenanceData?: Buffer;
}

interface PushDescriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
}

interface PushLayer extends PushDescriptor {
  readonly data: Buffer;
}

export function defaultRegistryConfigPath(): string {
  if (process.env.HELM_REGISTRY_CONFIG) return process.env.HELM_REGISTRY_CONFIG;
  return path.join(helmConfigHome(), HELM_CONFIG_BASENAME);
}

export async function downloadOciChart(reference: string, options: OciRegistryOptions = {}): Promise<OciChartArtifact> {
  const client = await createRegistryClient(reference, options);
  const resolved = await resolveReference(client, reference, options);
  const pulled = await client.pull(resolved, { withChart: true, withProvenance: false });
  parseChartMetadata(pulled.configData);
  const archiveName = archiveNameForReference(resolved.repository, resolved.archiveReference);
  const normalizedDisplayedReference = displayReference(resolved);
  printPullSummary(options.onMessage, normalizedDisplayedReference, pulled.manifestDigest);
  return {
    archive: requiredData(pulled.chartData, `manifest does not contain a layer with mediatype ${CHART_MEDIA_TYPE}`),
    archiveName,
    url: `oci://${normalizedDisplayedReference}`,
  };
}

export async function resolveOciChartVersion(reference: string, version: string, options: OciRegistryOptions = {}): Promise<string> {
  const client = await createRegistryClient(reference, options);
  const resolved = await resolveReference(client, reference, { ...options, version });
  return resolved.archiveReference;
}

export async function downloadOciProvenance(reference: string, options: OciRegistryOptions = {}): Promise<OciProvenanceArtifact> {
  const client = await createRegistryClient(reference, options);
  const { version: _version, devel: _devel, ...provenanceOptions } = options;
  const resolved = await resolveReference(client, reference, provenanceOptions);
  const pulled = await client.pull(resolved, { withChart: false, withProvenance: true });
  printPullSummary(options.onMessage, displayReference(resolved), pulled.manifestDigest);
  return {
    provenance: requiredData(pulled.provenanceData, `manifest does not contain a layer with mediatype ${PROVENANCE_MEDIA_TYPE}`),
    digest: pulled.manifestDigest,
  };
}

export async function downloadOciPlugin(reference: string, options: OciRegistryOptions = {}): Promise<OciPluginArtifact> {
  const client = await createRegistryClient(reference, options);
  const resolved = await resolveReference(client, reference, options);
  const pluginName = parseOciReference(reference).repository.split("/").at(-1) ?? "";
  if (pluginName === "") throw new Error(`invalid OCI reference ${JSON.stringify(reference)}: plugin name is missing`);
  const pulled = await client.pullPlugin(resolved, pluginName);
  printPullSummary(options.onMessage, displayReference(resolved), pulled.manifestDigest);
  if (pulled.provenance !== undefined) options.onMessage?.(`Provenance: ${path.posix.basename(pulled.archiveName)}.prov\n`);
  return {
    archive: pulled.archive,
    archiveName: pulled.archiveName,
    pluginName,
    ...(pulled.provenance === undefined ? {} : { provenance: pulled.provenance }),
    url: `oci://${displayReference(resolved)}`,
  };
}

export async function pushOciChart(chartPath: string, remote: string, options: PushOciChartOptions = {}): Promise<PushOciChartResult> {
  let archiveStats;
  try {
    archiveStats = await stat(chartPath);
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`${chartPath}: no such file`, { cause: error });
    throw error;
  }
  if (archiveStats.isDirectory()) throw new Error("cannot push directory, must provide chart archive (.tgz)");

  const archive = await readFile(chartPath);
  const chart = await loadChart(chartPath);
  const metadata = sanitizePushMetadata(chart.metadata);
  const version = metadata.version;
  const normalizedVersion = normalizeVersionTag(version);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u.test(normalizedVersion)) {
    throw new Error(`invalid chart version ${JSON.stringify(version)} for an OCI tag`);
  }

  const parsedRemote = parseOciRemote(remote);
  const repository = path.posix.join(parsedRemote.repository, metadata.name);
  if (!isValidOciRepository(repository)) throw new Error(`invalid OCI repository ${JSON.stringify(repository)}`);
  const reference = `oci://${parsedRemote.registry}/${repository}:${normalizedVersion}`;
  const parsedReference = parseOciReference(reference);
  const client = await createRegistryClient(reference, options);
  let provenance: Buffer | undefined;
  try {
    provenance = await readFile(`${chartPath}.prov`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const resolved: ResolvedReference = {
    registry: parsedReference.registry,
    repository: parsedReference.repository,
    reference: parsedReference.tag ?? normalizedVersion,
    archiveReference: version,
    url: reference,
    protocol: options.plainHttp ? "http:" : "https:",
  };
  const result = await client.push(resolved, archive, metadata, provenance, archiveStats.mtime);
  const displayedReference = displayReference(resolved);
  options.onMessage?.(`Pushed: ${displayedReference}\n`);
  options.onMessage?.(`Digest: ${result.manifestDigest}\n`);
  if ((parsedReference.tag ?? normalizedVersion).includes("_")) {
    options.onMessage?.(`${displayedReference} contains an underscore.\n`);
    options.onMessage?.(`${REGISTRY_UNDERSCORE_MESSAGE}\n`);
  }
  return { reference: displayedReference, manifestDigest: result.manifestDigest };
}

export async function loginOciRegistry(
  host: string,
  username: string,
  password: string,
  options: RegistryAuthOptions = {},
): Promise<void> {
  if (username === "" && password === "") throw new Error("authenticating requires a username or password");
  const registry = parseRegistryHost(host);
  const reference = `oci://${registry}/_registry_login`;
  const client = await createRegistryClient(reference, { ...options, username, password }, { username, password });
  await client.pingRegistry();
  await storeRegistryCredential(options.registryConfig ?? defaultRegistryConfigPath(), registry, username, password);
  options.onMessage?.("Login Succeeded\n");
}

export async function logoutOciRegistry(
  host: string,
  options: Pick<RegistryAuthOptions, "registryConfig" | "onMessage"> = {},
): Promise<void> {
  const registry = parseRegistryHost(host);
  const configPath = options.registryConfig ?? defaultRegistryConfigPath();
  const document = await loadRegistryConfigDocument(configPath);
  const config = registryConfigFromDocument(document);
  const helper = await configuredCredentialHelper(config, registry);
  if (helper.name) {
    await runCredentialHelperAction(helper.name, "erase", helperServerAddress(registry));
  } else {
    const auths = { ...(isRecord(document.auths) ? document.auths : {}) };
    const key = registryStorageKey(registry);
    if (!Object.hasOwn(auths, key)) {
      options.onMessage?.(`Removing login credentials for ${host}\n`);
      return;
    }
    delete auths[key];
    document.auths = auths;
    await writeRegistryConfigDocument(configPath, document);
  }
  options.onMessage?.(`Removing login credentials for ${host}\n`);
}

class OciRegistryClient {
  readonly registry: string;
  readonly repository: string;
  readonly protocol: "http:" | "https:";
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxLayerBytes: number;
  readonly tlsOptions: { ca?: Buffer; cert?: Buffer; key?: Buffer; rejectUnauthorized: boolean };
  readonly credential: RegistryCredential | undefined;
  readonly credentialStores: readonly RegistryConfig[];
  readonly onMessage: ((message: string) => void) | undefined;
  readonly tokenCache = new Map<string, string>();
  private readonly authorizationCache = new Map<string, string>();
  credentialResult: Promise<RegistryCredential | undefined> | undefined;

  constructor(
    reference: ParsedReference,
    options: OciRegistryOptions,
    credential: RegistryCredential | undefined,
    credentialStores: readonly RegistryConfig[],
    tlsOptions: { ca?: Buffer; cert?: Buffer; key?: Buffer; rejectUnauthorized: boolean },
    onMessage: ((message: string) => void) | undefined,
  ) {
    this.registry = reference.registry;
    this.repository = reference.repository;
    this.protocol = options.plainHttp ? "http:" : "https:";
    const registryHost = this.registry === "docker.io" ? "registry-1.docker.io" : this.registry;
    this.origin = `${this.protocol}//${registryHost}`;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxLayerBytes = MAX_CHART_BYTES;
    this.tlsOptions = tlsOptions;
    this.credential = credential;
    this.credentialStores = credentialStores;
    this.onMessage = onMessage;
  }

  async tags(): Promise<readonly string[]> {
    const firstUrl = new URL(`/v2/${this.repository}/tags/list?n=1000`, this.origin).toString();
    const seenUrls = new Set<string>();
    const tags = new Set<string>();
    let nextUrl: string | undefined = firstUrl;
    for (let page = 0; nextUrl !== undefined; page += 1) {
      if (page >= 100) throw new Error("registry tag listing exceeded 100 pages");
      if (seenUrls.has(nextUrl)) throw new Error("registry tag listing contains a pagination loop");
      seenUrls.add(nextUrl);
      const response = await this.get(nextUrl, { accept: "application/json" }, MAX_REGISTRY_RESPONSE_BYTES);
      const document = parseJsonResponse(response.body, `tag list for ${this.repository}`);
      if (typeof document.name === "string" && document.name !== this.repository) {
        throw new Error(`registry returned tags for ${JSON.stringify(document.name)} while requesting ${JSON.stringify(this.repository)}`);
      }
      if (Array.isArray(document.tags)) {
        for (const tag of document.tags) if (typeof tag === "string") tags.add(tag);
      }
      const link = response.headers.link;
      const next = findNextLink(link);
      if (next === undefined) nextUrl = undefined;
      else {
        const nextPage = new URL(next, nextUrl);
        if (nextPage.origin !== this.origin) throw new Error(`registry tag pagination changed origin to ${nextPage.origin}`);
        nextUrl = nextPage.toString();
      }
    }
    return [...tags];
  }

  async pull(reference: ResolvedReference, options: { readonly withChart: boolean; readonly withProvenance: boolean }): Promise<ManifestPullResult> {
    const accept = MANIFEST_ACCEPT;
    const root = await this.fetchManifest(reference.reference, isDigest(reference.reference) ? { digest: reference.reference } : undefined, accept);
    const collected: Descriptor[] = [];
    const visitedManifests = new Set<string>();
    const visitManifest = async (data: Buffer, digest: string, depth: number): Promise<void> => {
      if (depth > MAX_MANIFEST_DEPTH) throw new Error(`OCI manifest nesting exceeds ${MAX_MANIFEST_DEPTH} levels`);
      if (visitedManifests.has(digest)) return;
      visitedManifests.add(digest);
      const manifest = parseJsonResponse(data, `manifest ${digest}`);
      if (manifest.schemaVersion !== 2) throw new Error(`unsupported OCI manifest schema version ${JSON.stringify(manifest.schemaVersion)}`);
      const mediaType = typeof manifest.mediaType === "string" ? manifest.mediaType : "";
      if (mediaType === OCI_INDEX_MEDIA_TYPE) {
        if (!Array.isArray(manifest.manifests)) throw new Error("OCI image index does not contain a manifest list");
        for (const descriptor of manifest.manifests) {
          if (!isRecord(descriptor) || typeof descriptor.digest !== "string") continue;
          if (![OCI_MANIFEST_MEDIA_TYPE, OCI_INDEX_MEDIA_TYPE].includes(String(descriptor.mediaType))) continue;
          const child = await this.fetchManifest(descriptor.digest, descriptor, accept);
          await visitManifest(child.body, child.digest, depth + 1);
        }
        return;
      }
      if (mediaType !== "" && mediaType !== OCI_MANIFEST_MEDIA_TYPE) {
        throw new Error(`unsupported OCI manifest media type ${JSON.stringify(mediaType)}`);
      }
      if (!isRecord(manifest.config) || typeof manifest.config.digest !== "string") throw new Error("OCI manifest does not contain a config descriptor");
      collected.push(manifest.config as Descriptor);
      if (!Array.isArray(manifest.layers)) throw new Error("OCI manifest does not contain a layers list");
      for (const descriptor of manifest.layers) {
        if (!isRecord(descriptor) || typeof descriptor.digest !== "string") continue;
        if ([CHART_MEDIA_TYPE, LEGACY_CHART_MEDIA_TYPE, PROVENANCE_MEDIA_TYPE].includes(String(descriptor.mediaType))) {
          collected.push(descriptor as Descriptor);
        }
      }
    };
    await visitManifest(root.body, root.digest, 0);

    let configData: Buffer | undefined;
    let chartData: Buffer | undefined;
    let provenanceData: Buffer | undefined;
    for (const descriptor of collected) {
      if (descriptor.mediaType === CONFIG_MEDIA_TYPE) configData = await this.fetchBlob(descriptor, MAX_REGISTRY_RESPONSE_BYTES);
      else if (options.withChart && descriptor.mediaType === CHART_MEDIA_TYPE) chartData = await this.fetchBlob(descriptor, this.maxLayerBytes);
      else if (options.withChart && descriptor.mediaType === LEGACY_CHART_MEDIA_TYPE) {
        chartData = await this.fetchBlob(descriptor, this.maxLayerBytes);
        this.onMessage?.(`Warning: chart media type ${LEGACY_CHART_MEDIA_TYPE} is deprecated\n`);
      } else if (options.withProvenance && descriptor.mediaType === PROVENANCE_MEDIA_TYPE) provenanceData = await this.fetchBlob(descriptor, this.maxLayerBytes);
    }

    const minimumDescriptors = 1 + Number(options.withChart) + Number(options.withProvenance);
    if (collected.length < minimumDescriptors) {
      throw new Error(`manifest does not contain minimum number of descriptors (${minimumDescriptors}), descriptors found: ${collected.length}`);
    }
    if (!configData) throw new Error(`could not load config with mediatype ${CONFIG_MEDIA_TYPE}`);
    if (options.withChart && !chartData) throw new Error(`manifest does not contain a layer with mediatype ${CHART_MEDIA_TYPE}`);
    if (options.withProvenance && !provenanceData) throw new Error(`manifest does not contain a layer with mediatype ${PROVENANCE_MEDIA_TYPE}`);

    return { manifestDigest: root.digest, configData, ...(chartData === undefined ? {} : { chartData }), ...(provenanceData === undefined ? {} : { provenanceData }) };
  }

  async pullPlugin(reference: ResolvedReference, pluginName: string): Promise<{
    readonly archive: Buffer;
    readonly archiveName: string;
    readonly manifestDigest: string;
    readonly provenance?: Buffer;
  }> {
    const root = await this.fetchManifest(reference.reference, isDigest(reference.reference) ? { digest: reference.reference } : undefined, MANIFEST_ACCEPT);
    const manifest = parseJsonResponse(root.body, "OCI plugin manifest");
    if (manifest.schemaVersion !== 2) throw new Error(`unsupported OCI manifest schema version ${JSON.stringify(manifest.schemaVersion)}`);
    const artifactType = typeof manifest.artifactType === "string" ? manifest.artifactType : "";
    const config = isRecord(manifest.config) ? manifest.config : undefined;
    const configMediaType = typeof config?.mediaType === "string" ? config.mediaType : "";
    if (artifactType !== "" && artifactType !== PLUGIN_ARTIFACT_TYPE) {
      throw new Error(`expected artifact type ${PLUGIN_ARTIFACT_TYPE}, got ${artifactType}`);
    }
    if (artifactType === "" && configMediaType !== PLUGIN_ARTIFACT_TYPE) {
      throw new Error(`expected config media type ${PLUGIN_ARTIFACT_TYPE} for legacy compatibility, got ${configMediaType}`);
    }
    if (!Array.isArray(manifest.layers)) throw new Error("OCI plugin manifest does not contain a layers list");
    let archiveDescriptor: Descriptor | undefined;
    let archiveName = "";
    let provenanceDescriptor: Descriptor | undefined;
    for (const candidate of manifest.layers) {
      if (!isRecord(candidate) || typeof candidate.digest !== "string") continue;
      const annotations = isRecord(candidate.annotations) ? candidate.annotations : undefined;
      const title = typeof annotations?.["org.opencontainers.image.title"] === "string"
        ? annotations["org.opencontainers.image.title"] as string
        : "";
      if (archiveDescriptor === undefined && title.startsWith(`${pluginName}-`) && title.endsWith(".tgz")) {
        archiveDescriptor = candidate as Descriptor;
        archiveName = title;
      }
      if (provenanceDescriptor === undefined && title.startsWith(`${pluginName}-`) && title.endsWith(".tgz.prov")) {
        provenanceDescriptor = candidate as Descriptor;
      }
    }
    if (!archiveDescriptor) throw new Error(`required layer matching pattern ${pluginName}-VERSION.tgz not found in manifest`);
    const archive = await this.fetchBlob(archiveDescriptor, MAX_CHART_BYTES);
    const provenance = provenanceDescriptor === undefined ? undefined : await this.fetchBlob(provenanceDescriptor, MAX_CHART_BYTES);
    return {
      archive,
      archiveName,
      manifestDigest: root.digest,
      ...(provenance === undefined ? {} : { provenance }),
    };
  }

  async push(
    reference: ResolvedReference,
    archive: Buffer,
    metadata: ChartMetadata,
    provenance: Buffer | undefined,
    modifiedAt: Date,
  ): Promise<{ readonly manifestDigest: string }> {
    const chartLayer = makePushLayer(CHART_MEDIA_TYPE, archive);
    const configData = Buffer.from(helmJsonStringify(helmMetadataForConfig(metadata)));
    const configDescriptor = makePushDescriptor(CONFIG_MEDIA_TYPE, configData);
    const layers: PushLayer[] = [chartLayer];
    if (provenance !== undefined) layers.push(makePushLayer(PROVENANCE_MEDIA_TYPE, provenance));
    layers.sort((left, right) => compareUtf8(left.digest, right.digest));

    for (const layer of layers) await this.pushBlob(layer);
    await this.pushBlob({ ...configDescriptor, data: configData });

    const annotations = generatePushAnnotations(metadata, formatHelmTimestamp(modifiedAt));
    const manifest = Buffer.from(helmJsonStringify({
      schemaVersion: 2,
      config: configDescriptor,
      layers: layers.map(({ mediaType, digest, size }) => ({ mediaType, digest, size })),
      annotations,
    }));
    const manifestDigest = contentDigest(manifest, "sha256");
    const manifestUrl = new URL(`/v2/${this.repository}/manifests/${reference.reference}`, this.origin).toString();
    const response = await this.requestAuthenticated(manifestUrl, {
      "content-type": OCI_MANIFEST_MEDIA_TYPE,
      "content-length": String(manifest.length),
    }, MAX_REGISTRY_RESPONSE_BYTES, "PUT", manifest, `repository:${this.repository}:pull,push`);
    if (response.statusCode !== 201) throw registryResponseError(manifestUrl, response);
    const returnedDigest = firstHeader(response.headers["docker-content-digest"]);
    if (returnedDigest !== undefined && !sameDigest(returnedDigest, manifestDigest)) {
      throw new Error(`manifest digest mismatch: registry returned ${returnedDigest}, computed ${manifestDigest}`);
    }
    return { manifestDigest };
  }

  async pingRegistry(): Promise<void> {
    const url = new URL("/v2/", this.origin).toString();
    const response = await this.requestAuthenticated(url, { accept: "*/*" }, MAX_REGISTRY_RESPONSE_BYTES, "GET", undefined, "");
    if (response.statusCode !== 200) throw registryResponseError(url, response);
  }

  private async pushBlob(descriptor: PushLayer): Promise<void> {
    const blobUrl = new URL(`/v2/${this.repository}/blobs/${descriptor.digest}`, this.origin).toString();
    const head = await this.requestAuthenticated(blobUrl, {}, 0, "HEAD", undefined, `repository:${this.repository}:pull,push`);
    if (head.statusCode === 200) {
      const returnedDigest = firstHeader(head.headers["docker-content-digest"]);
      if (returnedDigest !== undefined && !sameDigest(returnedDigest, descriptor.digest)) {
        throw new Error(`blob digest mismatch: registry returned ${returnedDigest}, expected ${descriptor.digest}`);
      }
      const contentLength = firstHeader(head.headers["content-length"]);
      if (contentLength === undefined || Number(contentLength) !== descriptor.size) {
        throw new Error(`HEAD ${blobUrl}: mismatch Content-Length`);
      }
      return;
    }
    if (head.statusCode !== 404) throw registryResponseError(blobUrl, head);

    const uploadUrl = new URL(`/v2/${this.repository}/blobs/uploads/`, this.origin).toString();
    const started = await this.requestAuthenticated(uploadUrl, { "content-length": "0" }, 0, "POST", undefined, `repository:${this.repository}:pull,push`);
    if (started.statusCode !== 202) throw registryResponseError(uploadUrl, started);
    const locationHeader = firstHeader(started.headers.location);
    if (!locationHeader) throw new Error(`registry did not return a Location header after starting blob upload to ${uploadUrl}`);
    const location = new URL(locationHeader, uploadUrl);
    validateBlobUploadLocation(location, new URL(uploadUrl));
    location.searchParams.set("digest", descriptor.digest);
    const putUrl = location.toString();
    const completed = await this.requestAuthenticated(putUrl, {
      "content-type": "application/octet-stream",
      "content-length": String(descriptor.size),
    }, MAX_REGISTRY_RESPONSE_BYTES, "PUT", descriptor.data, `repository:${this.repository}:pull,push`);
    if (completed.statusCode !== 201) throw registryResponseError(putUrl, completed);
    const returnedDigest = firstHeader(completed.headers["docker-content-digest"]);
    if (returnedDigest !== undefined && !sameDigest(returnedDigest, descriptor.digest)) {
      throw new Error(`blob digest mismatch: registry returned ${returnedDigest}, expected ${descriptor.digest}`);
    }
  }

  private async fetchManifest(reference: string, descriptor: Descriptor | undefined, accept: string): Promise<{ readonly body: Buffer; readonly digest: string }> {
    const url = new URL(`/v2/${this.repository}/manifests/${reference}`, this.origin).toString();
    const response = await this.get(url, { accept }, MAX_REGISTRY_RESPONSE_BYTES);
    const headerDigest = firstHeader(response.headers["docker-content-digest"]);
    const algorithm = descriptor?.digest?.split(":", 1)[0] ?? headerDigest?.split(":", 1)[0] ?? "sha256";
    const computedDigest = contentDigest(response.body, algorithm);
    if (headerDigest !== undefined && !sameDigest(headerDigest, computedDigest)) {
      throw new Error(`manifest digest mismatch: registry returned ${headerDigest}, computed ${computedDigest}`);
    }
    if (descriptor?.digest && !sameDigest(descriptor.digest, computedDigest)) {
      throw new Error(`manifest digest mismatch: expected ${descriptor.digest}, got ${computedDigest}`);
    }
    if (descriptor?.size !== undefined && descriptor.size !== response.body.length) {
      throw new Error(`manifest size mismatch: expected ${descriptor.size}, got ${response.body.length}`);
    }
    return { body: response.body, digest: computedDigest };
  }

  private async fetchBlob(descriptor: Descriptor, maxBytes: number): Promise<Buffer> {
    const digest = descriptor.digest;
    if (!digest) throw new Error("OCI descriptor is missing its digest");
    const url = new URL(`/v2/${this.repository}/blobs/${digest}`, this.origin).toString();
    const response = await this.get(url, { accept: "application/octet-stream" }, maxBytes);
    if (descriptor.size !== undefined && descriptor.size !== response.body.length) {
      throw new Error(`blob size mismatch for ${digest}: expected ${descriptor.size}, got ${response.body.length}`);
    }
    const actual = contentDigest(response.body, digest.slice(0, digest.indexOf(":")));
    if (!sameDigest(digest, actual)) throw new Error(`blob digest mismatch: expected ${digest}, got ${actual}`);
    return response.body;
  }

  private async get(url: string, headers: Record<string, string>, maxBytes: number): Promise<RegistryResponse> {
    return this.requireSuccess(url, await this.requestAuthenticated(url, headers, maxBytes));
  }

  private async requestAuthenticated(
    url: string,
    headers: Record<string, string>,
    maxBytes: number,
    method = "GET",
    body?: string | Buffer,
    fallbackScope = `repository:${this.repository}:${method === "GET" ? "pull" : "pull,push"}`,
  ): Promise<RegistryResponse> {
    const origin = new URL(url).origin;
    const authorizationKey = `${origin}\n${fallbackScope}`;
    const cachedAuthorization = this.authorizationCache.get(authorizationKey);
    const rememberAuthorization = (authorization: string, response: RegistryResponse): RegistryResponse => {
      if (response.statusCode !== 401 && response.statusCode !== 403 && response.statusCode < 500) {
        this.authorizationCache.set(authorizationKey, authorization);
      }
      return response;
    };
    const unauthenticated = await this.request(
      url, cachedAuthorization === undefined ? headers : { ...headers, authorization: cachedAuthorization },
      maxBytes, 0, origin, method, body,
    );
    if (unauthenticated.statusCode !== 401) return unauthenticated;
    this.authorizationCache.delete(authorizationKey);
    if (new URL(unauthenticated.requestUrl).origin !== origin) return unauthenticated;
    const challenge = parseAuthChallenges(unauthenticated.headers["www-authenticate"]);
    const bearer = challenge.find((item) => item.scheme === "bearer");
    if (bearer) {
      const credential = await this.getCredential();
      const scope = bearer.parameters.scope ?? fallbackScope;
      const authServer = bearer.parameters.realm;
      if (!authServer) throw new Error(`registry returned a Bearer challenge without a realm for ${url}`);
      validateBearerRealm(authServer, this.origin);
      if (cachedAuthorization !== undefined) this.tokenCache.delete(`${authServer}\n${scope}`);
      let token = credential?.accessToken ?? this.tokenCache.get(`${authServer}\n${scope}`);
      if (!token) {
        token = await this.fetchBearerToken(authServer, bearer.parameters, scope, credential);
        this.tokenCache.set(`${authServer}\n${scope}`, token);
      }
      let response = await this.request(url, { ...headers, authorization: `Bearer ${token}` }, maxBytes, 0, new URL(url).origin, method, body);
      if (response.statusCode === 401 && this.tokenCache.has(`${authServer}\n${scope}`)) {
        this.tokenCache.delete(`${authServer}\n${scope}`);
        token = await this.fetchBearerToken(authServer, bearer.parameters, scope, credential);
        this.tokenCache.set(`${authServer}\n${scope}`, token);
        response = await this.request(url, { ...headers, authorization: `Bearer ${token}` }, maxBytes, 0, new URL(url).origin, method, body);
      }
      return rememberAuthorization(`Bearer ${token}`, response);
    }
    const basic = challenge.find((item) => item.scheme === "basic");
    if (basic) {
      const credential = await this.getCredential();
      if (credential?.accessToken) {
        const authorization = `Bearer ${credential.accessToken}`;
        return rememberAuthorization(authorization, await this.request(url, { ...headers, authorization }, maxBytes, 0, origin, method, body));
      }
      const username = credential?.username;
      const password = credential?.password;
      if (username === undefined || password === undefined) return unauthenticated;
      const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      return rememberAuthorization(authorization, await this.request(url, { ...headers, authorization }, maxBytes, 0, origin, method, body));
    }
    return unauthenticated;
  }

  private async fetchBearerToken(realm: string, parameters: Readonly<Record<string, string>>, scope: string, credential: RegistryCredential | undefined): Promise<string> {
    const tokenUrl = new URL(realm);
    if (parameters.service) tokenUrl.searchParams.set("service", parameters.service);
    if (scope) tokenUrl.searchParams.set("scope", scope);
    const headers: Record<string, string> = { accept: "application/json" };
    let method = "GET";
    let body: string | undefined;
    if (credential?.refreshToken) {
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
        service: parameters.service ?? "",
        client_id: "oras-go",
        ...(scope === "" ? {} : { scope }),
      });
      headers["content-type"] = "application/x-www-form-urlencoded";
      method = "POST";
      body = form.toString();
    } else if (credential?.username !== undefined && credential.password !== undefined) {
      headers.authorization = `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`;
    }
    const response = await this.request(tokenUrl.toString(), headers, MAX_REGISTRY_RESPONSE_BYTES, 0, tokenUrl.origin, method, body);
    if (response.statusCode < 200 || response.statusCode >= 300) throw registryResponseError(tokenUrl.toString(), response);
    const document = parseJsonResponse(response.body, "registry bearer token response");
    const token = typeof document.token === "string" ? document.token : typeof document.access_token === "string" ? document.access_token : undefined;
    if (!token) throw new Error(`registry bearer token response from ${tokenUrl.origin} did not contain a token`);
    return token;
  }

  private async getCredential(): Promise<RegistryCredential | undefined> {
    if (!this.credentialResult) {
      this.credentialResult = (async () => {
        if (this.credential) return this.credential;
        for (const config of this.credentialStores) {
          const credential = await credentialFromConfig(config, this.registry);
          if (credential) return credential;
        }
        return undefined;
      })();
    }
    return this.credentialResult;
  }

  private async request(
    url: string,
    headers: Record<string, string>,
    maxBytes: number,
    redirectCount = 0,
    initialOrigin = new URL(url).origin,
    method = "GET",
    body?: string | Buffer,
  ): Promise<RegistryResponse> {
    if (redirectCount > MAX_REGISTRY_REDIRECTS) throw new Error(`stopped after ${MAX_REGISTRY_REDIRECTS} registry redirects`);
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error(`unsupported registry URL scheme ${JSON.stringify(parsedUrl.protocol)}`);
    const tls = parsedUrl.protocol === "https:" ? this.tlsOptions : {};
    const signal = this.timeoutMs > 0 ? AbortSignal.timeout(Math.min(this.timeoutMs, 2_147_483_647)) : undefined;
    let result: Awaited<ReturnType<typeof requestBounded>>;
    try {
      result = await requestBounded(parsedUrl.toString(), {
        method, headers, maxBytes, temporaryDirectoryPrefix: "helm-oci-response-",
        ...(parsedUrl.protocol === "https:" ? { tls } : {}),
        ...(body === undefined ? {} : { body }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted) throw new Error(`request timed out after ${this.timeoutMs}ms`, { cause: error });
      throw error;
    }
    const response: RegistryResponse = { ...result, requestUrl: parsedUrl.toString() };
    const location = response.headers.location;
    if (REDIRECT_STATUSES.has(response.statusCode) && typeof location === "string") {
      const redirected = new URL(location, parsedUrl);
      const headersAfterOriginCheck = redirected.origin === initialOrigin ? headers : omitAuthorization(headers);
      const redirectDropsBody = REDIRECT_STATUSES_WITHOUT_BODY.has(response.statusCode);
      const redirectHeaders = redirectDropsBody ? omitRequestBodyHeaders(headersAfterOriginCheck) : headersAfterOriginCheck;
      const changeToGet = redirectDropsBody && method !== "GET" && method !== "HEAD";
      return this.request(
        redirected.toString(),
        redirectHeaders,
        maxBytes,
        redirectCount + 1,
        initialOrigin,
        changeToGet ? "GET" : method,
        redirectDropsBody ? undefined : body,
      );
    }
    return response;
  }

  private requireSuccess(url: string, response: RegistryResponse): RegistryResponse {
    if (response.statusCode < 200 || response.statusCode >= 300) throw registryResponseError(url, response);
    return response;
  }
}

async function createRegistryClient(
  reference: string,
  options: OciRegistryOptions,
  directCredentialOverride?: RegistryCredential,
): Promise<OciRegistryClient> {
  const parsed = parseOciReference(reference);
  const directCredential = directCredentialOverride ?? (options.username !== undefined && options.username !== "" &&
    options.password !== undefined && options.password !== ""
    ? { username: options.username, password: options.password }
    : undefined);
  const registryConfigPath = options.registryConfig ?? defaultRegistryConfigPath();
  const dockerConfigPath = process.env.DOCKER_CONFIG
    ? path.join(process.env.DOCKER_CONFIG, "config.json")
    : path.join(os.homedir(), ".docker", "config.json");
  const primary = await loadRegistryConfig(registryConfigPath);
  let fallback: RegistryConfig = {};
  try {
    fallback = await loadRegistryConfig(dockerConfigPath);
  } catch {
    // Helm uses its registry store when the optional Docker credential store cannot be loaded.
  }
  const hasCertificateKeyPair = options.certFile !== undefined && options.keyFile !== undefined;
  const tlsOptions = {
    ...(options.caFile === undefined ? {} : { ca: await readFile(options.caFile) }),
    ...(hasCertificateKeyPair ? { cert: await readFile(options.certFile as string), key: await readFile(options.keyFile as string) } : {}),
    rejectUnauthorized: !options.insecureSkipTlsVerify,
  };
  return new OciRegistryClient(parsed, options, directCredential, [primary, fallback], tlsOptions, options.onMessage);
}

function parseOciReference(reference: string): ParsedReference {
  if (!reference.startsWith("oci://")) throw new Error(`invalid OCI chart reference ${JSON.stringify(reference)}`);
  const raw = reference.slice("oci://".length);
  if (raw === "" || raw.includes("?") || raw.includes("#") || raw.includes("\\")) throw new Error(`invalid OCI chart reference ${JSON.stringify(reference)}`);
  const firstSlash = raw.indexOf("/");
  if (firstSlash <= 0 || firstSlash === raw.length - 1) throw new Error(`invalid OCI chart reference ${JSON.stringify(reference)}`);
  const registry = raw.slice(0, firstSlash).toLowerCase();
  try {
    const parsedRegistry = new URL(`https://${registry}`);
    const explicitDefaultHttpsPort = parsedRegistry.port === "" && registry === `${parsedRegistry.hostname}:443`;
    if ((parsedRegistry.host !== registry && !explicitDefaultHttpsPort) || parsedRegistry.username !== "" || parsedRegistry.password !== "") {
      throw new Error("invalid registry host");
    }
  } catch {
    throw new Error(`invalid OCI registry host ${JSON.stringify(registry)}`);
  }
  let resource = raw.slice(firstSlash + 1);
  let digest: string | undefined;
  const digestSeparator = resource.lastIndexOf("@");
  if (digestSeparator >= 0) {
    digest = resource.slice(digestSeparator + 1);
    resource = resource.slice(0, digestSeparator);
    if (!/^[A-Za-z][A-Za-z0-9_+.-]*:[A-Fa-f0-9]+$/u.test(digest)) throw new Error(`invalid OCI digest ${JSON.stringify(digest)}`);
  }
  const lastSlash = resource.lastIndexOf("/");
  const lastColon = resource.lastIndexOf(":");
  let tag: string | undefined;
  if (lastColon > lastSlash) {
    tag = resource.slice(lastColon + 1);
    resource = resource.slice(0, lastColon);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u.test(tag)) throw new Error(`invalid OCI tag ${JSON.stringify(tag)}`);
  }
  if (!resource || resource.startsWith("/") || resource.endsWith("/") || resource.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`invalid OCI repository ${JSON.stringify(resource)}`);
  }
  return { registry, repository: resource, ...(tag === undefined ? {} : { tag }), ...(digest === undefined ? {} : { digest }) };
}

function parseOciRemote(remote: string): { readonly registry: string; readonly repository: string } {
  if (!remote.startsWith("oci://") || remote.includes("?") || remote.includes("#") || remote.includes("\\") || remote.includes("@")) {
    throw new Error(`invalid OCI chart reference ${JSON.stringify(remote)}`);
  }
  const raw = remote.slice("oci://".length).replace(/\/+$/u, "");
  const firstSlash = raw.indexOf("/");
  const authority = firstSlash < 0 ? raw : raw.slice(0, firstSlash);
  if (authority === "") throw new Error(`invalid OCI chart reference ${JSON.stringify(remote)}`);
  const registryReference = parseOciReference(`oci://${authority}/_push_target`);
  const rawRepository = firstSlash < 0 ? "" : raw.slice(firstSlash + 1);
  const repository = rawRepository === "" ? "" : path.posix.normalize(rawRepository);
  if (repository === ".." || repository.startsWith("../") || repository.startsWith("/")) {
    throw new Error(`invalid OCI repository ${JSON.stringify(repository)}`);
  }
  if (repository === "") return { registry: registryReference.registry, repository: "" };
  const parsed = parseOciReference(`oci://${authority}/${repository}`);
  if (parsed.tag || parsed.digest) throw new Error("OCI push destination must not include a tag or digest");
  return { registry: parsed.registry, repository: parsed.repository };
}

function isValidOciRepository(repository: string): boolean {
  const component = "[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*";
  const pattern = new RegExp(`^${component}(?:/${component})*$`, "u");
  return pattern.test(repository);
}

async function resolveReference(client: OciRegistryClient, reference: string, options: OciRegistryOptions): Promise<ResolvedReference> {
  const parsed = parseOciReference(reference);
  const providedVersion = options.version ?? "";
  const version = providedVersion !== "" ? providedVersion : options.devel ? ">0.0.0-0" : "";
  let selected: string;
  let archiveReference: string;
  if (parsed.digest) {
    if (version !== "" && parsed.tag && normalizeVersionTag(parsed.tag) !== normalizeVersionTag(version)) {
      throw new Error(`chart reference and version mismatch: ${version} is not ${parsed.tag}`);
    }
    if (version !== "" && !parsed.tag) {
      const selectedTag = normalizeVersionTag(version);
      try {
        const tagged = await client.pull({ registry: parsed.registry, repository: parsed.repository, reference: selectedTag, archiveReference: selectedTag, url: "", protocol: options.plainHttp ? "http:" : "https:" }, { withChart: false, withProvenance: false });
        if (tagged.manifestDigest !== parsed.digest) throw new Error(`chart reference digest mismatch: ${tagged.manifestDigest} is not ${parsed.digest}`);
      } catch (error) {
        if (error instanceof Error && error.message.includes("chart reference digest mismatch")) throw error;
      }
    }
    selected = parsed.digest;
    archiveReference = parsed.digest;
  } else if (parsed.tag) {
    if (providedVersion !== "" && normalizeVersionTag(parsed.tag) !== normalizeVersionTag(providedVersion)) {
      throw new Error(`chart reference and version mismatch: ${providedVersion} is not ${parsed.tag}`);
    }
    selected = normalizeVersionTag(parsed.tag);
    archiveReference = parsed.tag;
  } else {
    const exactVersion = version !== "" ? strictSemver(version) : null;
    if (exactVersion) {
      archiveReference = exactVersion;
      selected = normalizeVersionTag(exactVersion);
    } else {
      const selection = selectVersionTag(await client.tags(), version);
      archiveReference = selection.archiveReference;
      selected = selection.reference;
    }
  }
  const url = `oci://${parsed.registry}/${parsed.repository}${isDigest(selected) ? `@${selected}` : `:${selected}`}`;
  return {
    registry: parsed.registry,
    repository: parsed.repository,
    reference: selected,
    archiveReference,
    url,
    protocol: options.plainHttp ? "http:" : "https:",
  };
}

function selectVersionTag(tags: readonly string[], version: string): { readonly reference: string; readonly archiveReference: string } {
  if (tags.length === 0) throw new Error("unable to locate any tags in provided repository");
  const versionTags = tags.flatMap((tag) => {
    const restored = tag.replaceAll("_", "+");
    const parsed = strictSemver(restored);
    return parsed ? [{ tag, version: parsed }] : [];
  }).sort((left, right) => semver.rcompare(left.version, right.version) || left.tag.localeCompare(right.tag));
  if (versionTags.length === 0) throw new Error("unable to locate any tags in provided repository");
  if (version !== "") {
    const exact = versionTags.find((candidate) => candidate.version === version);
    if (exact) return { reference: normalizeVersionTag(exact.version), archiveReference: exact.version };
  }
  const constraint = version === "" ? "*" : version;
  if (!validHelmConstraint(constraint)) throw new Error(`Invalid Semantic Version: ${version}`);
  const match = versionTags.find((candidate) => satisfiesHelmVersion(candidate.version, constraint));
  if (!match) throw new Error(`could not locate a version matching provided version string ${version}`);
  return { reference: normalizeVersionTag(match.version), archiveReference: match.version };
}

function strictSemver(value: string): string | null {
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value)) return null;
  return semver.valid(value, { loose: false }) === null ? null : value;
}

function normalizeVersionTag(value: string): string {
  return value.replaceAll("+", "_");
}

function archiveNameForReference(repository: string, reference: string): string {
  const repositoryName = repository.split("/").at(-1) ?? "chart";
  if (isDigest(reference)) {
    const [algorithm, value] = reference.split(":", 2);
    return `${repositoryName}@${algorithm}-${value}.tgz`;
  }
  const tag = reference.slice(reference.lastIndexOf(":") + 1);
  return `${repositoryName}-${tag}.tgz`;
}

function isDigest(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_+.-]*:[a-fA-F0-9]+$/u.test(value);
}

function displayReference(reference: ResolvedReference): string {
  return `${reference.registry}/${reference.repository}${isDigest(reference.reference) ? `@${reference.reference}` : `:${reference.reference}`}`;
}

function makePushDescriptor(mediaType: string, data: Buffer): PushDescriptor {
  return { mediaType, digest: contentDigest(data, "sha256"), size: data.length };
}

function makePushLayer(mediaType: string, data: Buffer): PushLayer {
  return { ...makePushDescriptor(mediaType, data), data };
}

function helmJsonStringify(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("could not serialize OCI content as JSON");
  const escapes: Readonly<Record<string, string>> = {
    "&": "\\u0026",
    "<": "\\u003c",
    ">": "\\u003e",
    "\u2028": "\\u2028",
    "\u2029": "\\u2029",
  };
  return json.replace(/[&<>\u2028\u2029]/gu, (character) => escapes[character] ?? character);
}

function helmMetadataForConfig(metadata: ChartMetadata): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const addString = (key: string, value: unknown): void => {
    if (typeof value === "string" && value !== "") result[key] = value;
  };
  const addArray = (key: string, value: unknown): void => {
    if (Array.isArray(value) && value.length > 0) result[key] = value;
  };
  addString("name", metadata.name);
  addString("home", metadata.home);
  addArray("sources", metadata.sources);
  addString("version", metadata.version);
  addString("description", metadata.description);
  addArray("keywords", metadata.keywords);
  if (Array.isArray(metadata.maintainers) && metadata.maintainers.length > 0) {
    result.maintainers = metadata.maintainers.map((maintainer) => {
      const normalized: Record<string, unknown> = {};
      addNonEmptyString(normalized, "name", maintainer.name);
      addNonEmptyString(normalized, "email", maintainer.email);
      addNonEmptyString(normalized, "url", maintainer.url);
      return normalized;
    });
  }
  addString("icon", metadata.icon);
  addString("apiVersion", metadata.apiVersion);
  addString("condition", metadata.condition);
  addString("tags", metadata.tags);
  addString("appVersion", metadata.appVersion);
  if (metadata.deprecated === true) result.deprecated = true;
  if (metadata.annotations && Object.keys(metadata.annotations).length > 0) {
    result.annotations = sortedStringRecord(metadata.annotations);
  }
  addString("kubeVersion", metadata.kubeVersion);
  if (Array.isArray(metadata.dependencies) && metadata.dependencies.length > 0) {
    result.dependencies = metadata.dependencies.map((dependency) => {
      const normalized: Record<string, unknown> = { name: dependency.name, repository: dependency.repository ?? "" };
      addNonEmptyString(normalized, "version", dependency.version);
      addNonEmptyString(normalized, "condition", dependency.condition);
      if (Array.isArray(dependency.tags) && dependency.tags.length > 0) normalized.tags = dependency.tags;
      if (dependency.enabled === true) normalized.enabled = true;
      if (Array.isArray(dependency["import-values"]) && dependency["import-values"].length > 0) {
        normalized["import-values"] = dependency["import-values"];
      }
      addNonEmptyString(normalized, "alias", dependency.alias);
      return normalized;
    });
  }
  addString("type", metadata.type);
  return result;
}

function sanitizePushMetadata(metadata: ChartMetadata): ChartMetadata {
  const sanitize = sanitizeGoUnicode17;
  return {
    ...metadata,
    name: sanitize(metadata.name),
    ...(metadata.home === undefined ? {} : { home: sanitize(metadata.home) }),
    ...(metadata.description === undefined ? {} : { description: sanitize(metadata.description) }),
    ...(metadata.icon === undefined ? {} : { icon: sanitize(metadata.icon) }),
    ...(metadata.condition === undefined ? {} : { condition: sanitize(metadata.condition) }),
    ...(metadata.tags === undefined ? {} : { tags: sanitize(metadata.tags) }),
    ...(metadata.appVersion === undefined ? {} : { appVersion: sanitize(metadata.appVersion) }),
    ...(metadata.kubeVersion === undefined ? {} : { kubeVersion: sanitize(metadata.kubeVersion) }),
    ...(metadata.sources === undefined ? {} : { sources: metadata.sources.map(sanitize) }),
    ...(metadata.keywords === undefined ? {} : { keywords: metadata.keywords.map(sanitize) }),
    ...(metadata.maintainers === undefined ? {} : {
      maintainers: metadata.maintainers.map((maintainer) => ({
        ...(maintainer.name === undefined ? {} : { name: sanitize(maintainer.name) }),
        ...(maintainer.email === undefined ? {} : { email: sanitize(maintainer.email) }),
        ...(maintainer.url === undefined ? {} : { url: sanitize(maintainer.url) }),
      })),
    }),
    ...(metadata.dependencies === undefined ? {} : {
      dependencies: metadata.dependencies.map((dependency) => ({
        ...dependency,
        name: sanitize(dependency.name),
        version: sanitize(dependency.version),
        ...(dependency.repository === undefined ? {} : { repository: sanitize(dependency.repository) }),
        ...(dependency.condition === undefined ? {} : { condition: sanitize(dependency.condition) }),
        ...(dependency.tags === undefined ? {} : { tags: dependency.tags.map(sanitize) }),
      })),
    }),
  };
}

function addNonEmptyString(target: Record<string, unknown>, key: string, value: unknown): void {
  if (typeof value === "string" && value !== "") target[key] = value;
}

function sortedStringRecord(value: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareUtf8(left, right)));
}

function generatePushAnnotations(metadata: ChartMetadata, creationTime: string): Record<string, string> {
  const annotations: Record<string, string> = {};
  const add = (key: string, value: unknown): void => {
    if (typeof value === "string" && value.trim() !== "") {
      Object.defineProperty(annotations, key, { value, writable: true, enumerable: true, configurable: true });
    }
  };
  add("org.opencontainers.image.description", metadata.description);
  add("org.opencontainers.image.title", metadata.name);
  add("org.opencontainers.image.version", metadata.version);
  add("org.opencontainers.image.url", metadata.home);
  add("org.opencontainers.image.created", creationTime);
  if (Array.isArray(metadata.sources) && metadata.sources.length > 0) add("org.opencontainers.image.source", metadata.sources[0]);
  if (Array.isArray(metadata.maintainers) && metadata.maintainers.length > 0) {
    const authors = metadata.maintainers.map((maintainer) => {
      const name = typeof maintainer.name === "string" ? maintainer.name : "";
      const email = typeof maintainer.email === "string" ? maintainer.email : "";
      return `${name}${email === "" ? "" : ` (${email})`}`;
    }).map((author, index) => `${author}${index < (metadata.maintainers?.length ?? 0) - 1 ? ", " : ""}`).join("");
    add("org.opencontainers.image.authors", authors);
  }
  for (const [key, value] of Object.entries(metadata.annotations ?? {})) {
    if (key === "org.opencontainers.image.version" || key === "org.opencontainers.image.title") continue;
    Object.defineProperty(annotations, key, { value, writable: true, enumerable: true, configurable: true });
  }
  return sortedStringRecord(annotations);
}

function formatHelmTimestamp(value: Date): string {
  if (Number.isNaN(value.getTime())) throw new Error("chart archive has an invalid modification time");
  const offsetMinutes = -value.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, "0")}:${String(absoluteOffset % 60).padStart(2, "0")}`;
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${String(value.getFullYear()).padStart(4, "0")}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}${offset}`;
}

function validateBlobUploadLocation(location: URL, registryUrl: URL): void {
  const portFor = (url: URL): string => url.port || (url.protocol === "https:" ? "443" : "80");
  if ((location.protocol !== "http:" && location.protocol !== "https:") ||
    location.username !== "" || location.password !== "" ||
    location.hostname.toLowerCase() !== registryUrl.hostname.toLowerCase() || portFor(location) !== portFor(registryUrl)) {
    throw new Error(`blob upload Location ${JSON.stringify(location.host)} is on a different host than the registry ${JSON.stringify(registryUrl.host)}`);
  }
  if (registryUrl.protocol === "https:" && location.protocol !== "https:") {
    throw new Error(`blob upload Location ${JSON.stringify(location.host)} downgrades scheme from https`);
  }
}

function printPullSummary(onMessage: ((message: string) => void) | undefined, reference: string, digest: string): void {
  onMessage?.(`Pulled: ${reference}\n`);
  onMessage?.(`Digest: ${digest}\n`);
  if (reference.includes("_")) {
    onMessage?.(`${reference} contains an underscore.\n`);
    onMessage?.(`${REGISTRY_UNDERSCORE_MESSAGE}\n`);
  }
}

function parseChartMetadata(data: Buffer | undefined): Record<string, unknown> {
  if (!data) throw new Error(`could not load config with mediatype ${CONFIG_MEDIA_TYPE}`);
  const value = parseJsonResponse(data, "Helm chart OCI config");
  if (!isRecord(value)) throw new Error("Helm chart OCI config must be a JSON object");
  return value;
}

function requiredData(data: Buffer | undefined, message: string): Buffer {
  if (!data) throw new Error(message);
  return data;
}

function parseJsonResponse(bytes: Buffer, description: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(`invalid JSON in ${description}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!isRecord(value)) throw new Error(`expected a JSON object in ${description}`);
  return value;
}


function contentDigest(data: Buffer, algorithm: string): string {
  let digest: string;
  try {
    digest = createHash(algorithm).update(data).digest("hex");
  } catch (error) {
    throw new Error(`unsupported OCI digest algorithm ${JSON.stringify(algorithm)}`, { cause: error });
  }
  return `${algorithm}:${digest}`;
}

function sameDigest(left: string, right: string): boolean {
  const [leftAlgorithm, leftHash] = left.toLowerCase().split(":", 2);
  const [rightAlgorithm, rightHash] = right.toLowerCase().split(":", 2);
  return leftAlgorithm === rightAlgorithm && leftHash !== undefined && leftHash === rightHash;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function registryResponseError(url: string, response: RegistryResponse): Error {
  const status = response.statusMessage || STATUS_CODES[response.statusCode] || "Unknown";
  const detail = response.body.toString("utf8").trim().slice(0, 1000);
  return new Error(`failed to request ${url}: ${response.statusCode} ${status}${detail ? `: ${detail}` : ""}`);
}

function findNextLink(value: string | string[] | undefined): string | undefined {
  const linkHeader = firstHeader(value);
  if (!linkHeader) return undefined;
  for (const entry of linkHeader.split(/,(?=\s*<)/u)) {
    const match = /^\s*<([^>]+)>\s*;(.*)$/u.exec(entry);
    if (match && /(?:^|;)\s*rel\s*=\s*"?next"?(?:;|$)/iu.test(match[2] ?? "")) return match[1];
  }
  return undefined;
}

function parseAuthChallenges(value: string | string[] | undefined): { readonly scheme: string; readonly parameters: Readonly<Record<string, string>> }[] {
  const header = Array.isArray(value) ? value.join(", ") : value ?? "";
  const starts = [...header.matchAll(/(?:^|,\s*)(Bearer|Basic)(?=\s)/giu)];
  return starts.map((match, index) => {
    const begin = (match.index ?? 0) + (match[0].startsWith(",") ? 1 : 0);
    const end = starts[index + 1]?.index ?? header.length;
    const segment = header.slice(begin, end).trim();
    const parameters: Record<string, string> = {};
    const parameterText = segment.slice(match[1]?.length ?? 0);
    for (const parameter of parameterText.matchAll(/([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|([^,\s]+))/gu)) {
      const key = parameter[1]?.toLowerCase();
      if (!key) continue;
      parameters[key] = (parameter[2] ?? parameter[3] ?? "").replaceAll(/\\([\\"])/gu, "$1");
    }
    return { scheme: (match[1] ?? "").toLowerCase(), parameters };
  });
}

function validateBearerRealm(realm: string, registryOrigin: string): void {
  let realmUrl: URL;
  try {
    realmUrl = new URL(realm);
  } catch {
    throw new Error(`invalid registry bearer realm ${JSON.stringify(realm)}`);
  }
  const registryUrl = new URL(registryOrigin);
  if ((realmUrl.protocol !== "https:" && realmUrl.protocol !== "http:") || realmUrl.username !== "" || realmUrl.password !== "") {
    throw new Error(`registry bearer realm ${JSON.stringify(realm)} uses an unsupported URL`);
  }
  if (registryUrl.protocol === "https:" && realmUrl.protocol !== "https:") {
    throw new Error(`registry bearer realm ${JSON.stringify(realm)} uses HTTP while the registry uses HTTPS`);
  }
  const realmHost = realmUrl.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  const registryHost = registryUrl.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (isIP(realmHost) !== 0 && isRestrictedIpAddress(realmHost) && realmHost !== registryHost) {
    throw new Error(`registry bearer realm host ${JSON.stringify(realmHost)} is a private or local address`);
  }
}

function isRestrictedIpAddress(host: string): boolean {
  const family = isIP(host);
  if (family === 4) {
    const [first = 0, second = 0, third = 0] = host.split(".").map(Number);
    return first === 0 || first === 10 || first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 224 && second === 0 && third === 0);
  }
  if (family === 6) {
    const normalized = host.toLowerCase();
    return normalized === "::" || normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") ||
      /^fe[89ab]/u.test(normalized) || normalized.startsWith("ff");
  }
  return false;
}

function omitAuthorization(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"));
}

function omitRequestBodyHeaders(headers: Record<string, string>): Record<string, string> {
  const requestBodyHeaders = new Set([
    "content-encoding", "content-language", "content-length", "content-location", "content-type", "transfer-encoding",
  ]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !requestBodyHeaders.has(name.toLowerCase())));
}

async function loadRegistryConfig(configPath: string): Promise<RegistryConfig> {
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw new Error(`failed to read registry credentials file ${configPath}: ${errorMessage(error)}`, { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`failed to parse registry credentials file ${configPath}: ${errorMessage(error)}`, { cause: error });
  }
  if (!isRecord(value)) throw new Error(`failed to parse registry credentials file ${configPath}: expected a JSON object`);
  return {
    ...(isRecord(value.auths) ? { auths: value.auths as Record<string, RegistryAuthEntry> } : {}),
    ...(isRecord(value.credHelpers) ? { credHelpers: value.credHelpers as Record<string, string> } : {}),
    ...(typeof value.credsStore === "string" ? { credsStore: value.credsStore } : {}),
  };
}

async function loadRegistryConfigDocument(configPath: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw new Error(`failed to read registry credentials file ${configPath}: ${errorMessage(error)}`, { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`failed to parse registry credentials file ${configPath}: ${errorMessage(error)}`, { cause: error });
  }
  if (!isRecord(value)) throw new Error(`failed to parse registry credentials file ${configPath}: expected a JSON object`);
  return value;
}

function registryConfigFromDocument(value: Record<string, unknown>): RegistryConfig {
  return {
    ...(isRecord(value.auths) ? { auths: value.auths as Record<string, RegistryAuthEntry> } : {}),
    ...(isRecord(value.credHelpers) ? { credHelpers: value.credHelpers as Record<string, string> } : {}),
    ...(typeof value.credsStore === "string" ? { credsStore: value.credsStore } : {}),
  };
}

async function configuredCredentialHelper(
  config: RegistryConfig,
  registry: string,
): Promise<{ readonly name?: string; readonly detectedDefault: boolean }> {
  let helper = credentialKeys(registry).map((key) => config.credHelpers?.[key])
    .find((candidate) => typeof candidate === "string" && candidate !== "");
  helper ??= config.credsStore;
  if (helper) return { name: helper, detectedDefault: false };
  if (Object.keys(config.auths ?? {}).length > 0 || Object.keys(config.credHelpers ?? {}).length > 0) {
    return { detectedDefault: false };
  }
  const detected = await detectedDefaultHelper();
  return { ...(detected === undefined ? {} : { name: detected }), detectedDefault: detected !== undefined };
}

function parseRegistryHost(host: string): string {
  const value = host.trim();
  if (value === "" || value.includes("/") || value.includes("?") || value.includes("#") || value.includes("\\") || value.includes("@")) {
    throw new Error(`invalid registry host ${JSON.stringify(host)}`);
  }
  return parseOciReference(`oci://${value}/_registry_login`).registry;
}

function registryStorageKey(registry: string): string {
  return registry === "docker.io" || registry === "registry-1.docker.io"
    ? "https://index.docker.io/v1/"
    : registry;
}

async function storeRegistryCredential(configPath: string, registry: string, username: string, password: string): Promise<void> {
  const document = await loadRegistryConfigDocument(configPath);
  const config = registryConfigFromDocument(document);
  const helper = await configuredCredentialHelper(config, registry);
  if (helper.name) {
    await runCredentialHelperAction(helper.name, "store", JSON.stringify({
      ServerURL: helperServerAddress(registry),
      Username: username,
      Secret: password,
    }));
    if (helper.detectedDefault) {
      document.credsStore = helper.name;
      if (!isRecord(document.auths)) document.auths = {};
      await writeRegistryConfigDocument(configPath, document);
    }
    return;
  }
  if (username.includes(":")) throw new Error("bad credential format: colons(:) are not allowed in username");
  const auths = { ...(isRecord(document.auths) ? document.auths : {}) };
  Object.defineProperty(auths, registryStorageKey(registry), {
    value: { auth: Buffer.from(`${username}:${password}`).toString("base64") },
    writable: true,
    enumerable: true,
    configurable: true,
  });
  document.auths = sortRecord(auths);
  await writeRegistryConfigDocument(configPath, document);
}

async function writeRegistryConfigDocument(configPath: string, document: Record<string, unknown>): Promise<void> {
  const directory = path.dirname(configPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(directory, `.${path.basename(configPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, JSON.stringify(sortRegistryConfigDocument(document), null, "\t"), { flag: "wx", mode: 0o600 });
    await rename(temporaryPath, configPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function sortRegistryConfigDocument(document: Record<string, unknown>): Record<string, unknown> {
  const sorted = sortRecord(document);
  if (isRecord(sorted.auths)) sorted.auths = sortRecord(sorted.auths);
  return sorted;
}

function sortRecord(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareUtf8(left, right)));
}

async function credentialFromConfig(config: RegistryConfig, registry: string): Promise<RegistryCredential | undefined> {
  const keys = credentialKeys(registry);
  let helper = keys.map((key) => config.credHelpers?.[key]).find((candidate) => typeof candidate === "string" && candidate !== "");
  helper ??= config.credsStore;
  if (!helper && Object.keys(config.auths ?? {}).length === 0 && Object.keys(config.credHelpers ?? {}).length === 0) {
    helper = await detectedDefaultHelper();
  }
  if (helper) {
    const credential = await runCredentialHelper(helper, registry);
    if (credential) return credential;
  }
  for (const [key, entry] of Object.entries(config.auths ?? {})) {
    if (!keys.includes(normalizeCredentialKey(key)) || !isRecord(entry)) continue;
    const credential = parseAuthEntry(entry);
    if (credential) return credential;
  }
  return undefined;
}

async function detectedDefaultHelper(): Promise<string | undefined> {
  const candidates = process.platform === "win32"
    ? ["wincred"]
    : process.platform === "darwin"
      ? ["osxkeychain"]
      : process.platform === "linux"
        ? ["pass", "secretservice"]
        : [];
  for (const helper of candidates) {
    if (await executableOnPath(`docker-credential-${helper}`)) return helper;
  }
  return undefined;
}

async function executableOnPath(command: string): Promise<boolean> {
  const pathValue = process.env.PATH ?? "";
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      try {
        await access(path.join(directory, `${command}${extension}`), fsConstants.X_OK);
        return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

function parseAuthEntry(entry: RegistryAuthEntry): RegistryCredential | undefined {
  if (typeof entry.registrytoken === "string" && entry.registrytoken !== "") return { accessToken: entry.registrytoken };
  if (typeof entry.identitytoken === "string" && entry.identitytoken !== "") return { refreshToken: entry.identitytoken };
  if (typeof entry.auth === "string" && entry.auth !== "") {
    const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon >= 0) return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
  }
  if (typeof entry.username === "string" && typeof entry.password === "string") return { username: entry.username, password: entry.password };
  return undefined;
}

function credentialKeys(registry: string): readonly string[] {
  const normalized = normalizeCredentialKey(registry);
  if (normalized === "docker.io" || normalized === "registry-1.docker.io") {
    return ["docker.io", "registry-1.docker.io", "index.docker.io", "index.docker.io/v1"];
  }
  return [normalized];
}

function normalizeCredentialKey(value: string): string {
  return value.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "").toLowerCase();
}

function helperServerAddress(registry: string): string {
  return registry === "docker.io" || registry === "registry-1.docker.io" ? "https://index.docker.io/v1/" : registry;
}

async function runCredentialHelper(helper: string, registry: string): Promise<RegistryCredential | undefined> {
  const response = await runCredentialHelperAction(helper, "get", helperServerAddress(registry), true);
  if (response.code !== 0 || response.stdout.length === 0) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(response.stdout) as unknown;
  } catch (error) {
    throw new Error(`registry credential helper docker-credential-${helper} returned invalid JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (!isRecord(value) || typeof value.Secret !== "string") return undefined;
  if (value.Username === "<token>") return { refreshToken: value.Secret };
  return { username: typeof value.Username === "string" ? value.Username : "", password: value.Secret };
}

async function runCredentialHelperAction(
  helper: string,
  action: "get" | "store" | "erase",
  input: string,
  ignoreFailure = false,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  if (!/^[A-Za-z0-9._-]+$/u.test(helper)) throw new Error(`invalid registry credential helper suffix ${JSON.stringify(helper)}`);
  const program = `docker-credential-${helper}`;
  const response = await new Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>((resolve, reject) => {
    const child = spawn(program, [action], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let exceeded = false;
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 1024 * 1024) {
        exceeded = true;
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 1024 * 1024) {
        exceeded = true;
        child.kill();
      }
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 5_000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (exceeded) reject(new Error(`registry credential helper ${program} returned too much data`));
      else if (timedOut) reject(new Error(`registry credential helper ${program} timed out`));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
  if (response.code !== 0 && !ignoreFailure) {
    throw new Error(`registry credential helper ${program} failed${response.stderr.trim() ? `: ${response.stderr.trim()}` : ""}`);
  }
  return response;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
