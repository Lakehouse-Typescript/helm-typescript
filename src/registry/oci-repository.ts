import { createHash } from "node:crypto";
import { MAX_CHART_BYTES } from "../charts/chart.js";
import { decodeJsonValue, goString, goStringMap, type GoStructType, type GoType } from "../compat/encoding/go-decode.js";
import { errorMessage, withErrorPrefix } from "../compat/go-errors.js";
import { parseGoJson } from "../compat/encoding/go-json.js";
import { quoteGoString } from "../compat/go-quote.js";
import { getContentLength, type HttpResponse } from "../network/http-request.js";
import { checkReference, describeInvalidDigest, formatRegistryReference, getRegistryHost, type RegistryReference } from "./oci-reference.js";
import { createResponseError, decodeResponse, describeRequest, isSameOrigin, type RegistryHttpClient } from "./registry-http.js";

/** Names a piece of content in a registry. */
export interface Descriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
  readonly annotations?: Readonly<Record<string, string>>;
}

export interface Content {
  readonly descriptor: Descriptor;
  readonly data: Buffer;
}

export interface Manifest {
  readonly artifactType?: string;
  readonly config?: Partial<Descriptor>;
  readonly layers?: readonly Partial<Descriptor>[];
  readonly manifests?: readonly Partial<Descriptor>[];
  readonly blobs?: readonly Partial<Descriptor>[];
  readonly subject?: Partial<Descriptor>;
}

export const imageManifestType = "application/vnd.oci.image.manifest.v1+json";
export const imageIndexType = "application/vnd.oci.image.index.v1+json";
const dockerManifestType = "application/vnd.docker.distribution.manifest.v2+json";
const dockerManifestListType = "application/vnd.docker.distribution.manifest.list.v2+json";
const artifactManifestType = "application/vnd.oci.artifact.manifest.v1+json";
const manifestTypes: readonly string[] = [dockerManifestType, dockerManifestListType, imageManifestType, imageIndexType, artifactManifestType];

const digestHeader = "Docker-Content-Digest";
const maxParallelCopies = 3;

const descriptorType: GoStructType = {
  kind: "struct",
  name: "Descriptor",
  type: "v1.Descriptor",
  fields: { mediaType: goString, digest: goString, size: { kind: "int", name: "int64" }, annotations: goStringMap },
};
const descriptorListType: GoType = { kind: "list", element: descriptorType, name: "[]v1.Descriptor" };
const manifestType: GoStructType = {
  kind: "struct",
  name: "Manifest",
  type: "v1.Manifest",
  fields: {
    artifactType: goString,
    config: descriptorType,
    layers: descriptorListType,
    manifests: descriptorListType,
    blobs: descriptorListType,
    subject: descriptorType,
  },
};
const tagListType: GoStructType = {
  kind: "struct",
  name: "",
  type: String.raw`struct { Tags []string "json:\"tags\"" }`,
  fields: { tags: { kind: "list", element: goString, name: "[]string" } },
};

/** The content of one repository of a registry. */
export class OciRepository {
  readonly #client: RegistryHttpClient;
  readonly #reference: RegistryReference;
  readonly #url: string;

  constructor(client: RegistryHttpClient, { registry, repository }: Pick<RegistryReference, "registry" | "repository">, usesPlainHttp: boolean) {
    this.#client = client;
    this.#reference = { registry, repository, reference: "" };
    this.#url = `${usesPlainHttp ? "http" : "https"}://${getRegistryHost(registry)}/v2/${repository}`;
  }

  async listTags(): Promise<readonly string[]> {
    const tags: string[] = [];
    const visited = new Set<string>();
    for (let url: string | undefined = `${this.#url}/tags/list`; url !== undefined;) {
      if (visited.has(url)) throw new Error(`the tag list of ${this.#url} never ends`);
      visited.add(url);
      const response: HttpResponse = await this.#send("GET", url);
      if (response.statusCode !== 200) throw createResponseError(response);
      const page = decodeResponse(response, tagListType) as { readonly tags?: readonly string[] };
      tags.push(...page.tags ?? []);
      url = getNextPage(response);
    }
    return tags;
  }

  /** Finds the digest of a tag, and fails when the registry does not have it. */
  async resolve(reference: string): Promise<Descriptor> {
    checkReference(reference);
    const response = await this.#send("HEAD", `${this.#url}/manifests/${reference}`, { Accept: manifestTypes.join(", ") });
    return this.#describeManifest(response, reference);
  }

  /** Copies the content that a tag or digest names. Media types that are not wanted are skipped, but not what they refer to. */
  async download(reference: string, wantedTypes: ReadonlySet<string>): Promise<{ readonly root: Content; readonly contents: readonly Content[] }> {
    const root = await withErrorPrefix('failed to perform "FetchReference" on source', () => this.#fetchManifest(reference));
    const isManifest = manifestTypes.includes(root.descriptor.mediaType);
    if (isManifest) await withErrorPrefix('failed to perform "Successors" on source', () => {
      verifyContent(root);
      getSuccessors(root);
    });
    return { root, contents: await this.#copy(root.descriptor, wantedTypes, new Set(), isManifest ? root : undefined) };
  }

  /** Uploads what is missing, and then the manifest under its tag. */
  async upload(manifest: Content, blobs: readonly Content[], tag: string): Promise<void> {
    if (!await this.#exists(manifest.descriptor)) {
      for (let start = 0; start < blobs.length; start += maxParallelCopies) {
        await Promise.all(blobs.slice(start, start + maxParallelCopies).map(async (blob) => {
          if (!await this.#exists(blob.descriptor)) await withErrorPrefix('failed to perform "Push" on destination', () => this.#uploadBlob(blob));
        }));
      }
    }
    await withErrorPrefix('failed to perform "Push" on destination', async () => {
      const response = await this.#send("PUT", `${this.#url}/manifests/${tag}`, { "Content-Type": manifest.descriptor.mediaType }, manifest.data);
      if (response.statusCode !== 201) throw createResponseError(response);
      checkDigestHeader(response, manifest.descriptor.digest);
    });
  }

  async #copy(descriptor: Descriptor, wantedTypes: ReadonlySet<string>, visited: Set<string>, knownContent?: Content): Promise<readonly Content[]> {
    const key = `${descriptor.mediaType} ${descriptor.digest} ${descriptor.size}`;
    if (visited.has(key)) return [];
    visited.add(key);
    let content = knownContent;
    const copies: Content[] = [];
    if (manifestTypes.includes(descriptor.mediaType)) {
      const { manifest, successors } = await withErrorPrefix('failed to perform "FindSuccessors" on source', async () => {
        const manifest = content ?? { descriptor, data: await this.#fetch(descriptor) };
        verifyContent(manifest);
        return { manifest, successors: getSuccessors(manifest) };
      });
      content = manifest;
      for (let start = 0; start < successors.length; start += maxParallelCopies) {
        copies.push(...(await Promise.all(successors.slice(start, start + maxParallelCopies).map((successor) => this.#copy(successor, wantedTypes, visited)))).flat());
      }
    }
    if (!wantedTypes.has(descriptor.mediaType)) return copies;
    const wanted = content ?? { descriptor, data: await withErrorPrefix('failed to perform "Fetch" on source', () => this.#fetch(descriptor)) };
    await withErrorPrefix('failed to perform "Push" on destination', () => verifyContent(wanted));
    return [...copies, wanted];
  }

  async #fetchManifest(reference: string): Promise<Content> {
    checkReference(reference);
    const response = await this.#send("GET", `${this.#url}/manifests/${reference}`, { Accept: manifestTypes.join(", ") });
    return { descriptor: this.#describeManifest(response, reference), data: response.body };
  }

  #describeManifest(response: HttpResponse, reference: string): Descriptor {
    const { method } = response.request;
    if (response.statusCode === 404) throw new NotFoundError(formatRegistryReference({ ...this.#reference, reference }));
    if (response.statusCode !== 200) throw createResponseError(response);
    const request = describeRequest(response);
    const mediaType = getMediaType(response);
    if (mediaType === "") throw new Error(`${request}: invalid response \`Content-Type\` header; mime: no media type`);
    const size = method === "HEAD" ? getContentLength(response) : response.body.length;
    if (size === undefined) throw new Error(`${request}: unknown response Content-Length`);

    const expectedDigest = describeInvalidDigest(reference) === undefined ? reference : undefined;
    const receivedDigest = getHeader(response, digestHeader);
    const problem = receivedDigest === undefined ? undefined : describeInvalidDigest(receivedDigest);
    if (problem !== undefined) throw new Error(`${request}: invalid response header value: \`${digestHeader}: ${receivedDigest}\`; ${problem}`);
    const digest = receivedDigest ?? (method === "HEAD" ? expectedDigest : getSha256Digest(response.body));
    if (digest === undefined) throw new Error(`HTTP HEAD request missing required header ${quoteGoString(digestHeader)}`);
    if (expectedDigest !== undefined) checkDigest(response, digest, expectedDigest);
    return { mediaType, digest, size };
  }

  async #fetch(descriptor: Descriptor): Promise<Buffer> {
    const { digest, mediaType, size } = descriptor;
    const isManifest = manifestTypes.includes(mediaType);
    checkReference(digest, true);
    const response = await this.#send("GET", this.#getContentUrl(descriptor), isManifest ? { Accept: mediaType } : {});
    if (response.statusCode === 404) throw new NotFoundError(digest);
    if (response.statusCode !== 200) throw createResponseError(response);
    const receivedType = getMediaType(response);
    if (isManifest && receivedType !== mediaType) {
      throw new Error(`${describeRequest(response)}: mismatch response Content-Type ${quoteGoString(receivedType)}: expect ${quoteGoString(mediaType)}`);
    }
    if ((getContentLength(response) ?? size) !== size) throw new Error(`${describeRequest(response)}: mismatch Content-Length`);
    checkDigestHeader(response, digest);
    return response.body;
  }

  async #exists(descriptor: Descriptor): Promise<boolean> {
    const isManifest = manifestTypes.includes(descriptor.mediaType);
    return withErrorPrefix('failed to perform "Exists" on destination', async () => {
      const response = await this.#send("HEAD", this.#getContentUrl(descriptor), isManifest ? { Accept: manifestTypes.join(", ") } : {}, undefined, "pull,push");
      if (response.statusCode === 404) return false;
      if (response.statusCode !== 200) throw createResponseError(response);
      if (getContentLength(response) === undefined) throw new Error(`${describeRequest(response)}: unknown response Content-Length`);
      checkDigestHeader(response, descriptor.digest);
      return true;
    });
  }

  async #uploadBlob({ descriptor, data }: Content): Promise<void> {
    const started = await this.#send("POST", `${this.#url}/blobs/uploads/`);
    if (started.statusCode !== 202) throw createResponseError(started);
    const { Authorization } = started.request.headers;
    const response = await this.#send(
      "PUT",
      getUploadUrl(started, descriptor.digest),
      { "Content-Type": "application/octet-stream", ...(Authorization === undefined ? {} : { Authorization }) },
      data,
    );
    if (response.statusCode !== 201) throw createResponseError(response);
  }

  #getContentUrl({ digest, mediaType }: Descriptor): string {
    return `${this.#url}/${manifestTypes.includes(mediaType) ? "manifests" : "blobs"}/${digest}`;
  }

  #send(
    method: "GET" | "HEAD" | "POST" | "PUT",
    url: string,
    headers: Readonly<Record<string, string>> = {},
    body?: Buffer,
    actions = method === "GET" || method === "HEAD" ? "pull" : "pull,push",
  ): Promise<HttpResponse> {
    return this.#client.send({
      url,
      method,
      headers,
      scopes: [`repository:${this.#reference.repository}:${actions}`],
      ...(method === "GET" && url.startsWith(`${this.#url}/blobs/`) ? { maxBytes: MAX_CHART_BYTES } : {}),
      ...(body === undefined ? {} : { body }),
    });
  }
}

/** @internal */
export class NotFoundError extends Error {
  constructor(name: string) {
    super(`${name}: not found`);
    this.name = "NotFoundError";
  }
}

export function createContent(mediaType: string, data: Buffer): Content {
  return { descriptor: { mediaType, digest: getSha256Digest(data), size: data.length }, data };
}

/** Reads a manifest or an index. The fields of all kinds of manifests are allowed. */
export function decodeManifest(data: Buffer): Manifest {
  return (decodeJsonValue(parseGoJson(data.toString()), manifestType) ?? {}) as Manifest;
}

/** Lists the content that a manifest or an index refers to. */
function getSuccessors({ descriptor, data }: Content): readonly Descriptor[] {
  const { subject, config, layers = [], manifests = [], blobs = [] } = decodeManifest(data);
  const listsByType: Readonly<Record<string, readonly Partial<Descriptor>[]>> = {
    [dockerManifestType]: [config ?? {}, ...layers],
    [dockerManifestListType]: manifests,
    [imageManifestType]: [...(subject ? [subject] : []), config ?? {}, ...layers],
    [imageIndexType]: [...(subject ? [subject] : []), ...manifests],
    [artifactManifestType]: [...(subject ? [subject] : []), ...blobs],
  };
  return (listsByType[descriptor.mediaType] ?? []).map((successor) => toDescriptor(successor));
}

export function toDescriptor(fields: Partial<Descriptor> | null): Descriptor {
  return { mediaType: "", digest: "", size: 0, ...fields };
}

function verifyContent({ descriptor: { digest, size }, data }: Content): void {
  if (size < 0) throw new Error("invalid descriptor size");
  if (data.length < size) throw new Error(`read failed: expected content size of ${size}, got ${data.length}, for digest ${digest}: unexpected EOF`);
  if (data.length > size) throw new Error("trailing data");
  if (createHash(digest.slice(0, digest.indexOf(":"))).update(data).digest("hex") !== digest.slice(digest.indexOf(":") + 1)) throw new Error("mismatched digest");
}

function getSha256Digest(data: Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function getHeader({ headers }: HttpResponse, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return (Array.isArray(value) ? value[0] : value) || undefined;
}

function getMediaType(response: HttpResponse): string {
  return (getHeader(response, "Content-Type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function checkDigestHeader(response: HttpResponse, expected: string): void {
  const received = getHeader(response, digestHeader);
  if (received === undefined) return;
  if (describeInvalidDigest(received) !== undefined) throw new Error(`${describeRequest(response)}: invalid response header: \`${digestHeader}: ${received}\``);
  checkDigest(response, received, expected);
}

function checkDigest(response: HttpResponse, received: string, expected: string): void {
  if (received === expected) return;
  throw new Error(`${describeRequest(response)}: invalid response; digest mismatch in ${digestHeader}: received ${quoteGoString(received)} when expecting ${quoteGoString(expected)}`);
}

function getNextPage(response: HttpResponse): string | undefined {
  const link = getHeader(response, "Link");
  if (link === undefined) return undefined;
  const end = link.indexOf(">");
  if (!link.startsWith("<") || end < 0) throw new Error(`invalid next link ${quoteGoString(link)}: missing '${link.startsWith("<") ? ">" : "<"}'`);
  const { url } = response.request;
  const next = new URL(link.slice(1, end), url);
  if (!isSameOrigin(next, new URL(url))) throw new Error(`invalid next link ${quoteGoString(link.slice(1, end))}: not the same origin as ${quoteGoString(url)}`);
  return next.href;
}

/** Where to send a blob. It must be on the same host, because the credentials of the registry go there too. */
function getUploadUrl(response: HttpResponse, digest: string): string {
  const location = getHeader(response, "Location");
  if (location === undefined) throw new Error("http: no Location header in response");
  const from = new URL(response.request.url);
  let to: URL;
  try {
    to = new URL(location, from);
  } catch (error) {
    throw new Error(`failed to parse Location header ${quoteGoString(location)}: ${errorMessage(error)}`, { cause: error });
  }
  const getPort = ({ port, protocol }: URL): string => port || (protocol === "https:" ? "443" : "80");
  if (to.hostname !== from.hostname || getPort(to) !== getPort(from)) {
    throw new Error(`blob upload Location ${quoteGoString(to.host)} is on a different host than the registry ${quoteGoString(from.host)}`);
  }
  if (from.protocol === "https:" && to.protocol !== "https:") throw new Error(`blob upload Location ${quoteGoString(to.host)} downgrades scheme from https`);
  to.searchParams.set("digest", digest);
  return to.href;
}
