import type { Stats } from "node:fs";
import { readFile as readNodeFile, stat } from "node:fs/promises";

/** Node's descriptions of system errors that Go words differently. */
const descriptions: Readonly<Record<string, string>> = {
  EEXIST: "file exists",
  EISDIR: "is a directory",
  ELOOP: "too many levels of symbolic links",
  EMFILE: "too many open files",
};
const operations: Readonly<Record<string, string>> = { scandir: "open", opendir: "open", unlink: "remove", rm: "remove", rmdir: "remove", copyfile: "open" };

/** The text of an error. File errors read like Go's: "open values.yaml: no such file or directory". */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  if (code === undefined || syscall === undefined || path === undefined) return error.message;
  const description = descriptions[code] ?? /^[A-Z\d]+: (.*?), /u.exec(error.message)?.[1];
  return description === undefined ? error.message : `${operations[syscall] ?? syscall} ${path}: ${description}`;
}

export function hasErrorCode(error: unknown, ...codes: readonly string[]): boolean {
  return error instanceof Error && codes.includes((error as NodeJS.ErrnoException).code ?? "");
}

export function isMissingFile(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT");
}

/** Reads a file. Unlike Node's function, it names the file in every error. */
export async function readFile(filePath: string): Promise<Buffer> {
  try {
    return await readNodeFile(filePath);
  } catch (error) {
    if (error instanceof Error && "code" in error && !("path" in error)) Object.assign(error, { path: filePath });
    throw error;
  }
}

/** Looks up a file or directory. The error reads like Go's. */
export async function getFileStatus(filePath: string): Promise<Stats> {
  try {
    return await stat(filePath);
  } catch (error) {
    throw new Error(errorMessage(error), { cause: error });
  }
}

/** Runs an action and puts text in front of the message of any error. */
export async function withErrorPrefix<T>(prefix: string, action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw new Error(`${prefix}: ${errorMessage(error)}`, { cause: error });
  }
}
