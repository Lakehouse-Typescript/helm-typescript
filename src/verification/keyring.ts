import type * as OpenPgp from "openpgp";
import { errorMessage, readFile } from "../compat/go-errors.js";

/** Reads the keys of a keyring: a GnuPG "pubring.gpg" or "pubring.kbx" file, or armored text. */
export async function readKeyring(filePath: string): Promise<OpenPgp.Key[]> {
  const data = await readFile(filePath);
  const openpgp = await import("openpgp");
  if (isKeybox(data)) {
    try {
      return await openpgp.readKeys({ binaryKeys: readKeyboxKeys(data) });
    } catch (error) {
      throw new Error(`reading keybox ${filePath}: ${errorMessage(error)}`, { cause: error });
    }
  }
  const text = data.toString("utf8");
  if (text.trimStart().startsWith("-----BEGIN PGP")) {
    try {
      return await readArmoredKeys(text);
    } catch (error) {
      throw new Error(`reading armored keyring ${filePath}: ${errorMessage(error)}`, { cause: error });
    }
  }
  if (data.length === 0) return [];
  return openpgp.readKeys({ binaryKeys: data });
}

/** Reads every armored block, so keyrings made by joining several exports work. */
async function readArmoredKeys(text: string): Promise<OpenPgp.Key[]> {
  const openpgp = await import("openpgp");
  const keys: OpenPgp.Key[] = [];
  for (const [block, type] of text.matchAll(/-----BEGIN PGP ([A-Z ]+)-----[\s\S]*?-----END PGP \1-----/gu)) {
    if (type !== "PUBLIC KEY BLOCK" && type !== "PRIVATE KEY BLOCK") throw new Error(`expected a public or private key block, got "PGP ${type}"`);
    keys.push(...await openpgp.readKeys({ armoredKeys: block }));
  }
  if (keys.length === 0) throw new Error("no keys found");
  return keys;
}

function isKeybox(data: Buffer): boolean {
  return data.length >= 12 && data[4] === 1 && data.toString("latin1", 8, 12) === "KBXf";
}

/** Takes the OpenPGP keys out of a GnuPG keybox. */
function readKeyboxKeys(data: Buffer): Uint8Array {
  const openPgpBlob = 2;
  const temporaryFlag = 2;
  const keys: Buffer[] = [];
  for (let offset = 0; offset < data.length;) {
    const remaining = data.length - offset;
    if (remaining < 5) throw new Error(`truncated blob header at offset ${offset}`);
    const length = data.readUInt32BE(offset);
    if (length < 5) throw new Error(`invalid blob length ${length} at offset ${offset}`);
    if (length > remaining) throw new Error(`blob at offset ${offset} has length ${length} exceeding the ${remaining} remaining bytes`);
    const blob = data.subarray(offset, offset + length);
    if (blob[4] === openPgpBlob) {
      if (blob.length < 16) throw new Error(`OpenPGP blob at offset ${offset} is too short`);
      const start = blob.readUInt32BE(8);
      const end = start + blob.readUInt32BE(12);
      if (end > blob.length) throw new Error(`OpenPGP blob at offset ${offset} has an out-of-range keyblock`);
      if ((blob.readUInt16BE(6) & temporaryFlag) === 0) keys.push(blob.subarray(start, end));
    }
    offset += length;
  }
  if (keys.length === 0) throw new Error("keybox contains no OpenPGP keys");
  return Buffer.concat(keys);
}
