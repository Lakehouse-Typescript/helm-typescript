import { readFileSync } from "node:fs";
import { HELM_VERSION_INFO } from "./helm-build-info.js";

function packageVersion(): string {
  for (const location of ["../package.json", "../../package.json"]) {
    try {
      const metadata = JSON.parse(readFileSync(new URL(location, import.meta.url), "utf8")) as { name?: unknown; version?: unknown };
      if (metadata.name === "helm-typescript" && typeof metadata.version === "string") return `v${metadata.version}`;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  throw new Error("package version metadata is unavailable");
}

export const TOOL_VERSION_INFO = Object.freeze({
  Version: packageVersion(),
  HelmVersion: HELM_VERSION_INFO.Version,
  NodeVersion: process.version,
  GitCommit: "",
  GitTreeState: "",
  GoVersion: "",
  KubeClientVersion: "",
});

export function formatToolVersion(): string {
  return `helm-typescript ${TOOL_VERSION_INFO.Version} (Helm compatibility ${TOOL_VERSION_INFO.HelmVersion})\n`;
}
