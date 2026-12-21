import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export type HelmContentCacheKind = "chart" | "provenance";

export function sha256ContentDigest(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function readCachedContent(
  root: string,
  digest: string,
  kind: HelmContentCacheKind,
): Promise<Buffer | undefined> {
  const normalizedDigest = normalizeSha256Digest(digest);
  if (normalizedDigest === undefined) return undefined;
  let content: Buffer;
  try {
    content = await readFile(cacheFilePath(root, normalizedDigest, kind));
  } catch (error) {
    if (isMissingCacheFile(error)) return undefined;
    throw error;
  }
  if (content.length === 0) return undefined;
  if (kind === "chart" && sha256ContentDigest(content) !== normalizedDigest) return undefined;
  return content;
}

export async function writeCachedContent(
  root: string,
  digest: string,
  content: Buffer,
  kind: HelmContentCacheKind,
): Promise<string> {
  const normalizedDigest = normalizeSha256Digest(digest);
  if (normalizedDigest === undefined) throw new Error(`invalid SHA-256 content digest ${JSON.stringify(digest)}`);
  if (kind === "chart" && sha256ContentDigest(content) !== normalizedDigest) {
    throw new Error(`chart content does not match cache digest ${normalizedDigest}`);
  }
  const destination = cacheFilePath(root, normalizedDigest, kind);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o755 });
  const temporaryPath = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, { mode: 0o644, flag: "wx" });
    await rename(temporaryPath, destination);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return destination;
}

function cacheFilePath(root: string, digest: string, kind: HelmContentCacheKind): string {
  const extension = kind === "chart" ? ".chart" : ".prov";
  return path.join(root, digest.slice(0, 2), `${digest}${extension}`);
}

function normalizeSha256Digest(digest: string): string | undefined {
  const normalized = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return /^[\da-f]{64}$/iu.test(normalized) ? normalized.toLowerCase() : undefined;
}

function isMissingCacheFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
