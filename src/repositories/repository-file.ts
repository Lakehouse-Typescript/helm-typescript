import { bytesToGoString } from "../compat/go-string.js";
import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { decodeHelmYaml, goBool, goString, goTime, type GoStructType } from "../compat/encoding/go-decode.js";
import { errorMessage, hasErrorCode, isMissingFile, readFile } from "../compat/go-errors.js";
import { formatGoTime } from "../compat/time/go-timestamp.js";
import { defaultRepositoryConfigPath } from "../helm-paths.js";
import { stringifyYaml } from "../yaml.js";

/** A repository as `repositories.yaml` holds it. */
export interface HelmRepositoryEntry {
  readonly name: string;
  readonly url: string;
  readonly username: string;
  readonly password: string;
  readonly certFile: string;
  readonly keyFile: string;
  readonly caFile: string;
  readonly insecure_skip_tls_verify: boolean;
  readonly pass_credentials_all: boolean;
}

export interface RepositoryFile {
  readonly apiVersion: string;
  readonly generated: string;
  readonly repositories: readonly HelmRepositoryEntry[];
}

const repositoryFileType: GoStructType = {
  kind: "struct",
  name: "File",
  type: "repo.File",
  fields: {
    apiVersion: goString,
    generated: goTime,
    repositories: {
      kind: "list",
      name: "[]*repo.Entry",
      element: {
        kind: "struct",
        name: "Entry",
        type: "repo.Entry",
        fields: {
          name: goString, url: goString, username: goString, password: goString, certFile: goString, keyFile: goString,
          caFile: goString, insecure_skip_tls_verify: goBool, pass_credentials_all: goBool,
        },
      },
    },
  },
};

const emptyRepositoryFile: RepositoryFile = { apiVersion: "", generated: "0001-01-01T00:00:00Z", repositories: [] };
const emptyRepository: HelmRepositoryEntry = {
  name: "", url: "", username: "", password: "", certFile: "", keyFile: "", caFile: "", insecure_skip_tls_verify: false, pass_credentials_all: false,
};
const lockTimeoutMs = 30_000;

export function createRepository(fields: Partial<HelmRepositoryEntry>): HelmRepositoryEntry {
  return { ...emptyRepository, ...fields };
}

export function isSameRepository(left: HelmRepositoryEntry, right: HelmRepositoryEntry): boolean {
  return (Object.keys(emptyRepository) as (keyof HelmRepositoryEntry)[]).every((field) => left[field] === right[field]);
}

/** Reads the repositories file, and fails when there is none. */
export async function loadRepositoryFile(filePath = defaultRepositoryConfigPath()): Promise<RepositoryFile> {
  let source: string;
  try {
    source = bytesToGoString(await readFile(filePath));
  } catch (error) {
    throw new Error(`couldn't load repositories file (${filePath}): ${errorMessage(error)}`, { cause: error });
  }
  return parseRepositoryFile(source);
}

/** Reads the repositories file. Without one there are no repositories. */
export async function loadRepositoryFileIfExists(filePath?: string): Promise<RepositoryFile> {
  try {
    return await loadRepositoryFile(filePath);
  } catch (error) {
    if (isMissingRepositoryFile(error)) return emptyRepositoryFile;
    throw error;
  }
}

export function isMissingRepositoryFile(error: unknown): boolean {
  return error instanceof Error && isMissingFile(error.cause);
}

export function parseRepositoryFile(source: string): RepositoryFile {
  const file = (decodeHelmYaml(source, repositoryFileType) ?? {}) as Partial<RepositoryFile>;
  return {
    apiVersion: file.apiVersion ?? "",
    generated: file.generated ?? emptyRepositoryFile.generated,
    repositories: (file.repositories ?? []).filter((repository) => repository !== null).map(createRepository),
  };
}

export function formatRepositoryFile(file: RepositoryFile): string {
  return stringifyYaml({ ...file, generated: formatGoTime(file.generated) });
}

export async function writeRepositoryFile(file: RepositoryFile, filePath = defaultRepositoryConfigPath()): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, formatRepositoryFile(file), { mode: 0o600 });
}

/** Keeps other processes from changing the repositories file at the same time. */
export async function withRepositoryLock<T>(filePath: string | undefined, action: () => Promise<T>): Promise<T> {
  const target = filePath ?? defaultRepositoryConfigPath();
  const lockPath = `${target}.lock`;
  await mkdir(path.dirname(target), { recursive: true });
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    try {
      const lock = await open(lockPath, "wx", 0o600);
      await lock.writeFile(String(process.pid));
      await lock.close();
      break;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
      if (await isAbandonedLock(lockPath)) await rm(lockPath, { force: true });
      else if (Date.now() >= deadline) throw new Error(`timed out waiting for the repositories file lock ${lockPath}`, { cause: error });
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await action();
  } finally {
    await rm(lockPath, { force: true });
  }
}

/** A process that was killed leaves its lock behind. */
async function isAbandonedLock(lockPath: string): Promise<boolean> {
  try {
    const pid = Number(await readFile(lockPath));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }
    return Date.now() - (await stat(lockPath)).mtimeMs > lockTimeoutMs;
  } catch {
    return false;
  }
}
