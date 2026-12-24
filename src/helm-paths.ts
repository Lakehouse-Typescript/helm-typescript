import os from "node:os";
import path from "node:path";

export function helmCacheHome(): string {
  return helmHomePath("HELM_CACHE_HOME", "XDG_CACHE_HOME", "cache");
}

export function helmConfigHome(): string {
  return helmHomePath("HELM_CONFIG_HOME", "XDG_CONFIG_HOME", "config");
}

export function helmDataHome(): string {
  return helmHomePath("HELM_DATA_HOME", "XDG_DATA_HOME", "data");
}

export function defaultRepositoryConfigPath(): string {
  return process.env.HELM_REPOSITORY_CONFIG || path.join(helmConfigHome(), "repositories.yaml");
}

export function defaultRepositoryCachePath(): string {
  return process.env.HELM_REPOSITORY_CACHE || path.join(helmCacheHome(), "repository");
}

function helmHomePath(helmVariable: string, xdgVariable: string, category: "cache" | "config" | "data"): string {
  const helmHome = process.env[helmVariable];
  if (helmHome) return helmHome;

  const xdgHome = process.env[xdgVariable];
  if (xdgHome) return path.join(xdgHome, "helm");

  return path.join(defaultBaseHome(category), "helm");
}

function defaultBaseHome(category: "cache" | "config" | "data"): string {
  const home = os.homedir();
  if (process.platform === "darwin") {
    if (category === "cache") return path.join(home, "Library", "Caches");
    if (category === "config") return path.join(home, "Library", "Preferences");
    return path.join(home, "Library");
  }
  if (process.platform === "win32") {
    if (category === "cache") return process.env.TEMP ?? "";
    return process.env.APPDATA ?? "";
  }

  if (category === "cache") return path.join(home, ".cache");
  if (category === "config") return path.join(home, ".config");
  return path.join(home, ".local", "share");
}
