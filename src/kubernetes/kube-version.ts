import { quoteGoString } from "../compat/go-quote.js";

/** The version of a Kubernetes cluster, as templates see it. */
export interface KubeVersion {
  /** The full version, for example "v1.33.4-gke.1245000". */
  readonly version: string;
  /** The version without what vendors add to it. A cluster's own version doesn't have it. */
  readonly normalizedVersion?: string;
  readonly major: string;
  readonly minor: string;
}

export const defaultKubeVersion: KubeVersion = { version: "v1.37.0", normalizedVersion: "v1.37.0", major: "1", minor: "37" };

/** Reads a version like Kubernetes itself: at least two numbers, and anything after them. */
export function parseKubeVersion(text: string): KubeVersion {
  const numbers = /^[\t\n\f\r ]*v?([0-9]+(?:\.[0-9]+)*)[^\n]*$/u.exec(text)?.[1];
  if (numbers === undefined) throw new Error(`could not parse ${quoteGoString(text)} as version`);
  const parts = numbers.split(".");
  const [major = "", minor] = parts;
  if (minor === undefined) throw new Error(`illegal version string ${quoteGoString(text)}`);
  if (/^0./u.test(major)) throw new Error(`illegal zero-prefixed version component ${quoteGoString(major)} in ${quoteGoString(text)}`);
  const values = parts.map((part) => {
    const value = BigInt(part);
    if (value < 1n << 64n) return value.toString();
    throw new Error(
      `illegal non-numeric version component ${quoteGoString(part)} in ${quoteGoString(text)}: strconv.ParseUint: parsing ${quoteGoString(part)}: value out of range`,
    );
  });
  const [normalizedMajor = "", normalizedMinor = ""] = values;
  return { version: text.startsWith("v") ? text : `v${text}`, normalizedVersion: `v${values.join(".")}`, major: normalizedMajor, minor: normalizedMinor };
}

/** The version that a chart's "kubeVersion" is compared with. */
export function getComparableVersion({ version, normalizedVersion }: KubeVersion): string {
  return normalizedVersion ?? version;
}
