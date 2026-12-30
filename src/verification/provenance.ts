import path from "node:path";
import { getFileStatus, readFile, withErrorPrefix } from "../compat/go-errors.js";
import { defaultKeyringPath } from "./keyring-path.js";
import { readKeyring } from "./keyring.js";
import { findSigningKey, signArchive, unlockSigningKey, verifySignedArchive } from "./signed-archives.js";

export { defaultKeyringPath } from "./keyring-path.js";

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
  /** Text from the name of the key, or its fingerprint. Without it the only private key is used. */
  readonly key?: string;
  readonly passphrase?: string;
  readonly passphraseFetcher?: (keyName: string) => Promise<string>;
}

export async function verifyChart(
  chartPath: string,
  { provenancePath = `${chartPath}.prov`, keyringPath = defaultKeyringPath() }: VerifyChartOptions = {},
): Promise<ChartVerificationResult> {
  if ((await getFileStatus(chartPath)).isDirectory()) throw new Error("unpacked charts cannot be verified");
  if (path.extname(chartPath).toLowerCase() !== ".tgz") throw new Error("chart must be a tgz file");
  await withErrorPrefix(`could not load provenance file ${provenancePath}`, () => getFileStatus(provenancePath));

  const keys = await withErrorPrefix("failed to load keyring", () => readKeyring(keyringPath));
  const archive = await withErrorPrefix("failed to read chart archive", () => readFile(chartPath));
  const provenance = await withErrorPrefix("failed to read provenance file", () => readFile(provenancePath));
  return verifySignedArchive(archive, provenance, path.basename(chartPath), keys);
}

export function formatVerification({ signedBy, fingerprint, fileHash }: ChartVerificationResult, subject = "Chart"): string {
  return `${signedBy.map((identity) => `Signed by: ${identity}\n`).join("")}Using Key With Fingerprint: ${fingerprint}\n${subject} Hash Verified: ${fileHash}\n`;
}

export async function verifyChartBytes(
  archive: Uint8Array,
  provenance: Uint8Array,
  fileName: string,
  keyringPath = defaultKeyringPath(),
): Promise<ChartVerificationResult> {
  const keys = await withErrorPrefix("failed to load keyring", () => readKeyring(keyringPath));
  return verifySignedArchive(archive, provenance, fileName, keys);
}

/** Signs an archive with a key from a keyring. The result is the text of its ".prov" file. */
export async function signProvenanceBytes(
  archive: Uint8Array,
  fileName: string,
  metadataYaml: string,
  options: SignProvenanceOptions = {},
): Promise<string> {
  return signArchive(archive, fileName, metadataYaml, await unlockSigningKey(await findSigningKey(options), options));
}
