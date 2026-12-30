import { errorMessage } from "../compat/go-errors.js";
import { formatGoText, printGo, printGoLine, typeName } from "../compat/go-format.js";
import { goStringLength, hasInvalidBytes } from "../compat/go-string.js";
import { isGoUnicode17Printable } from "../compat/go-unicode.js";
import { escapeGoQuery } from "../compat/encoding/go-url.js";
import {
  deepEqual, GoComplex, GoFunctionValue, GoInteger, isList, isMap, isSameTime, isTrue, isUnsigned, toBigInt, toInt, typeOf,
  type GoFunction, type GoType,
} from "../compat/go-values.js";
import { GoTime } from "../compat/time/go-time.js";
import { compareUtf8 } from "../string-order.js";
import type { TemplateFunction } from "./template-exec.js";
import { define, defineVariadic, requireValue } from "./template-function.js";
import { readItem } from "./template-lists.js";

/* The functions that Go's text/template always has, and those of sprig that look at types. */

type BasicKind = "bool" | "int" | "uint" | "float" | "complex" | "string";

function getBasicKind(value: unknown): BasicKind | undefined {
  switch (typeof value) {
    case "boolean": return "bool";
    case "number": return "float";
    case "bigint": return "int";
    case "string": return "string";
    default:
      if (value instanceof GoInteger) return isUnsigned(value) ? "uint" : "int";
      return value instanceof GoComplex ? "complex" : undefined;
  }
}

const isWhole = (kind: BasicKind | undefined): boolean => kind === "int" || kind === "uint";
const isNil = (value: unknown): boolean => value === null || value === undefined || typeOf(value)?.isNil === true;

function reportIncompatible(left: unknown, right: unknown): never {
  throw new Error(`incompatible types for comparison: ${typeName(left)} and ${typeName(right)}`);
}

function isEqual(left: unknown, right: unknown): boolean {
  const leftKind = getBasicKind(left);
  const rightKind = getBasicKind(right);
  if (isWhole(leftKind) && isWhole(rightKind)) return toBigInt(left as GoInteger) === toBigInt(right as GoInteger);
  const leftType = typeOf(left);
  const rightType = typeOf(right);
  if (leftKind !== rightKind) return leftType && rightType ? reportIncompatible(left, right) : false;
  if (left instanceof GoComplex) return deepEqual(left, right);
  if (leftKind !== undefined) return left === right;
  if (leftType && rightType && leftType.kind !== rightType.kind) {
    throw new Error(formatGoText("non-comparable types %s: %v, %s: %v", [left, leftType.name, rightType.name, right]));
  }
  if (isNil(left) || isNil(right)) return isNil(left) === isNil(right);
  if (isList(right) || isMap(right) || right instanceof GoFunctionValue) throw new Error(formatGoText("non-comparable type %s: %v", [right, rightType?.name]));
  if (left instanceof GoTime && right instanceof GoTime) return isSameTime(left, right);
  return leftType?.kind === "struct" ? deepEqual(left, right) : left === right;
}

function equalsAny(value: unknown, others: readonly unknown[]): boolean {
  if (others.length === 0) throw new Error("missing argument for comparison");
  return others.some((other) => isEqual(value, other));
}

function isLess(left: unknown, right: unknown): boolean {
  const leftKind = getBasicKind(left);
  const rightKind = getBasicKind(right);
  if (leftKind === undefined || rightKind === undefined) throw new Error("invalid type for comparison");
  if (isWhole(leftKind) && isWhole(rightKind)) return toBigInt(left as GoInteger) < toBigInt(right as GoInteger);
  if (leftKind !== rightKind) return reportIncompatible(left, right);
  if (leftKind === "string") return compareUtf8(left as string, right as string) < 0;
  if (leftKind !== "float") throw new Error("invalid type for comparison");
  return (left as number) < (right as number);
}

const isLessOrEqual = (left: unknown, right: unknown): boolean => isLess(left, right) || isEqual(left, right);

/** The text that the escaping functions work on: a single string, or all arguments as print shows them. */
function toPrintedText(args: readonly unknown[]): string {
  const [first] = args;
  if (args.length === 1 && typeof first === "string") return first;
  return printGo(args.map((value) => {
    if (value === null || value === undefined) return "<no value>";
    const type = typeOf(value);
    return type?.toOutput ? type.toOutput(value as never) : value;
  }));
}

const htmlEscapes: Readonly<Record<string, string>> = { "\0": "\ufffd", "\"": "&#34;", "'": "&#39;", "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const scriptEscapes: Readonly<Record<string, string>> = {
  "\\": "\\\\", "'": "\\'", "\"": "\\\"", "<": "\\u003C", ">": "\\u003E", "&": "\\u0026", "=": "\\u003D",
};

function escapeScript(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\\'"<>&=\u0000-\u001f]|[^\u0000-\u007f]/gu, (character) => {
    const escaped = scriptEscapes[character];
    if (escaped !== undefined) return escaped;
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x80 && (hasInvalidBytes(character) || isGoUnicode17Printable(character))) return character;
    return `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

function getLength(value: unknown): GoInteger {
  if (value === undefined) requireValue(value);
  if (value === null) throw new Error("len of nil pointer");
  if (typeof value === "string") return toInt(goStringLength(value));
  if (isList(value)) return toInt(value.length);
  if (isMap(value)) return toInt(Object.keys(value).length);
  throw new Error(`len of type ${typeName(value).replace(/^\*/u, "")}`);
}

function readItems(value: unknown, indexes: readonly unknown[]): unknown {
  if (value === undefined || value === null) throw new Error("index of untyped nil");
  return indexes.reduce(readItem, value);
}

function prepareArgument(value: unknown, type: GoType): unknown {
  if (type.kind === "interface") return value ?? null;
  const actual = typeOf(value);
  if (!actual) throw new Error(`value is nil; should be of type ${type.name}`);
  if (actual.name !== type.name) throw new Error(`value has type ${actual.name}; should be ${type.name}`);
  return value;
}

/** Calls a function that is a value. Its name is the text in the template that led to it. */
function callFunction(name: string, target: unknown, args: readonly unknown[]): unknown {
  if (target === null || target === undefined) throw new Error("call of nil");
  if (!(target instanceof GoFunctionValue)) throw new Error(`non-function ${name} of type ${typeName(target)}`);
  const { parameters, isVariadic, call }: GoFunction = target.target;
  const required = isVariadic ? parameters.length - 1 : parameters.length;
  if (args.length < required || !isVariadic && args.length > required) {
    throw new Error(`wrong number of args for ${name}: got ${args.length} want ${isVariadic ? "at least " : ""}${required}`);
  }
  return call(args.map((value, index) => {
    try {
      return prepareArgument(value, parameters[Math.min(index, parameters.length - 1)] as GoType);
    } catch (error) {
      throw new Error(`arg ${index}: ${errorMessage(error)}`, { cause: error });
    }
  }));
}

export const builtinFunctions: Readonly<Record<string, TemplateFunction>> = {
  and: { ...defineVariadic(["value"], "value", (value) => value), special: "and" },
  or: { ...defineVariadic(["value"], "value", (value) => value), special: "or" },
  call: { ...defineVariadic(["value"], "value", () => undefined), call: ([name, target, ...args]) => callFunction(name as string, target, args), special: "call" },
  not: define(["value"], (value) => !isTrue(value)),
  len: define(["value"], getLength),
  index: defineVariadic(["value"], "value", (value, ...indexes) => readItems(value, indexes)),
  eq: defineVariadic(["value"], "value", (value, ...others) => equalsAny(value, others)),
  ne: define(["value", "value"], (left, right) => !isEqual(left, right)),
  lt: define(["value", "value"], isLess),
  le: define(["value", "value"], isLessOrEqual),
  gt: define(["value", "value"], (left, right) => !isLessOrEqual(left, right)),
  ge: define(["value", "value"], (left, right) => !isLess(left, right)),
  print: defineVariadic([], "any", (...args) => printGo(args)),
  printf: defineVariadic(["string"], "any", (format, ...args) => formatGoText(format, args)),
  println: defineVariadic([], "any", (...args) => printGoLine(args)),
  // eslint-disable-next-line no-control-regex
  html: defineVariadic([], "any", (...args) => toPrintedText(args).replace(/[\u0000"'&<>]/gu, (character) => htmlEscapes[character] ?? character)),
  js: defineVariadic([], "any", (...args) => escapeScript(toPrintedText(args))),
  urlquery: defineVariadic([], "any", (...args) => escapeGoQuery(toPrintedText(args))),
};

const getKind = (value: unknown): string => typeOf(value)?.kind ?? "invalid";

export const typeFunctions: Readonly<Record<string, TemplateFunction>> = {
  typeOf: define(["any"], typeName),
  typeIs: define(["string", "any"], (name, value) => typeName(value) === name),
  typeIsLike: define(["string", "any"], (name, value) => typeName(value) === name || typeName(value) === `*${name}`),
  kindOf: define(["any"], getKind),
  kindIs: define(["string", "any"], (name, value) => getKind(value) === name),
  deepEqual: define(["any", "any"], deepEqual),
};

