import semver from "semver";

export const HELM_VERSION_INFO = Object.freeze({
  Version: "v4.3.3",
  GitCommit: "cd79a8946f4c14b5c153fe988f14d0b2fe32f11c",
  GitTreeState: "clean",
  GoVersion: "go1.27.4",
  KubeClientVersion: "v1.37",
});

const maximumVersionLength = 256;
const maximumSegment = (1n << 64n) - 1n;
const newVersionPattern = /^v?([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

export function parseHelmVersion(value: string): string | undefined {
  if (value.length > maximumVersionLength) return undefined;
  const match = newVersionPattern.exec(value);
  if (!match) return undefined;

  const numericSegments = [match[1] ?? "", match[2] ?? "0", match[3] ?? "0"];
  const normalizedSegments: string[] = [];
  for (const segment of numericSegments) {
    let numericValue: bigint;
    try {
      numericValue = BigInt(segment);
    } catch {
      return undefined;
    }
    if (numericValue > maximumSegment) return undefined;
    normalizedSegments.push(numericValue.toString());
  }

  const prerelease = match[4];
  if (prerelease !== undefined && prerelease.split(".").some((part) => /^\d+$/u.test(part) && part.length > 1 && part.startsWith("0"))) {
    return undefined;
  }

  return `${normalizedSegments.join(".")}${prerelease === undefined ? "" : `-${prerelease}`}${match[5] === undefined ? "" : `+${match[5]}`}`;
}

export function isStrictSemVerV2(value: string): boolean {
  return semver.valid(value) === value;
}

export function isHelmVersionAboveMinimum(value: string): boolean {
  const normalized = parseHelmVersion(value);
  return normalized !== undefined && semver.gt(normalized, "0.0.0-0");
}
