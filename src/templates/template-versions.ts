import { checkMetadata, checkPrerelease, compareVersions, formatVersion, parseConstraint, parseVersion, satisfiesConstraint, type Version } from "../compat/go-semver.js";
import { GoInteger, GoStruct, stringType, toInt, uint64Type, type GoFunction, type GoType } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { define } from "./template-function.js";

/* Sprig's "semver", and the methods of the version that it returns. */

type VersionStruct = GoStruct<Version & Readonly<Record<string, unknown>>>;

const fields = ["major", "minor", "patch", "pre", "metadata", "original"].map((name, index) => ({ name, type: index < 3 ? uint64Type : stringType }));
const maximum = (1n << 64n) - 1n;

const valueMethods: Record<string, GoFunction> = {};
const pointerMethods: Record<string, GoFunction> = {};
const versionType: GoType = {
  name: "semver.Version", kind: "struct", fields, methods: valueMethods, isWrittenAsText: true, toText: (version: VersionStruct) => formatVersion(version.fields),
};
const versionPointerType: GoType = { ...versionType, name: "*semver.Version", kind: "ptr", methods: pointerMethods };

function createVersion(version: Version, type: GoType): VersionStruct {
  return new GoStruct(type, { ...version, pre: version.prerelease });
}

/** Creates the version that follows from another. Its original text keeps the "v" of the other. */
function changeVersion(version: Version, change: Partial<Version>): VersionStruct {
  const changed = { ...version, ...change };
  return createVersion({ ...changed, original: (version.original.startsWith("v") ? "v" : "") + formatVersion(changed) }, versionType);
}

function increase(value: bigint, name: string): bigint {
  if (value === maximum) throw new Error(`${name} version increment would overflow uint64`);
  return value + 1n;
}

function defineRead(read: (version: Version) => unknown): GoFunction {
  return { parameters: [], isVariadic: false, call: ([version]) => read((version as VersionStruct).fields) };
}

function defineChange(change: (version: Version, text: string) => VersionStruct): GoFunction {
  return { parameters: [stringType], isVariadic: false, call: ([version, text]) => change((version as VersionStruct).fields, text as string) };
}

function defineComparison(convert: (order: number) => unknown): GoFunction {
  return {
    parameters: [versionPointerType],
    isVariadic: false,
    call: ([version, other]) => {
      if (other === null) throw new Error("runtime error: invalid memory address or nil pointer dereference");
      return convert(compareVersions((version as VersionStruct).fields, (other as VersionStruct).fields));
    },
  };
}

const unreleased = { prerelease: "", metadata: "" };

Object.assign(valueMethods, {
  String: defineRead(formatVersion),
  Major: defineRead(({ major }) => new GoInteger(major, uint64Type)),
  Minor: defineRead(({ minor }) => new GoInteger(minor, uint64Type)),
  Patch: defineRead(({ patch }) => new GoInteger(patch, uint64Type)),
  Prerelease: defineRead(({ prerelease }) => prerelease),
  Metadata: defineRead(({ metadata }) => metadata),
  // A prerelease comes before the version with the same numbers.
  IncPatch: defineRead((version) => changeVersion(version, { ...unreleased, patch: version.prerelease === "" ? increase(version.patch, "patch") : version.patch })),
  IncMinor: defineRead((version) => changeVersion(version, { ...unreleased, minor: increase(version.minor, "minor"), patch: 0n })),
  IncMajor: defineRead((version) => changeVersion(version, { ...unreleased, major: increase(version.major, "major"), minor: 0n, patch: 0n })),
  SetPrerelease: defineChange((version, prerelease) => {
    if (prerelease !== "") checkPrerelease(prerelease);
    return changeVersion(version, { prerelease });
  }),
  SetMetadata: defineChange((version, metadata) => {
    if (metadata !== "") checkMetadata(metadata);
    return changeVersion(version, { metadata });
  }),
});

Object.assign(pointerMethods, valueMethods, {
  Original: defineRead(({ original }) => original),
  Compare: defineComparison(toInt),
  Equal: defineComparison((order) => order === 0),
  LessThan: defineComparison((order) => order < 0),
  LessThanEqual: defineComparison((order) => order <= 0),
  GreaterThan: defineComparison((order) => order > 0),
  GreaterThanEqual: defineComparison((order) => order >= 0),
});

export const versionFunctions: Readonly<Record<string, TemplateFunction>> = {
  semver: define(["string"], (text) => createVersion(parseVersion(text), versionPointerType)),
  semverCompare: define(["string", "string"], (constraint, version) => {
    const parsed = parseConstraint(constraint);
    return satisfiesConstraint(parseVersion(version), parsed);
  }),
};
