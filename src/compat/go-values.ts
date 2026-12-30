import { formatGoDuration, GoTime, monthNames, weekdayNames } from "./time/go-time.js";
import { compareUtf8 } from "../string-order.js";

/*
 * The values that templates work with, and their Go types.
 *
 * Most are plain JavaScript values: a string, a boolean, a number for float64, a bigint for int64, an array for
 * []interface {}, and an object for map[string]interface {}. A GoInteger stands for all other whole numbers.
 * Arrays and objects with another type carry it in a hidden property. `undefined` is Go's missing value, which
 * templates print as "<no value>", and `null` is a nil that comes from data.
 */

export type GoKind =
  | "bool" | "int" | "int8" | "int16" | "int32" | "int64" | "uint" | "uint8" | "uint16" | "uint32" | "uint64" | "float64"
  | "complex128" | "string" | "slice" | "map" | "struct" | "ptr" | "func" | "interface";

export interface GoType {
  readonly name: string;
  readonly kind: GoKind;
  /** The type of the items of a slice or a map. */
  readonly element?: GoType;
  /** The name of the unnamed type with the same structure, for example map[string]interface {} for Helm's Values. */
  readonly underlying?: string;
  /** The fields of a struct, or of the struct that a pointer points to. */
  readonly fields?: readonly GoField[];
  readonly methods?: Readonly<Record<string, GoFunction>>;
  /** The text of types with a String method. */
  readonly toText?: (value: never) => string;
  /** The text when a template prints the value itself, for types whose pointer has a String method. */
  readonly toOutput?: (value: never) => string;
  /** The type writes itself as text in JSON, YAML and TOML. */
  readonly isWrittenAsText?: boolean;
  /** Marks a slice or map that is nil, which Go tells apart from an empty one in JSON. */
  readonly isNil?: boolean;
}

export interface GoField {
  readonly name: string;
  readonly type: GoType;
  /** The key in JSON, if it differs from the name. */
  readonly json?: string;
  readonly omitEmpty?: boolean;
}

export interface GoFunction {
  readonly parameters: readonly GoType[];
  /** The last parameter takes any number of arguments. */
  readonly isVariadic: boolean;
  readonly call: (args: readonly unknown[]) => unknown;
}

const typeKey = Symbol("Go type");

export class GoInteger {
  constructor(readonly value: bigint, readonly type: GoType) {}

  get [typeKey](): GoType {
    return this.type;
  }
}

export class GoComplex {
  constructor(readonly real: number, readonly imaginary: number) {}

  get [typeKey](): GoType {
    return complexType;
  }
}

/** A struct, or a pointer to one, depending on the type. */
export class GoStruct<Fields extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  constructor(readonly type: GoType, readonly fields: Fields) {}

  get [typeKey](): GoType {
    return this.type;
  }
}

/** A function that a template can only pass on, or call with "call". */
export class GoFunctionValue {
  constructor(readonly type: GoType, readonly target: GoFunction) {}

  get [typeKey](): GoType {
    return this.type;
  }
}

function basicType(kind: GoKind): GoType {
  return { name: kind, kind };
}

export const boolType = basicType("bool");
export const intType = basicType("int");
export const int32Type = basicType("int32");
export const int64Type = basicType("int64");
export const uint8Type = basicType("uint8");
export const uint32Type = basicType("uint32");
export const uint64Type = basicType("uint64");
export const float64Type = basicType("float64");
export const complexType = basicType("complex128");
export const stringType = basicType("string");
export const anyType: GoType = { name: "interface {}", kind: "interface" };
/** The type of parameters that tell a missing value from a nil one. */
export const valueType: GoType = { name: "reflect.Value", kind: "struct" };
export const listType = sliceOf(anyType);
export const mapType = mapOf(anyType);
export const stringListType = sliceOf(stringType);
export const intListType = sliceOf(intType);
export const nestedListType = sliceOf(listType);
export const mapListType = sliceOf(mapType);
export const stringMapType = mapOf(stringType);
export const bytesType = sliceOf(uint8Type);

/** Go's methods for types. The modules that implement them fill these in. */
export const durationMethods: Record<string, GoFunction> = {};
export const monthMethods: Record<string, GoFunction> = {};
export const timeMethods: Record<string, GoFunction> = {};
export const weekdayMethods: Record<string, GoFunction> = {};

export const monthType: GoType = { name: "time.Month", kind: "int", methods: monthMethods, toText: ({ value }: GoInteger) => monthNames[Number(value) - 1] ?? `%!Month(${value})` };
export const weekdayType: GoType = { name: "time.Weekday", kind: "int", methods: weekdayMethods, toText: ({ value }: GoInteger) => weekdayNames[Number(value)] ?? `%!Weekday(${value})` };
export const durationType: GoType = { name: "time.Duration", kind: "int64", methods: durationMethods, toText: ({ value }: GoInteger) => formatGoDuration(value) };
export const locationType: GoType = { name: "*time.Location", kind: "ptr", fields: [], toText: ({ fields }: GoStruct) => String(fields.name) };
export const timeType: GoType = { name: "time.Time", kind: "struct", methods: timeMethods, toText: (time: GoTime) => time.toString() };

export function sliceOf(element: GoType): GoType {
  return { name: `[]${element.name}`, kind: "slice", element };
}

export function mapOf(element: GoType): GoType {
  return { name: `map[string]${element.name}`, kind: "map", element };
}

/** Gives an array or object a Go type other than the usual one. */
export function withType<T extends object>(value: T, type: GoType): T {
  return Object.defineProperty(value, typeKey, { value: type, configurable: true });
}

const nilTypes = new Map<GoType, GoType>();

/** Creates the nil value of a slice, map or pointer type. */
export function nilOf(type: GoType): object {
  let nilType = nilTypes.get(type);
  if (!nilType) nilTypes.set(type, nilType = { ...type, isNil: true });
  if (type.kind === "ptr") return new GoStruct(nilType, {});
  return withType(type.kind === "map" ? {} : type.element === uint8Type ? Buffer.alloc(0) : [], nilType);
}

/** Whether an object is made for templates. Plain objects and arrays also work there, but know no type. */
export function hasType(value: object): boolean {
  return typeKey in value || value instanceof GoTime || value instanceof Uint8Array;
}

/** Shows a map with another type. Changes to either are changes to both. */
export function viewAs(map: GoMap, type: GoType): GoMap {
  return new Proxy(map, { get: (target, key) => key === typeKey ? type : Reflect.get(target, key) as unknown });
}

/** Returns undefined for a missing value and for nil, which have no type of their own. */
export function typeOf(value: unknown): GoType | undefined {
  switch (typeof value) {
    case "string": return stringType;
    case "number": return float64Type;
    case "boolean": return boolType;
    case "bigint": return int64Type;
    case "object": {
      if (value === null) return undefined;
      const type = (value as { readonly [typeKey]?: GoType })[typeKey];
      if (type) return type;
      if (Array.isArray(value)) return listType;
      if (value instanceof GoTime) return timeType;
      return value instanceof Uint8Array ? bytesType : mapType;
    }
    default: return undefined;
  }
}

export function kindOf(value: unknown): GoKind | undefined {
  return typeOf(value)?.kind;
}

export function toInt(value: number | bigint): GoInteger {
  return new GoInteger(BigInt(value), intType);
}

export function toDuration(nanoseconds: bigint): GoInteger {
  return new GoInteger(BigInt.asIntN(64, nanoseconds), durationType);
}

export function isInteger(value: unknown): value is bigint | GoInteger {
  return typeof value === "bigint" || value instanceof GoInteger;
}

export function toBigInt(value: bigint | GoInteger): bigint {
  return typeof value === "bigint" ? value : value.value;
}

export function isUnsigned(value: unknown): boolean {
  return value instanceof GoInteger && value.type.kind.startsWith("uint");
}

export type GoList = readonly unknown[] | Uint8Array;
export type GoMap = Record<string, unknown>;

export function isList(value: unknown): value is GoList {
  return Array.isArray(value) || value instanceof Uint8Array;
}

export function isMap(value: unknown): value is GoMap {
  return typeOf(value)?.kind === "map";
}

/** The items as template values: the bytes of a []uint8 become integers. */
export function getItems(list: GoList): readonly unknown[] {
  return list instanceof Uint8Array ? Array.from(list, (byte) => new GoInteger(BigInt(byte), uint8Type)) : list;
}

export function getItem(list: GoList, index: number): unknown {
  return list instanceof Uint8Array ? new GoInteger(BigInt(list[index] ?? 0), uint8Type) : list[index];
}

/** Go's order of map keys when it prints them or ranges over them. */
export function sortedKeys(map: GoMap): string[] {
  return Object.keys(map).sort(compareUtf8);
}

export function getEntry(map: GoMap, key: string): unknown {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Sets a key, also one such as "__proto__" that has a meaning in JavaScript. */
export function setEntry(map: GoMap, key: string, value: unknown): void {
  if (key === "__proto__") Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
  else map[key] = value;
}

/** The value of a type's variable that nothing was assigned to. */
export function zeroOf(type: GoType): unknown {
  switch (type.kind) {
    case "bool": return false;
    case "string": return "";
    case "float64": return 0;
    case "complex128": return new GoComplex(0, 0);
    case "interface": case "func": case "ptr": return null;
    case "slice": case "map": return nilOf(type);
    case "struct": return type === timeType ? new GoTime() : undefined;
    case "int64": return type === int64Type ? 0n : new GoInteger(0n, type);
    default: return new GoInteger(0n, type);
  }
}

/** Whether a template treats a value as true: everything but zero, nil and empty strings, lists and maps. */
export function isTrue(value: unknown): boolean {
  switch (typeof value) {
    case "boolean": return value;
    case "string": return value !== "";
    case "number": return value !== 0;
    case "bigint": return value !== 0n;
    case "undefined": return false;
    default:
      if (value === null) return false;
      if (value instanceof GoInteger) return value.value !== 0n;
      if (value instanceof GoStruct) return !value.type.isNil;
      if (value instanceof GoComplex) return value.real !== 0 || value.imaginary !== 0;
      if (isList(value)) return value.length > 0;
      return !isMap(value) || Object.keys(value).length > 0;
  }
}

/** Go's reflect.DeepEqual. */
export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === undefined || left === null || right === undefined || right === null) return (left ?? null) === (right ?? null);
  const leftType = typeOf(left);
  const rightType = typeOf(right);
  if (leftType?.name !== rightType?.name || leftType?.isNil !== rightType?.isNil) return false;
  if (left instanceof GoInteger) return left.value === (right as GoInteger).value;
  if (left instanceof GoComplex) return left.real === (right as GoComplex).real && left.imaginary === (right as GoComplex).imaginary;
  if (left instanceof GoTime) return isSameTime(left, right as GoTime);
  if (left instanceof GoStruct) return left === right || Object.keys(left.fields).every((name) => deepEqual(left.fields[name], (right as GoStruct).fields[name]));
  if (isList(left)) {
    const other = right as GoList;
    return left === right && !(left instanceof Uint8Array) && !hasNan(left) || left.length === other.length && getItems(left).every((item, index) => deepEqual(item, getItem(other, index)));
  }
  if (isMap(left)) {
    const other = right as GoMap;
    if (left === other) return true;
    const keys = Object.keys(left);
    return keys.length === Object.keys(other).length && keys.every((key) => Object.hasOwn(other, key) && deepEqual(left[key], other[key]));
  }
  return left === right;
}

function hasNan(list: readonly unknown[]): boolean {
  return list.some((item) => typeof item === "number" && Number.isNaN(item));
}

/** Go's == for two times, which also compares the time zone and the monotonic clock. */
export function isSameTime(left: GoTime, right: GoTime): boolean {
  return left.isSameInstant(right) && left.location === right.location && left.monotonic === right.monotonic;
}
