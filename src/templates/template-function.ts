import type { GoTime } from "../compat/time/go-time.js";
import {
  anyType, boolType, durationType, float64Type, GoInteger, intType, int64Type, listType, mapType, stringType, timeType, typeOf, uint32Type, valueType,
  type GoFunction, type GoList, type GoMap, type GoStruct, type GoType,
} from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";

/** The parameter types of template functions, and what the functions get for them. */
interface ParameterTypes {
  readonly any: unknown;
  readonly bool: boolean;
  readonly certificate: CertificateStruct;
  readonly duration: bigint;
  readonly float64: number;
  readonly int: number;
  readonly int64: bigint;
  readonly list: GoList;
  readonly map: GoMap;
  readonly string: string;
  readonly time: GoTime;
  readonly uint32: number;
  /** A value that may be missing. */
  readonly value: unknown;
}

type ParameterName = keyof ParameterTypes;
type ArgumentsOf<Names extends readonly ParameterName[]> = { [Index in keyof Names]: ParameterTypes[Names[Index]] };

type UncheckedCall = (...args: unknown[]) => unknown;

export type CertificateStruct = GoStruct<{ readonly Cert: string; readonly Key: string }>;

export const certificateType: GoType = {
  name: "sprig.certificate", kind: "struct", fields: [{ name: "Cert", type: stringType }, { name: "Key", type: stringType }],
};

const parameterTypes: Readonly<Record<ParameterName, GoType>> = {
  any: anyType, bool: boolType, certificate: certificateType, duration: durationType, float64: float64Type, int: intType, int64: int64Type, list: listType,
  map: mapType, string: stringType, time: timeType, uint32: uint32Type, value: valueType,
};

/** Describes a function with a fixed number of parameters. */
export function define<const Names extends readonly ParameterName[]>(names: Names, call: (...args: ArgumentsOf<Names>) => unknown): TemplateFunction {
  return createFunction(names, false, call as unknown as UncheckedCall);
}

/** Describes a function whose last parameter takes any number of arguments. */
export function defineVariadic<const Names extends readonly ParameterName[], const Rest extends ParameterName>(
  names: Names,
  rest: Rest,
  call: (...args: [...ArgumentsOf<Names>, ...ParameterTypes[Rest][]]) => unknown,
): TemplateFunction {
  return createFunction([...names, rest], true, call as unknown as UncheckedCall);
}

/** Describes a method. The receiver comes before the arguments and does not count as one. */
export function defineMethod<Receiver, const Names extends readonly ParameterName[]>(
  names: Names,
  call: (receiver: Receiver, ...args: ArgumentsOf<Names>) => unknown,
): GoFunction {
  return {
    parameters: names.map((name) => parameterTypes[name]),
    isVariadic: false,
    call: ([receiver, ...args]) => define(names, (...converted) => call(receiver as Receiver, ...converted)).call(args),
  };
}

function createFunction(names: readonly ParameterName[], isVariadic: boolean, call: UncheckedCall): TemplateFunction {
  const parameters = names.map((name) => parameterTypes[name]);
  const integerIndexes = names.flatMap((name, index) => name === "int" || name === "uint32" || name === "duration" ? [index] : []);
  if (integerIndexes.length === 0) return { parameters, isVariadic, call: (args) => call(...args) };
  return {
    parameters,
    isVariadic,
    call: (args) => call(...args.map((arg, index) => {
      const name = names[Math.min(index, names.length - 1)];
      if (!(arg instanceof GoInteger)) return arg;
      if (name === "duration") return arg.value;
      return name === "int" || name === "uint32" ? Number(arg.value) : arg;
    })),
  };
}

/** Names functions the way sprig names those that report errors: "first" becomes "mustFirst". */
export function withStrictNames(functions: Readonly<Record<string, TemplateFunction>>): Record<string, TemplateFunction> {
  return Object.fromEntries(Object.entries(functions).map(([name, target]) => [`must${name.charAt(0).toUpperCase()}${name.slice(1)}`, target]));
}

/** Refuses nil like functions that ask for its type through reflection. */
export function requireValue(value: unknown): void {
  if (value === null || value === undefined) throw new Error("reflect: call of reflect.Value.Type on zero Value");
}

/** Finds the kind of a value, as functions do that look at the kind of nil without a check. */
export function requireKind(value: unknown): string {
  const kind = typeOf(value)?.kind;
  if (kind === undefined) throw new Error("runtime error: invalid memory address or nil pointer dereference");
  return kind;
}

/** Reports a slice expression whose bounds are wrong, like Go's runtime. */
export function checkSliceBounds(start: number, end: number, length: number, limitName: "length" | "capacity" = "length"): void {
  if (end < 0) throw new Error(`runtime error: slice bounds out of range [:${end}]`);
  if (end > length) throw new Error(`runtime error: slice bounds out of range [:${end}] with ${limitName} ${length}`);
  if (start < 0) throw new Error(`runtime error: slice bounds out of range [${start}:]`);
  if (start > end) throw new Error(`runtime error: slice bounds out of range [${start}:${end}]`);
}
