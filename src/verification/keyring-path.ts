import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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
