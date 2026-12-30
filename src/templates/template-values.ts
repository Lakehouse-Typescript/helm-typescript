import { GoTime } from "../compat/time/go-time.js";
import {
  anyType, GoFunctionValue, GoStruct, hasType, isInteger, isList, setEntry, toBigInt, toInt, type GoFunction, type GoMap, type GoType,
} from "../compat/go-values.js";

/* Converts between the plain values of JavaScript code and those of templates. */

/** The Go type for whole JavaScript numbers. Values from YAML files have float64, and those from a cluster int64. */
export type WholeNumberType = "int" | "int64" | "float64";

const functionType: GoType = { name: "func(...interface {}) interface {}", kind: "func" };

/**
 * Copies a value for templates, which can change their data. An object that is used twice stays one object.
 * A Number object always has the type float64, also if it is whole.
 */
export function toTemplateValue(value: unknown, wholeNumbers: WholeNumberType = "int"): unknown {
  const copies = new Map<object, unknown>();
  const convert = (item: unknown): unknown => {
    switch (typeof item) {
      case "number":
        if (wholeNumbers === "float64" || !Number.isSafeInteger(item)) return item;
        return wholeNumbers === "int" ? toInt(item) : BigInt(item);
      case "function": return createFunctionValue(item as PlainFunction);
      case "symbol": return String(item);
      case "object": break;
      default: return item;
    }
    if (item === null || hasType(item)) return item;
    if (item instanceof Number) return item.valueOf();
    if (item instanceof Date) return new GoTime(Math.floor(item.getTime() / 1000), ((item.getTime() % 1000 + 1000) % 1000) * 1_000_000);
    const known = copies.get(item);
    if (known !== undefined) return known;
    if (Array.isArray(item) || item instanceof Set) {
      const list: unknown[] = [];
      copies.set(item, list);
      for (const child of item) list.push(convert(child) ?? null);
      return list;
    }
    const map: GoMap = {};
    copies.set(item, map);
    for (const [key, child] of item instanceof Map ? item : Object.entries(item)) if (child !== undefined) setEntry(map, String(key), convert(child));
    return map;
  };
  return convert(value);
}

type PlainFunction = (...args: unknown[]) => unknown;

/** Lets templates call a JavaScript function, which gets and returns plain values. */
export function createPlainFunction(call: PlainFunction, wholeNumbers?: WholeNumberType): GoFunction {
  const convertResult = (result: unknown): unknown => toTemplateValue(result, wholeNumbers);
  return {
    parameters: [anyType],
    isVariadic: true,
    call: (args) => {
      const result = call(...args.map((arg) => toPlainValue(arg)));
      return result instanceof Promise ? result.then(convertResult) : convertResult(result);
    },
  };
}

function createFunctionValue(call: PlainFunction): GoFunctionValue {
  return new GoFunctionValue(functionType, createPlainFunction(call));
}

/** Integers become numbers unless they are too large for one. */
export function toPlainValue(value: unknown): unknown {
  const copies = new Map<object, unknown>();
  const convert = (item: unknown): unknown => {
    if (isInteger(item)) {
      const integer = toBigInt(item);
      return Number.isSafeInteger(Number(integer)) ? Number(integer) : integer;
    }
    if (item === null || typeof item !== "object" || item instanceof Uint8Array) return item;
    if (item instanceof GoTime) return new Date(item.seconds * 1000 + Math.floor(item.nanoseconds / 1_000_000));
    const known = copies.get(item);
    if (known !== undefined) return known;
    if (isList(item)) {
      const list: unknown[] = [];
      copies.set(item, list);
      for (const child of item) list.push(convert(child));
      return list;
    }
    const map: GoMap = {};
    copies.set(item, map);
    for (const [key, child] of Object.entries(item instanceof GoStruct ? item.fields : item)) setEntry(map, key, convert(child));
    return map;
  };
  return convert(value);
}
