import {
  anyType, deepEqual, getEntry, getItem, getItems, GoComplex, GoInteger, GoStruct, isList, isMap, listType, nestedListType, nilOf, setEntry, sortedKeys,
  stringListType, typeOf, withType, zeroOf, type GoMap,
} from "../compat/go-values.js";
import { goStringToBytes } from "../compat/go-string.js";
import { GoTime } from "../compat/time/go-time.js";
import { compareUtf8 } from "../string-order.js";
import type { TemplateFunction } from "./template-exec.js";
import { define, defineVariadic, requireKind, requireValue, withStrictNames } from "./template-function.js";
import { toInt64 } from "./template-numbers.js";
import { createStringList, toStringList, toText } from "./template-text.js";

/* The functions of sprig for lists and maps, and those that ask whether a value is empty. */

export function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  switch (typeof value) {
    case "string": return value === "";
    case "number": return value === 0;
    case "bigint": return value === 0n;
    case "boolean": return !value;
    default:
      if (value instanceof GoInteger) return value.value === 0n;
      if (value instanceof GoComplex) return value.real === 0 && value.imaginary === 0;
      if (isList(value)) return value.length === 0;
      return isMap(value) && Object.keys(value).length === 0;
  }
}

/** Returns the items of a list, or reports the kind of anything else with the message of the function. */
function requireItems(value: unknown, problem: string): readonly unknown[] {
  const kind = requireKind(value);
  if (!isList(value)) throw new Error(`${problem} ${kind}`);
  return getItems(value);
}

function chunk(size: number, value: unknown): unknown {
  const items = requireItems(value, "Cannot chunk type");
  const count = size === 0 ? -1 : Math.floor((items.length - 1) / size) + 1;
  if (count < 0) throw new Error("runtime error: makeslice: len out of range");
  const chunks: unknown[] = [];
  for (let index = 0; index < count; index += 1) {
    const length = index === count - 1 ? items.length % size || size : size;
    if (length < 0) throw new Error("runtime error: makeslice: len out of range");
    chunks.push(items.slice(index * size, index * size + length));
  }
  return withType(chunks, nestedListType);
}

function contains(items: readonly unknown[], wanted: unknown): boolean {
  return items.some((item) => deepEqual(wanted, item));
}

function getUnique(value: unknown): unknown[] {
  const unique: unknown[] = [];
  const scalars = new Set<unknown>();
  const integers = new Map<string, Set<bigint>>();
  const composite: unknown[] = [];
  for (const item of requireItems(value, "Cannot find uniq on type")) {
    if (item instanceof GoInteger) {
      // An int, a uint8 and a duration can have the same magnitude but distinct Go types.
      let seen = integers.get(item.type.name);
      if (!seen) integers.set(item.type.name, seen = new Set());
      if (seen.has(item.value)) continue;
      seen.add(item.value);
    } else if (item !== null && typeof item === "object") {
      if (contains(composite, item)) continue;
      composite.push(item);
    } else if (!Number.isNaN(item)) {
      // DeepEqual treats nil and missing values alike, and each NaN as distinct.
      const key = item ?? null;
      if (scalars.has(key)) continue;
      scalars.add(key);
    }
    unique.push(item);
  }
  return unique;
}

function getSlice(value: unknown, bounds: readonly unknown[]): unknown {
  const kind = requireKind(value);
  if (!isList(value)) throw new Error(`list should be type of slice or array but ${kind}`);
  if (value.length === 0) return null;
  const start = bounds.length > 0 ? Number(toInt64(bounds[0])) : 0;
  const end = bounds.length > 1 ? Number(toInt64(bounds[1])) : value.length;
  if (start < 0 || start > end || end > value.length) throw new Error("reflect.Value.Slice: slice index out of bounds");
  return withType(value.slice(start, end), typeOf(value) ?? listType);
}

function createMap(values: readonly unknown[]): GoMap {
  const map: GoMap = {};
  for (let index = 0; index < values.length; index += 2) setEntry(map, toText(values[index]), index + 1 < values.length ? values[index + 1] : "");
  return map;
}

function setItem(map: GoMap, key: string, value: unknown): GoMap {
  if (typeOf(map)?.isNil) throw new Error("assignment to entry in nil map");
  setEntry(map, key, value);
  return map;
}

function select(map: GoMap, isWanted: (key: string) => boolean): GoMap {
  const result: GoMap = {};
  for (const key of Object.keys(map)) if (isWanted(key)) setEntry(result, key, map[key]);
  return result;
}

function dig(values: readonly unknown[]): unknown {
  if (values.length < 3) throw new Error("dig needs at least three arguments");
  let map = requireMap(values.at(-1));
  const keys = values.slice(0, -2).map((key) => {
    if (typeof key !== "string") throw new Error(`interface conversion: interface {} is ${typeOf(key)?.name ?? "nil"}, not string`);
    return key;
  });
  for (const [index, key] of keys.entries()) {
    if (!Object.hasOwn(map, key)) return values.at(-2);
    const value = map[key];
    if (index === keys.length - 1) return value;
    map = requireMap(value);
  }
  return undefined;
}

function requireMap(value: unknown): GoMap {
  const type = typeOf(value);
  if (type?.name !== "map[string]interface {}") throw new Error(`interface conversion: interface {} is ${type?.name ?? "nil"}, not map[string]interface {}`);
  return value as GoMap;
}

/** Whether dario.cat/mergo would replace a value in the target. */
function isReplaceable(value: unknown): boolean {
  return value === null || value === undefined || !(value instanceof GoStruct) && !(value instanceof GoTime) && isEmpty(value);
}

/**
 * Merges maps like dario.cat/mergo: values in the target stay unless they are empty or `overwrites` is set.
 * Returns false when Go finds two values that it can't merge.
 */
function mergeInto(target: GoMap, source: GoMap, overwrites: boolean): boolean {
  if (typeOf(target)?.isNil) return true;
  const element = typeOf(target)?.element ?? anyType;
  const set = (key: string, value: unknown): void => {
    if (element !== anyType && typeOf(source)?.element !== element) {
      throw new Error(`reflect.Value.SetMapIndex: value of type ${typeOf(source)?.element?.name ?? anyType.name} is not assignable to type ${element.name}`);
    }
    setEntry(target, key, value);
  };
  for (const key of sortedKeys(source)) {
    const value = source[key];
    const current = getEntry(target, key);
    if (value === null || value === undefined) {
      if (overwrites) set(key, value);
      continue;
    }
    if (isMap(value) && isMap(current)) {
      if (current !== value && !mergeInto(current, value, overwrites)) return false;
    } else if (!overwrites && typeOf(current)?.kind === "ptr" && ["map", "struct"].includes(typeOf(value)?.kind ?? "")) {
      return false;
    }
    if (isReplaceable(current) || overwrites && !(isMap(value) && isMap(current))) set(key, value);
  }
  return true;
}

function merge(target: GoMap, sources: readonly GoMap[], overwrites: boolean): GoMap | undefined {
  let result = target;
  for (const source of sources) {
    // Only here can Go put a new map in place of a nil one.
    if (typeOf(result)?.isNil && !typeOf(source)?.isNil) result = {};
    if (!mergeInto(result, source, overwrites)) return undefined;
  }
  return result;
}

function defineMerge(overwrites: boolean, hasError: boolean): TemplateFunction {
  return defineVariadic(["map"], "map", (target, ...sources) => {
    const result = merge(target, sources, overwrites);
    if (!result && hasError) throw new Error("src and dst must be of same type");
    return result ?? "";
  });
}

function copyDeeply(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value ?? null;
  const type = typeOf(value);
  if (value instanceof Uint8Array) return withType(Buffer.from(value), type ?? listType);
  if (Array.isArray(value)) return withType(value.map(copyDeeply), type ?? listType);
  if (!isMap(value)) return value;
  const copy: GoMap = {};
  for (const key of Object.keys(value)) setEntry(copy, key, copyDeeply(value[key]));
  return type && type.name !== "map[string]interface {}" ? withType(copy, type) : copy;
}

const createList = defineVariadic([], "any", (...values) => values);
const append = define(["any", "any"], (value, item) => [...requireItems(value, "Cannot push on type"), item]);

/** The functions that have a twin with "must" in its name, which does the same. */
const sharedFunctions: Readonly<Record<string, TemplateFunction>> = {
  append,
  push: append,
  prepend: define(["any", "any"], (value, item) => [item, ...requireItems(value, "Cannot prepend on type")]),
  first: define(["any"], (value) => requireItems(value, "Cannot find first on type")[0] ?? null),
  last: define(["any"], (value) => requireItems(value, "Cannot find last on type").at(-1) ?? null),
  rest: define(["any"], (value) => {
    const items = requireItems(value, "Cannot find rest on type");
    return items.length === 0 ? nilOf(listType) : items.slice(1);
  }),
  initial: define(["any"], (value) => {
    const items = requireItems(value, "Cannot find initial on type");
    return items.length === 0 ? nilOf(listType) : items.slice(0, -1);
  }),
  reverse: define(["any"], (value) => requireItems(value, "Cannot find reverse on type").slice().reverse()),
  compact: define(["any"], (value) => requireItems(value, "Cannot compact on type").filter((item) => !isEmpty(item))),
  uniq: define(["any"], getUnique),
  without: defineVariadic(["any"], "any", (value, ...unwanted) => requireItems(value, "Cannot find without on type").filter((item) => !contains(unwanted, item))),
  has: define(["any", "any"], (wanted, value) => value !== null && value !== undefined && contains(requireItems(value, "Cannot find has on type"), wanted)),
  slice: defineVariadic(["any"], "any", (value, ...bounds) => getSlice(value, bounds)),
  chunk: define(["int", "any"], chunk),
  deepCopy: define(["any"], (value) => {
    requireValue(value);
    return copyDeeply(value);
  }),
};

export const listFunctions: Readonly<Record<string, TemplateFunction>> = {
  default: defineVariadic(["any"], "any", (fallback, ...values) => isEmpty(values[0]) ? fallback : values[0]),
  empty: define(["any"], isEmpty),
  coalesce: defineVariadic([], "any", (...values) => values.find((value) => !isEmpty(value)) ?? null),
  all: defineVariadic([], "any", (...values) => !values.some(isEmpty)),
  any: defineVariadic([], "any", (...values) => values.some((value) => !isEmpty(value))),
  ternary: define(["any", "any", "bool"], (yes, no, condition) => condition ? yes : no),
  tuple: createList,
  list: createList,
  ...sharedFunctions,
  ...withStrictNames(sharedFunctions),
  concat: defineVariadic([], "any", (...lists) => {
    const items = lists.flatMap((list) => {
      const kind = requireKind(list);
      if (!isList(list)) throw new Error(`Cannot concat type ${kind} as list`);
      return getItems(list);
    });
    return items.length === 0 ? nilOf(listType) : items;
  }),
  sortAlpha: define(["any"], (value) => {
    // Sprig reuses []string, so other references to the same slice see the new order.
    if (typeOf(value)?.name === stringListType.name) return (value as string[]).sort(compareUtf8);
    return createStringList(isList(value) ? toStringList(value).toSorted(compareUtf8) : [toText(value)]);
  }),
  dict: defineVariadic([], "any", (...values) => createMap(values)),
  get: define(["map", "string"], (map, key) => Object.hasOwn(map, key) ? map[key] : ""),
  set: define(["map", "string", "any"], setItem),
  unset: define(["map", "string"], (map, key) => {
    delete map[key];
    return map;
  }),
  hasKey: define(["map", "string"], (map, key) => Object.hasOwn(map, key)),
  pluck: defineVariadic(["string"], "map", (key, ...maps) => maps.filter((map) => Object.hasOwn(map, key)).map((map) => map[key])),
  keys: defineVariadic([], "map", (...maps) => createStringList(maps.flatMap(sortedKeys))),
  values: define(["map"], (map) => sortedKeys(map).map((key) => map[key])),
  pick: defineVariadic(["map"], "string", (map, ...keys) => select(map, (key) => keys.includes(key))),
  omit: defineVariadic(["map"], "string", (map, ...keys) => select(map, (key) => !keys.includes(key))),
  dig: defineVariadic([], "any", (...values) => dig(values)),
  merge: defineMerge(false, false),
  mustMerge: defineMerge(false, true),
  mergeOverwrite: defineMerge(true, false),
  mustMergeOverwrite: defineMerge(true, true),
};

/** Reads the item of a list, map or text for "index", or the zero value of a map for a missing key. */
export function readItem(value: unknown, index: unknown): unknown {
  const type = typeOf(value);
  if (!type) throw new Error("index of nil pointer");
  if (typeof value === "string" || isList(value)) {
    const items = typeof value === "string" ? goStringToBytes(value) : value;
    const position = getPosition(index, items.length);
    if (position === items.length) throw new Error(`reflect: ${type.kind} index out of range`);
    return getItem(items, position) ?? null;
  }
  if (isMap(value)) {
    const keyType = typeOf(index);
    if (!keyType) throw new Error("value is nil; should be of type string");
    if (typeof index !== "string") throw new Error(`value has type ${keyType.name}; should be string`);
    return Object.hasOwn(value, index) ? value[index] ?? null : zeroOf(type.element ?? anyType);
  }
  throw new Error(`can't index item of type ${type.name.replace(/^\*/u, "")}`);
}

function getPosition(index: unknown, length: number): number {
  const type = typeOf(index);
  if (!type) throw new Error("cannot index slice/array with nil");
  if (typeof index !== "bigint" && !(index instanceof GoInteger)) throw new Error(`cannot index slice/array with type ${type.name}`);
  const position = BigInt.asIntN(64, typeof index === "bigint" ? index : index.value);
  if (position < 0n || position > length) throw new Error(`index out of range: ${position}`);
  return Number(position);
}
