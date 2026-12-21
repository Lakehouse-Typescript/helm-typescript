import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as openpgp from "openpgp";
import { parseYamlDocument } from "./yaml.js";

export interface ChartVerificationResult {
  readonly signedBy: readonly string[];
  readonly fingerprint: string;
  readonly fileHash: string;
  readonly fileName: string;
}

export interface VerifyChartOptions {
  readonly provenancePath?: string;
  readonly keyringPath?: string;
}

export interface SignProvenanceOptions {
  readonly keyringPath?: string;
  readonly key?: string;
  readonly passphrase?: string;
  readonly passphraseFetcher?: (keyName: string) => Promise<string>;
}

export function defaultKeyringPath(): string {
  const gnupgHome = process.env.GNUPGHOME ?? path.join(os.homedir(), ".gnupg");
  const legacyKeyring = path.join(gnupgHome, "pubring.gpg");
  if (pathExistsOrHasNonMissingError(legacyKeyring)) return legacyKeyring;
  const keybox = path.join(gnupgHome, "pubring.kbx");
  if (pathExistsOrHasNonMissingError(keybox)) return keybox;
  return legacyKeyring;
}

function pathExistsOrHasNonMissingError(filePath: string): boolean {
  try {
    statSync(filePath);
    return true;
  } catch (error) {
    return typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT";
  }
}

export async function verifyChart(
  chartPath: string,
  options: VerifyChartOptions = {},
): Promise<ChartVerificationResult> {
  let chartStats;
  try {
    chartStats = await stat(chartPath);
  } catch (error) {
    throw new Error(helmStatError(error, chartPath), { cause: error });
  }
  if (chartStats.isDirectory()) throw new Error("unpacked charts cannot be verified");
  if (path.extname(chartPath).toLowerCase() !== ".tgz") throw new Error("chart must be a tgz file");

  const provenancePath = options.provenancePath ?? `${chartPath}.prov`;
  let provenanceStats;
  try {
    provenanceStats = await stat(provenancePath);
  } catch (error) {
    throw new Error(`could not load provenance file ${provenancePath}: ${helmStatError(error, provenancePath)}`, { cause: error });
  }
  if (!provenanceStats.isFile()) throw new Error(`could not load provenance file ${provenancePath}: not a regular file`);

  const keyringPath = options.keyringPath ?? defaultKeyringPath();
  const [archive, provenance] = await Promise.all([readFile(chartPath), readFile(provenancePath)]);
  return verifyChartBytes(archive, provenance, path.basename(chartPath), keyringPath);
}

export async function verifyChartBytes(
  archive: Uint8Array,
  provenance: Uint8Array,
  fileName: string,
  keyringPath = defaultKeyringPath(),
): Promise<ChartVerificationResult> {
  let keys: openpgp.PublicKey[];
  try {
    keys = await readPublicKeys(keyringPath);
  } catch (error) {
    throw new Error(`failed to load keyring: ${errorMessage(error)}`, { cause: error });
  }

  let message: openpgp.CleartextMessage;
  try {
    message = await openpgp.readCleartextMessage({ cleartextMessage: Buffer.from(provenance).toString("utf8") });
  } catch (error) {
    throw new Error("signature block not found", { cause: error });
  }

  let verification: Awaited<ReturnType<typeof openpgp.verify>>;
  let validSignature: (typeof verification.signatures)[number] | undefined;
  try {
    verification = await openpgp.verify({ message, verificationKeys: keys });
    if (verification.signatures.length === 0) throw new Error("openpgp: signature made by unknown entity");
    validSignature = verification.signatures[0];
    const signer = keys.find((key) => key.getKeyIDs().some((keyId) => keyId.toHex() === validSignature?.keyID.toHex()));
    if (!signer) throw new Error("openpgp: signature made by unknown entity");
    await Promise.all(verification.signatures.map((signature) => signature.verified));
  } catch (error) {
    const signer = validSignature && keys.find((key) => key.getKeyIDs().some((keyId) => keyId.toHex() === validSignature?.keyID.toHex()));
    if (errorMessage(error).includes("Signed digest did not match") && signer) {
      const algorithm = signer.getAlgorithmInfo().algorithm;
      const family = algorithm.startsWith("rsa") ? "RSA" : algorithm.toLowerCase() === "eddsa" ? "EdDSA" : algorithm.toUpperCase();
      throw new Error(`openpgp: invalid signature: ${family} verification failure`, { cause: error });
    }
    throw new Error(errorMessage(error), { cause: error });
  }

  if (!validSignature) throw new Error("signature block not found");
  const signer = keys.find((key) => key.getKeyIDs().some((keyId) => keyId.toHex() === validSignature.keyID.toHex()));
  if (!signer) throw new Error("signature signer was not found in the keyring");

  const separator = "\n...\n";
  const signedText = message.getText();
  const separatorIndex = signedText.indexOf(separator);
  if (separatorIndex < 0) throw new Error("message block must have at least two parts");
  const checksums = parseYamlDocument(signedText.slice(separatorIndex + separator.length), "provenance checksums");
  const files = isRecord(checksums) && isRecord(checksums.files) ? checksums.files : undefined;
  const expectedHash = files?.[fileName];
  if (typeof expectedHash !== "string") {
    throw new Error(`provenance does not contain a SHA for a file named ${JSON.stringify(fileName)}`);
  }

  const fileHash = `sha256:${createHash("sha256").update(archive).digest("hex")}`;
  if (expectedHash !== fileHash) {
    throw new Error(`sha256 sum does not match for ${fileName}: ${JSON.stringify(expectedHash)} != ${JSON.stringify(fileHash)}`);
  }

  return {
    signedBy: signer.getUserIDs(),
    fingerprint: signer.getFingerprint().toUpperCase(),
    fileHash,
    fileName,
  };
}

export async function signProvenanceBytes(
  archive: Uint8Array,
  fileName: string,
  metadataYaml: string,
  options: SignProvenanceOptions = {},
): Promise<string> {
  const keyringPath = options.keyringPath ?? defaultKeyringPath();
  let keyringData: Buffer;
  try {
    keyringData = await readFile(keyringPath);
  } catch (error) {
    throw new Error(`failed to load keyring: ${helmOpenError(error, keyringPath)}`, { cause: error });
  }

  let keys: openpgp.Key[];
  try {
    if (isKeybox(keyringData)) throw new Error("keybox contains public keys only; provide an armored private keyring");
    keys = await readKeyringBytes(keyringData);
  } catch (error) {
    throw new Error(`failed to load signing keys: ${errorMessage(error)}`, { cause: error });
  }
  const privateKeys = keys.filter((key): key is openpgp.PrivateKey => key.isPrivate());
  if (privateKeys.length === 0) throw new Error("private key not found; provide a keyring with secret keys");
  const signingKey = selectSigningKey(privateKeys, options.key);
  let unlockedKey = signingKey;
  if (!signingKey.isDecrypted()) {
    const passphrase = options.passphrase ?? await options.passphraseFetcher?.(signingKey.getUserIDs()[0] ?? "Unknown");
    if (passphrase === undefined) throw new Error("private key is encrypted; provide --passphrase-file");
    unlockedKey = await openpgp.decryptKey({ privateKey: signingKey, passphrase });
  }

  const digest = createHash("sha256").update(archive).digest("hex");
  const checksumYaml = `files:\n  ${JSON.stringify(fileName)}: sha256:${digest}\n`;
  const messageText = `${metadataYaml.trimEnd()}\n...\n${checksumYaml}`;
  const message = await openpgp.createCleartextMessage({ text: messageText });
  return openpgp.sign({
    message,
    signingKeys: unlockedKey,
    format: "armored",
    config: { preferredHashAlgorithm: openpgp.enums.hash.sha512 },
  });
}

function selectSigningKey(keys: readonly openpgp.PrivateKey[], requested?: string): openpgp.PrivateKey {
  if (requested === undefined || requested === "") {
    if (keys.length === 1) return keys[0] as openpgp.PrivateKey;
    throw new Error("multiple private keys found; specify the key with --key");
  }
  const normalized = requested.toUpperCase();
  const exact = keys.filter((key) => key.getFingerprint().toUpperCase() === normalized || key.getKeyID().toHex().toUpperCase() === normalized || key.getUserIDs().includes(requested));
  if (exact.length === 1) return exact[0] as openpgp.PrivateKey;
  if (exact.length > 1) throw new Error(`more than one private key matches ${JSON.stringify(requested)}`);
  const partial = keys.filter((key) => key.getUserIDs().some((userId) => userId.includes(requested)));
  if (partial.length === 1) return partial[0] as openpgp.PrivateKey;
  if (partial.length > 1) throw new Error(`more than one private key matches ${JSON.stringify(requested)}`);
  throw new Error(`private key ${JSON.stringify(requested)} was not found`);
}

async function readPublicKeys(keyringPath: string): Promise<openpgp.PublicKey[]> {
  let data: Buffer;
  try {
    data = await readFile(keyringPath);
  } catch (error) {
    throw new Error(helmOpenError(error, keyringPath), { cause: error });
  }
  const parsed = isKeybox(data) ? await openpgp.readKeys({ binaryKeys: keyboxPublicKeys(data) }) : await readKeyringBytes(data);
  if (parsed.length === 0) throw new Error("no keys found");
  return parsed.map((key) => key.toPublic());
}

async function readKeyringBytes(data: Buffer): Promise<openpgp.Key[]> {
  const text = data.toString("utf8");
  if (text.trimStart().startsWith("-----BEGIN PGP")) {
    const blocks = [...text.matchAll(/-----BEGIN PGP (PUBLIC|PRIVATE) KEY BLOCK-----[\s\S]*?-----END PGP \1 KEY BLOCK-----/gu)];
    const keys: openpgp.Key[] = [];
    for (const block of blocks) {
      const armoredKey = block[0];
      if (!armoredKey) continue;
      const imported = block[1] === "PRIVATE"
        ? await openpgp.readPrivateKeys({ armoredKeys: armoredKey })
        : await openpgp.readKeys({ armoredKeys: armoredKey });
      keys.push(...imported);
    }
    if (keys.length === 0) throw new Error("no keys found");
    return keys;
  }

  try {
    return await openpgp.readKeys({ binaryKeys: data });
  } catch (publicKeyError) {
    try {
      return await openpgp.readPrivateKeys({ binaryKeys: data });
    } catch {
      throw publicKeyError;
    }
  }
}

function isKeybox(data: Uint8Array): boolean {
  return data.length >= 12 && data[4] === 1 && Buffer.from(data.slice(8, 12)).toString("ascii") === "KBXf";
}

function keyboxPublicKeys(data: Uint8Array): Uint8Array {
  const keyblocks: Buffer[] = [];
  let offset = 0;
  while (offset < data.length) {
    const remaining = data.length - offset;
    if (remaining < 5) throw new Error(`truncated blob header at offset ${offset}`);
    const blobLength = readUInt32(data, offset);
    if (blobLength < 5) throw new Error(`invalid blob length ${blobLength} at offset ${offset}`);
    if (blobLength > remaining) throw new Error(`blob at offset ${offset} has length ${blobLength} exceeding the ${remaining} remaining bytes`);
    const blob = data.subarray(offset, offset + blobLength);
    if (blob[4] === 2) {
      if (blob.length < 16) throw new Error(`OpenPGP blob at offset ${offset} is too short`);
      const flags = readUInt16(blob, 6);
      const keyblockOffset = readUInt32(blob, 8);
      const keyblockLength = readUInt32(blob, 12);
      if (keyblockOffset + keyblockLength > blob.length) throw new Error(`OpenPGP blob at offset ${offset} has an out-of-range keyblock`);
      if ((flags & 0x0002) === 0) keyblocks.push(Buffer.from(blob.subarray(keyblockOffset, keyblockOffset + keyblockLength)));
    }
    offset += blobLength;
  }
  if (keyblocks.length === 0) throw new Error("keybox contains no OpenPGP keys");
  return Buffer.concat(keyblocks);
}

function readUInt16(data: Uint8Array, offset: number): number {
  return (data[offset] ?? 0) * 0x100 + (data[offset + 1] ?? 0);
}

function readUInt32(data: Uint8Array, offset: number): number {
  return (data[offset] ?? 0) * 0x1000000 +
    (data[offset + 1] ?? 0) * 0x10000 +
    (data[offset + 2] ?? 0) * 0x100 +
    (data[offset + 3] ?? 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function helmStatError(error: unknown, filePath: string): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const reason = error.code === "ENOENT"
      ? "no such file or directory"
      : error.code === "ENOTDIR"
        ? "not a directory"
        : error.code === "EACCES"
          ? "permission denied"
          : undefined;
    if (reason) return `stat ${filePath}: ${reason}`;
  }
  return errorMessage(error);
}

function helmOpenError(error: unknown, filePath: string): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const reason = error.code === "ENOENT"
      ? "no such file or directory"
      : error.code === "ENOTDIR"
        ? "not a directory"
        : error.code === "EACCES"
          ? "permission denied"
          : undefined;
    if (reason) return `open ${filePath}: ${reason}`;
  }
  return errorMessage(error);
}
