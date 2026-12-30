import { quoteGoString } from "../compat/go-quote.js";

const pattern = String.raw`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`;
const nameExpression = new RegExp(pattern, "u");
const maxNameLength = 53;

/** Says what is wrong with the name of a release. Returns undefined for a valid name. */
export function findReleaseNameProblem(name: string): string | undefined {
  if (name === "") return "no name provided";
  if (name.length <= maxNameLength && nameExpression.test(name)) return undefined;
  return `invalid release name, must match regex ${pattern} and the length must not be longer than ${maxNameLength}`;
}

/** Rejects a name that no release can have. Helm's commands word this in different ways, hence the prefix. */
export function assertReleaseName(name: string, prefix = "release name is invalid"): void {
  if (findReleaseNameProblem(name) !== undefined) throw new Error(`${prefix}: ${name}`);
}

/** Rejects a name for a new release, with the reason. */
export function assertNewReleaseName(name: string): void {
  const problem = findReleaseNameProblem(name);
  if (problem !== undefined) throw new Error(`release name ${quoteGoString(name)}: ${problem}`);
}
