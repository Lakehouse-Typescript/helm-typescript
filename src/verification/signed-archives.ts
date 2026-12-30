import { createHash } from "node:crypto";
import type * as OpenPgp from "openpgp";
import { decodeHelmYaml, goStringMap, type GoStructType } from "../compat/encoding/go-decode.js";
import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { defaultKeyringPath } from "./keyring-path.js";
import { readKeyring } from "./keyring.js";
import type { ChartVerificationResult, SignProvenanceOptions } from "./provenance.js";
import { stringifyYaml } from "../yaml.js";

/* Signs and checks archives with OpenPGP keys. This is apart from provenance.ts so that the public types don't need those of openpgp. */

/** Checks that the provenance is signed by one of the keys and holds the hash of the archive. */
export async function verifySignedArchive(
  archive: Uint8Array,
  provenance: Uint8Array,
  fileName: string,
  keys: readonly OpenPgp.Key[],
): Promise<ChartVerificationResult> {
  const message = await readSignedMessage(provenance);
  if (message === undefined) throw new Error("signature block not found");
  const signer = await verifySignature(message, keys);

  const files = readChecksums(message.getText());
  const expectedHash = Object.hasOwn(files, fileName) ? files[fileName] : undefined;
  if (expectedHash === undefined) throw new Error(`provenance does not contain a SHA for a file named ${quoteGoString(fileName)}`);
  const fileHash = hashArchive(archive);
  if (expectedHash !== fileHash) {
    throw new Error(`sha256 sum does not match for ${fileName}: ${quoteGoString(expectedHash)} != ${quoteGoString(fileHash)}`);
  }
  return { signedBy: signer.getUserIDs(), fingerprint: signer.getFingerprint().toUpperCase(), fileHash, fileName };
}

export function hashArchive(archive: Uint8Array): string {
  return `sha256:${createHash("sha256").update(archive).digest("hex")}`;
}

/** Reads a provenance file without checking who signed it. The result is undefined when it is not a signed message. */
export async function readSignedMessage(provenance: Uint8Array): Promise<OpenPgp.CleartextMessage | undefined> {
  const openpgp = await import("openpgp");
  try {
    return await openpgp.readCleartextMessage({ cleartextMessage: Buffer.from(provenance).toString("utf8") });
  } catch {
    return undefined;
  }
}

const checksumsType: GoStructType = {
  kind: "struct",
  name: "SumCollection",
  type: "provenance.SumCollection",
  fields: { files: goStringMap, images: goStringMap },
};

/** Reads the file hashes, which follow the metadata in the signed text. */
export function readChecksums(signedText: string): Readonly<Record<string, string>> {
  const checksums = signedText.split("\n...\n")[1];
  if (checksums === undefined) throw new Error("message block must have at least two parts");
  return (decodeHelmYaml(checksums, checksumsType) as { readonly files?: Readonly<Record<string, string>> } | null)?.files ?? {};
}

/** Checks the first signature that one of the keys made. */
async function verifySignature(message: OpenPgp.CleartextMessage, keys: readonly OpenPgp.Key[]): Promise<OpenPgp.Key> {
  const openpgp = await import("openpgp");
  const publicKeys = keys.map((key) => key.toPublic());
  const { signatures } = await openpgp.verify({ message, verificationKeys: publicKeys });
  for (const { keyID, verified } of signatures) {
    const signer = publicKeys.find((key) => key.getKeyIDs().some((id) => id.equals(keyID)));
    if (signer === undefined) {
      verified.catch(() => undefined);
      continue;
    }
    try {
      await verified;
      await signer.getSigningKey(keyID, new Date());
    } catch (error) {
      throw new Error(describeInvalidSignature(errorMessage(error), signer), { cause: error });
    }
    return signer;
  }
  throw new Error("openpgp: signature made by unknown entity");
}

/** Says why a signature is not valid in the words of the library that Helm uses. */
function describeInvalidSignature(problem: string, signer: OpenPgp.Key): string {
  if (/digest did not match|verification failed/iu.test(problem)) {
    const { algorithm } = signer.getAlgorithmInfo();
    const family = algorithm.startsWith("rsa") ? "RSA" : /^ed(?:dsa|25519|448)/iu.test(algorithm) ? "EdDSA" : algorithm.toUpperCase();
    return `openpgp: invalid signature: ${family} verification failure`;
  }
  if (/revoked/iu.test(problem)) return "openpgp: signature made by revoked key";
  if (/key is expired/iu.test(problem)) return "openpgp: key expired";
  if (/signature is expired/iu.test(problem)) return "openpgp: signature expired";
  return problem;
}

/** Finds the key that signs packages. */
export async function findSigningKey({ keyringPath = defaultKeyringPath(), key = "" }: SignProvenanceOptions = {}): Promise<OpenPgp.Key | undefined> {
  const keys = await readKeyring(keyringPath);
  return key === "" ? findOnlyPrivateKey(keys) : findKey(keys, key);
}

/** Decrypts a key when it has a passphrase. */
export async function unlockSigningKey(key: OpenPgp.Key | undefined, options: SignProvenanceOptions = {}): Promise<OpenPgp.PrivateKey> {
  if (key === undefined) throw new Error("private key not found");
  if (!key.isPrivate()) throw new Error("provided key is not a private key. Try providing a keyring with secret keys");
  if (key.isDecrypted()) return key;

  const passphrase = options.passphrase ?? await options.passphraseFetcher?.(key.getUserIDs()[0] ?? "Unknown");
  if (passphrase === undefined) throw new Error("private key is encrypted and no passphrase was given");
  const openpgp = await import("openpgp");
  try {
    return await openpgp.decryptKey({ privateKey: key, passphrase });
  } catch (error) {
    throw new Error("openpgp: invalid data: private key checksum failure", { cause: error });
  }
}

function findKey(keys: readonly OpenPgp.Key[], text: string): OpenPgp.Key | undefined {
  const exact = keys.find((key) => key.getUserIDs().includes(text));
  if (exact) return exact;
  const candidates = keys.flatMap((key) => key.getUserIDs().filter((name) => name.includes(text)).map(() => key));
  if (candidates.length > 1) throw new Error(`more than one key contain the id ${quoteGoString(text)}`);
  const id = text.replace(/^0x/iu, "").toLowerCase();
  return candidates[0] ?? keys.find((key) => [key.getFingerprint(), key.getKeyID().toHex()].includes(id));
}

function findOnlyPrivateKey(keys: readonly OpenPgp.Key[]): OpenPgp.Key | undefined {
  const privateKeys = keys.filter((key) => key.isPrivate());
  if (privateKeys.length > 1) throw new Error("the keyring has more than one private key; choose one with --key");
  return privateKeys[0];
}

/** Signs the metadata and the hash of an archive with a key that is already unlocked. */
export async function signArchive(archive: Uint8Array, fileName: string, metadataYaml: string, signingKey: OpenPgp.PrivateKey): Promise<string> {
  const openpgp = await import("openpgp");
  const text = `${metadataYaml}\n...\n${stringifyYaml({ files: { [fileName]: hashArchive(archive) } })}`;
  const signed = await openpgp.sign({
    message: await openpgp.createCleartextMessage({ text }),
    signingKeys: signingKey,
    format: "armored",
    config: { preferredHashAlgorithm: openpgp.enums.hash.sha512 },
  });
  return signed.replaceAll("\r\n", "\n").trimEnd();
}
