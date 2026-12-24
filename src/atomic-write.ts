import { randomInt } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

/** Writes a file so that other processes see either the old or the new content, never a part of it. */
export async function writeFileAtomically(filePath: string, content: string | Uint8Array, mode = 0o644): Promise<void> {
  const temporaryPath = `${filePath}${randomInt(2 ** 32)}`;
  try {
    await writeFile(temporaryPath, content, { mode, flag: "wx" });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}
