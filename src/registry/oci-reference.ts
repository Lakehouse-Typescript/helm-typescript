import { parseGoRequestUrl } from "../compat/encoding/go-url.js";
import { quoteGoString } from "../compat/go-quote.js";

/** The name of something in a registry, such as "ghcr.io/charts/web:1.0.0". */
export interface RegistryReference {
  readonly registry: string;
  readonly repository: string;
  /** A tag or a digest, or empty. */
  readonly reference: string;
}

/** A chart in a registry. Unlike other references it can have a tag and a digest. */
export interface ChartReference {
  readonly registry: string;
  readonly repository: string;
  readonly tag: string;
  readonly digest: string;
}

const scheme = "oci://";
const repositoryPattern = /^[a-z\d]+(?:(?:[._]|__|-+)[a-z\d]+)*(?:\/[a-z\d]+(?:(?:[._]|__|-+)[a-z\d]+)*)*$/u;
const tagPattern = /^\w[\w.-]{0,127}$/u;
const digestPattern = /^[a-z\d]+(?:[.+_-][a-z\d]+)*:[a-zA-Z\d=_-]+$/u;
const digestLengths: Readonly<Record<string, number>> = { sha256: 64, sha384: 96, sha512: 128 };

export function isOciUrl(url: string): boolean {
  return url.startsWith(scheme);
}

/** Reads a chart reference with or without "oci://". A tag cannot hold a "+", so Helm writes "_" in its place. */
export function parseChartReference(text: string): ChartReference {
  let name = isOciUrl(text) ? text.slice(scheme.length) : text;
  const at = name.lastIndexOf("@");
  const digest = at < 0 ? "" : name.slice(at + 1);
  if (at >= 0) name = name.slice(0, at);
  const lastPart = name.slice(name.lastIndexOf(":") + 1);
  if (name.includes(":") && lastPart !== "" && !lastPart.includes("/")) name = name.replaceAll(lastPart, lastPart.replaceAll("+", "_"));
  const { registry, repository, reference } = parseRegistryReference(name);
  return { registry, repository, tag: reference, digest };
}

export function formatChartReference({ registry, repository, tag, digest }: ChartReference): string {
  return `${registry}/${repository}${tag === "" ? `@${digest}` : `:${tag}`}`;
}

export function parseRegistryReference(text: string): RegistryReference {
  const slash = text.indexOf("/");
  if (slash < 0) throw invalidReference("missing registry or repository");
  const registry = text.slice(0, slash);
  const path = text.slice(slash + 1);
  const at = path.indexOf("@");
  const name = at < 0 ? path : path.slice(0, at);
  const colon = name.indexOf(":");
  const repository = colon < 0 ? name : name.slice(0, colon);
  const tag = colon < 0 ? "" : name.slice(colon + 1);
  const reference = at < 0 ? tag : path.slice(at + 1);

  checkRegistryName(registry);
  if (!repositoryPattern.test(repository)) throw invalidReference(`invalid repository ${quoteGoString(repository)}`);
  if (reference !== "") checkReference(reference, at >= 0);
  return { registry, repository, reference };
}

export function formatRegistryReference({ registry, repository, reference }: RegistryReference): string {
  if (reference === "") return `${registry}/${repository}`;
  return `${registry}/${repository}${describeInvalidDigest(reference) === undefined ? "@" : ":"}${reference}`;
}

export function checkRegistryName(registry: string): void {
  let host = "";
  try {
    ({ host } = parseGoRequestUrl(`dummy://${registry}`));
  } catch {
    // Reported below.
  }
  if (host === "" || host !== registry) throw invalidReference(`invalid registry ${quoteGoString(registry)}`);
}

export function checkReference(reference: string, isDigest = reference.includes(":")): void {
  if (!isDigest) {
    if (!tagPattern.test(reference)) throw invalidReference(`invalid tag ${quoteGoString(reference)}`);
    return;
  }
  const problem = describeInvalidDigest(reference);
  if (problem !== undefined) throw invalidReference(`invalid digest ${quoteGoString(reference)}: ${problem}`);
}

/** Explains why a text is not a digest like "sha256:…", or returns undefined when it is one. */
export function describeInvalidDigest(text: string): string | undefined {
  if (!digestPattern.test(text)) return "invalid checksum digest format";
  const colon = text.indexOf(":");
  const length = digestLengths[text.slice(0, colon)];
  if (length === undefined) return "unsupported digest algorithm";
  const hash = text.slice(colon + 1);
  if (hash.length !== length) return "invalid checksum digest length";
  return /^[a-f\d]+$/u.test(hash) ? undefined : "invalid checksum digest format";
}

/** The host that serves a registry. */
export function getRegistryHost(registry: string): string {
  return registry === "docker.io" ? "registry-1.docker.io" : registry;
}

function invalidReference(problem: string): Error {
  return new Error(`invalid reference: ${problem}`);
}
