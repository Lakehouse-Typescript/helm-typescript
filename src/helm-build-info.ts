export const HELM_VERSION_INFO = Object.freeze({
  Version: "v4.3.3",
  GitCommit: "cd79a8946f4c14b5c153fe988f14d0b2fe32f11c",
  GitTreeState: "clean",
  GoVersion: "go1.27.4",
  KubeClientVersion: "v1.37",
});

export const helmUserAgent = `Helm/${HELM_VERSION_INFO.Version.replace(/^v/u, "")}`;
