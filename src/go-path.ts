import path from "node:path";

/** Shortens a path like Go's path.Clean, which also drops a slash at the end. */
export function cleanGoPath(text: string): string {
  const normalized = path.posix.normalize(text);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/** Joins the parts that are not empty, like Go's path.Join. */
export function joinGoPath(...parts: readonly string[]): string {
  const text = parts.filter((part) => part !== "").join("/");
  return text === "" ? "" : cleanGoPath(text);
}

/** The last element of a path, like Go's path.Base. */
export function goBaseName(text: string): string {
  if (text === "") return ".";
  return path.posix.basename(text) || "/";
}

/** Joins the parts of a file path, without a separator at the end. */
export function joinFilePath(...parts: readonly string[]): string {
  const joined = path.join(...parts);
  return joined.endsWith(path.sep) && joined !== path.parse(joined).root ? joined.slice(0, -1) : joined;
}
