import { errorMessage } from "../compat/go-errors.js";
import { formatGoFloat } from "../compat/go-float.js";
import { quoteGoString } from "../compat/go-quote.js";
import { compileGoRegexp } from "../compat/go-regexp.js";
import { getSchemaLocation, type JsonSchema } from "./schema-location.js";
import type { SchemaResource } from "./json-schema-compiler.js";
import { JsonNumber, Rational } from "./json-number.js";
import { isRecord } from "../record.js";

/* The part of the port that checks values, see json-schema-compiler.ts. */

/** The resources of a document by JSON pointer, for schemas within a schema that follow another draft. */
type Resources = ReadonlyMap<string, SchemaResource>;

interface SchemaError {
  /** Several errors at once and references are not always shown themselves. */
  readonly kind: "group" | "reference" | "other";
  readonly path: readonly string[];
  readonly describe: () => string;
  readonly causes: readonly SchemaError[];
}

/** A schema that is being applied, and the one that led to it. */
interface Scope {
  readonly schema: JsonSchema;
  readonly keyword: string;
  /** Counts how deep the value is. Two scopes for the same value have the same number. */
  readonly depth: number;
  readonly parent?: Scope;
}

const typeNames = ["null", "boolean", "number", "integer", "string", "array", "object"];

/** Checks a value and returns the errors as one text. */
export function validateJsonSchema(schema: JsonSchema, value: unknown, resources?: Resources): string | undefined {
  const errors = validateRoot(schema, value, resources && { schema, resources });
  if (!errors) return undefined;
  const lines = [`jsonschema validation failed with ${quoteText(getSchemaLocation(schema))}`];
  const add = ({ kind, path, describe, causes }: SchemaError, indent: string): void => {
    let next = indent;
    if (kind !== "reference" || causes.length !== 1) {
      lines.push(`${indent}- at ${quoteText(path.map((token) => `/${escapeToken(token)}`).join(""))}: ${describe()}`);
      next += "  ";
    }
    for (const cause of causes) add(cause, next);
  };
  for (const error of errors) add(error, "");
  return lines.join("\n");
}

function validateRoot(schema: JsonSchema, value: unknown, meta: Meta | undefined): readonly SchemaError[] | undefined {
  const error = new Validation({ schema, value, path: [], scope: { schema, keyword: "", depth: 0 }, unevaluated: findUnevaluated(value, schema, false), wantsErrors: true, meta }).run();
  return error && ungroup(error);
}

function ungroup(error: SchemaError): readonly SchemaError[] {
  return error.kind === "group" ? error.causes : [error];
}

/** Set while schemas themselves are checked. */
interface Meta {
  readonly schema: JsonSchema;
  readonly resources: Resources;
}

interface ValidationInput {
  readonly schema: JsonSchema;
  readonly value: unknown;
  readonly path: readonly string[];
  readonly scope: Scope;
  readonly unevaluated: Unevaluated;
  /** Without this only the fact that there are errors matters. */
  readonly wantsErrors: boolean;
  readonly meta: Meta | undefined;
}

/** The property names and item numbers that no keyword has covered so far. */
interface Unevaluated {
  readonly properties: Set<string>;
  readonly items: Set<number>;
}

/** Applies one schema to one value. */
class Validation {
  private readonly errors: SchemaError[] = [];
  private readonly schema: JsonSchema;
  private readonly meta: Meta | undefined;

  constructor(private readonly input: ValidationInput) {
    const { schema, path, meta } = input;
    this.schema = schema;
    this.meta = meta;
    // Most schemas have no parts with an id of their own.
    if (meta?.schema !== schema || path.length > 0 && meta.resources.size === 1) return;
    const resource = meta.resources.get(path.map((token) => `/${escapeToken(token)}`).join(""));
    if (!resource) return;
    this.schema = resource.draft.metaschema;
    this.meta = { ...meta, schema: this.schema };
  }

  run(): SchemaError | undefined {
    const { schema, errors } = this;
    const { value, scope, wantsErrors } = this.input;
    if (schema.boolean !== undefined) return schema.boolean ? undefined : this.createError(() => "false schema");
    const cycle = findCycle(scope);
    if (cycle) {
      return this.createError(() => `both ${describeKeywordLocation(scope)} and ${describeKeywordLocation(cycle)} resolve to ${quoteGoString(getSchemaLocation(schema))} causing reference cycle`);
    }

    const type = getType(value);
    if (type === "invalid") return this.createError(() => "invalid jsonType float64");
    if (schema.types && !schema.types.has(type) && !(type === "number" && schema.types.has("integer") && Rational.from(value)?.isInteger)) {
      const wanted = typeNames.filter((name) => schema.types?.has(name));
      if (wanted.length > 0) return this.createError(() => `got ${type}, want ${wanted.join(" or ")}`);
    }
    if (schema.const && !isEqual(value, schema.const.value)) return this.createError(() => describeConst(schema.const?.value));
    if (schema.enum && !schema.enum.some((item) => isEqual(value, item))) return this.createError(() => describeEnum(schema.enum ?? []));
    if (schema.format && typeof value === "string") {
      const { name, check } = schema.format;
      try {
        check(value);
      } catch (error) {
        return this.createError(() => `${quoteText(value)} is not valid ${name}: ${errorMessage(error)}`);
      }
    }
    if (schema.ref) {
      const error = this.applyReference(schema.ref, "$ref");
      if (schema.draft < 2019) return error;
      this.addError(error);
    }

    if (Array.isArray(value)) this.checkList(value);
    else if (typeof value === "string") this.checkText(value);
    else if (type === "number") this.checkNumber(Rational.from(value));
    else if (isRecord(value)) this.checkObject(value);

    if (errors.length === 0 || wantsErrors) {
      if (schema.draft >= 2019) this.applyDynamicReferences();
      this.applyConditions();
      if (schema.draft >= 2019) this.checkUnevaluated();
    }
    if (errors.length <= 1) return errors[0];
    return { ...this.createError(() => "validation failed", errors), kind: "group" };
  }

  private checkObject(value: Readonly<Record<string, unknown>>): void {
    const { schema, errors } = this;
    const { wantsErrors, unevaluated } = this.input;
    const names = Object.keys(value);
    this.checkSize("Properties", names.length, schema.minProperties, schema.maxProperties);
    if (schema.required) this.checkRequired(value, schema.required, (missing) =>
      `missing ${missing.length === 1 ? "property" : "properties"} ${quoteAll(missing)}`);
    if (!wantsErrors && errors.length > 0) return;

    const checkDependency = (name: string, required: readonly string[]): void => {
      this.checkRequired(value, required, (missing) => `properties ${quoteAll(missing)} required, if ${quoteText(name)} exists`);
    };
    for (const [name, dependency] of schema.dependencies ?? []) {
      if (!Object.hasOwn(value, name)) continue;
      if (isList(dependency)) checkDependency(name, dependency);
      else this.addError(this.applyToSame(dependency));
    }

    const additional: string[] = [];
    for (const name of names) {
      if (!wantsErrors && errors.length > 0) return;
      const property = schema.properties?.get(name);
      const schemas = property ? [property] : [];
      for (const [pattern, item] of schema.patternProperties ?? []) if (compileGoRegexp(pattern).matcher(name).find()) schemas.push(item);
      for (const item of schemas) this.addError(this.applyToPart(item, value[name], name));
      if (schemas.length === 0) {
        if (schema.additionalProperties === undefined) continue;
        if (schema.additionalProperties === false) additional.push(name);
        else if (schema.additionalProperties !== true) this.addError(this.applyToPart(schema.additionalProperties, value[name], name));
      }
      unevaluated.properties.delete(name);
    }
    if (additional.length > 0) this.fail(() => `additional properties ${quoteAll(additional)} not allowed`);

    if (schema.propertyNames) {
      for (const name of names) {
        const causes = validateRoot(schema.propertyNames, name, this.meta);
        if (causes) this.fail(() => `invalid propertyName ${quoteText(name)}`, causes);
      }
    }
    for (const [name, dependent] of schema.dependentSchemas ?? []) if (Object.hasOwn(value, name)) this.addError(this.applyToSame(dependent));
    for (const [name, required] of schema.dependentRequired ?? []) if (Object.hasOwn(value, name)) checkDependency(name, required);
  }

  private checkRequired(value: object, required: readonly string[], describe: (missing: readonly string[]) => string): void {
    const missing = required.filter((name) => !Object.hasOwn(value, name));
    if (missing.length > 0) this.fail(() => describe(missing));
  }

  private checkSize(name: string, size: number, lowest: number | undefined, highest: number | undefined): void {
    if (lowest !== undefined && size < lowest) this.fail(() => `min${name}: got ${formatNumber(size)}, want ${formatNumber(lowest)}`);
    if (highest !== undefined && size > highest) this.fail(() => `max${name}: got ${formatNumber(size)}, want ${formatNumber(highest)}`);
  }

  private checkList(value: readonly unknown[]): void {
    const { schema } = this;
    this.checkSize("Items", value.length, schema.minItems, schema.maxItems);
    if (schema.uniqueItems) {
      const seen = new Map<string, number>();
      for (const [index, item] of value.entries()) {
        const key = toComparisonKey(item);
        const first = seen.get(key);
        if (first !== undefined) {
          this.fail(() => `items at ${formatNumber(first)} and ${formatNumber(index)} are equal`);
          break;
        }
        seen.set(key, index);
      }
    }

    const prefix = schema.prefixItems ?? [];
    for (const [index, item] of value.entries()) {
      const itemSchema = prefix[index] ?? schema.items;
      if (typeof itemSchema === "object") this.addError(this.applyToPart(itemSchema, item, String(index)));
    }
    const rest = value.length - prefix.length;
    if (schema.items === false && rest > 0) this.fail(() => `last ${formatNumber(rest)} additionalItem(s) not allowed`);
    if (schema.contains) this.checkContains(schema.contains, value);
  }

  private checkContains(contains: JsonSchema, value: readonly unknown[]): void {
    const { draft, minContains, maxContains } = this.schema;
    const failures: SchemaError[] = [];
    const matches: number[] = [];
    for (const [index, item] of value.entries()) {
      const error = this.applyToPart(contains, item, String(index));
      if (error) failures.push(error);
      else {
        matches.push(index);
        if (draft >= 2020) this.input.unevaluated.items.delete(index);
      }
    }
    const matched = (): string => `matched ${formatNumber(matches.length)} items at ${matches.join(" ")}`;
    if (minContains === undefined) {
      if (matches.length === 0) this.fail(() => "no items match contains schema", failures);
    } else if (matches.length < minContains) {
      this.fail(() => `min ${formatNumber(minContains)} items required to match contains schema, but ${matches.length === 0 ? "none matched" : matched()}`, failures);
    }
    if (maxContains !== undefined && matches.length > maxContains) {
      this.fail(() => `max ${formatNumber(maxContains)} items required to match contains schema, but ${matched()}`);
    }
  }

  private checkText(value: string): void {
    const { schema } = this;
    const { minLength, maxLength, pattern } = schema;
    if (minLength !== undefined || maxLength !== undefined) this.checkSize("Length", Array.from(value).length, minLength, maxLength);
    if (pattern !== undefined && !compileGoRegexp(pattern).matcher(value).find()) this.fail(() => `${quoteText(value)} does not match pattern ${quoteText(pattern)}`);
  }

  private checkNumber(value: Rational | undefined): void {
    if (!value) return;
    const { schema } = this;
    const check = (name: "minimum" | "maximum" | "exclusiveMinimum" | "exclusiveMaximum" | "multipleOf", isValid: (limit: Rational) => boolean): void => {
      const limit = schema[name];
      if (limit && !isValid(limit)) this.fail(() => `${name}: got ${formatNumber(value.toNumber())}, want ${formatNumber(limit.toNumber())}`);
    };
    check("minimum", (limit) => value.compare(limit) >= 0);
    check("maximum", (limit) => value.compare(limit) <= 0);
    check("exclusiveMinimum", (limit) => value.compare(limit) > 0);
    check("exclusiveMaximum", (limit) => value.compare(limit) < 0);
    check("multipleOf", (divisor) => value.isMultipleOf(divisor));
  }

  private applyConditions(): void {
    const { schema } = this;
    const { wantsErrors, unevaluated } = this.input;
    if (schema.not && !this.applyToSame(schema.not, { wantsErrors: false })) this.fail(() => "'not' failed");

    if (schema.allOf) {
      const failures: SchemaError[] = [];
      for (const item of schema.allOf) {
        const error = this.applyToSame(item);
        if (error) failures.push(error);
        if (error && !wantsErrors) break;
      }
      if (failures.length > 0) this.fail(() => "'allOf' failed", failures);
    }

    if (schema.anyOf && schema.anyOf.length > 0) {
      const failures: SchemaError[] = [];
      let isMatched = false;
      for (const item of schema.anyOf) {
        const error = this.applyToSame(item);
        if (error) failures.push(error);
        else {
          isMatched = true;
          // The other schemas can still cover more properties.
          if (unevaluated.properties.size === 0 && unevaluated.items.size === 0) break;
        }
      }
      if (!isMatched) this.fail(() => "'anyOf' failed", failures);
    }

    if (schema.oneOf && schema.oneOf.length > 0) {
      const failures: SchemaError[] = [];
      let match: number | undefined;
      for (const [index, item] of schema.oneOf.entries()) {
        const error = this.applyToSame(item, { wantsErrors: match === undefined });
        if (error) {
          failures.push(error);
          continue;
        }
        if (match !== undefined) {
          const first = match;
          this.fail(() => `'oneOf' failed, subschemas ${formatNumber(first)}, ${formatNumber(index)} matched`);
          break;
        }
        match = index;
      }
      if (match === undefined) this.fail(() => "'oneOf' failed, none matched", failures);
    }

    if (schema.if) {
      const next = this.applyToSame(schema.if, { wantsErrors: false }) ? schema.else : schema.then;
      if (next) this.addError(this.applyToSame(next));
    }
  }

  private checkUnevaluated(): void {
    const { schema } = this;
    const { value, unevaluated } = this.input;
    if (schema.unevaluatedProperties && isRecord(value) && getType(value) === "object") {
      for (const name of unevaluated.properties) this.addError(this.applyToPart(schema.unevaluatedProperties, value[name], name));
      unevaluated.properties.clear();
    }
    if (schema.unevaluatedItems && Array.isArray(value)) {
      for (const index of unevaluated.items) this.addError(this.applyToPart(schema.unevaluatedItems, value[index], String(index)));
      unevaluated.items.clear();
    }
  }

  private applyDynamicReferences(): void {
    const { recursiveRef, dynamicRef } = this.schema;
    if (recursiveRef) {
      let target = recursiveRef;
      if (target.recursiveAnchor) {
        for (let scope: Scope | undefined = this.input.scope; scope; scope = scope.parent) if (scope.schema.resource.recursiveAnchor) target = scope.schema;
      }
      this.addError(this.applyReference(target, "$recursiveRef"));
    }
    if (dynamicRef) {
      let target = dynamicRef.schema;
      if (dynamicRef.anchor !== "" && target.dynamicAnchor === dynamicRef.anchor) {
        for (let scope: Scope | undefined = this.input.scope; scope; scope = scope.parent) target = scope.schema.resource.dynamicAnchors.get(dynamicRef.anchor) ?? target;
      }
      this.addError(this.applyReference(target, "$dynamicRef"));
    }
  }

  private applyReference(target: JsonSchema, keyword: string): SchemaError | undefined {
    const error = this.applyToSame(target, { keyword });
    return error && { ...this.createError(() => "validation failed", ungroup(error)), kind: "reference" };
  }

  /** Applies another schema to this value. */
  private applyToSame(schema: JsonSchema, { keyword = "", wantsErrors = true } = {}): SchemaError | undefined {
    const { value, path, scope, unevaluated } = this.input;
    const covered = findUnevaluated(value, schema, unevaluated.properties.size > 0 || unevaluated.items.size > 0);
    const error = new Validation({
      schema,
      value,
      path,
      scope: { schema, keyword, depth: scope.depth, parent: scope },
      unevaluated: covered,
      wantsErrors: wantsErrors && this.input.wantsErrors,
      meta: this.meta,
    }).run();
    if (!error) {
      for (const name of unevaluated.properties) if (!covered.properties.has(name)) unevaluated.properties.delete(name);
      for (const index of unevaluated.items) if (!covered.items.has(index)) unevaluated.items.delete(index);
    }
    return error;
  }

  /** Applies a schema to a property or an item of this value. */
  private applyToPart(schema: JsonSchema, value: unknown, token: string): SchemaError | undefined {
    const { path, scope, wantsErrors } = this.input;
    return new Validation({
      schema,
      value,
      path: [...path, token],
      scope: { schema, keyword: "", depth: scope.depth + 1, parent: scope },
      unevaluated: findUnevaluated(value, schema, false),
      wantsErrors,
      meta: this.meta,
    }).run();
  }

  private createError(describe: () => string, causes: readonly SchemaError[] = []): SchemaError {
    return { kind: "other", path: this.input.path, describe, causes };
  }

  private fail(describe: () => string, causes?: readonly SchemaError[]): void {
    this.errors.push(this.createError(describe, causes));
  }

  private addError(error: SchemaError | undefined): void {
    if (error) this.errors.push(error);
  }
}

function findUnevaluated(value: unknown, schema: JsonSchema, isWanted: boolean): Unevaluated {
  const properties = new Set<string>();
  const items = new Set<number>();
  if (Array.isArray(value)) {
    if (!schema.evaluatesAllItems && (isWanted || schema.unevaluatedItems)) {
      for (let index = schema.evaluatedItemCount; index < value.length; index += 1) items.add(index);
    }
  } else if (getType(value) === "object" && !schema.evaluatesAllProperties && (isWanted || schema.unevaluatedProperties)) {
    for (const name of Object.keys(value as object)) properties.add(name);
  }
  return { properties, items };
}

function findCycle(scope: Scope): Scope | undefined {
  for (let other = scope.parent; other && other.depth === scope.depth; other = other.parent) if (other.schema === scope.schema) return other;
  return undefined;
}

function describeKeywordLocation(scope: Scope): string {
  let location = "";
  for (let current = scope; current.parent; current = current.parent) {
    location = (current.keyword === "" ? getSchemaLocation(current.schema).slice(getSchemaLocation(current.parent.schema).length) : `/${escapeToken(current.keyword)}`) + location;
  }
  return location;
}

function getType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "bigint" || value instanceof JsonNumber) return "number";
  if (typeof value === "number" || value instanceof Number) return Number.isFinite(Number(value)) ? "number" : "invalid";
  return typeof value;
}

function isEqual(left: unknown, right: unknown): boolean {
  const type = getType(left);
  if (type !== getType(right)) return false;
  if (type === "number") return Rational.from(left)?.toKey() === Rational.from(right)?.toKey();
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => isEqual(item, right[index]));
  if (!isRecord(left) || !isRecord(right)) return left === right;
  const names = Object.keys(left);
  return names.length === Object.keys(right).length && names.every((name) => Object.hasOwn(right, name) && isEqual(left[name], right[name]));
}

/** Gives equal values the same text. */
function toComparisonKey(value: unknown): string {
  if (getType(value) === "number") return Rational.from(value)?.toKey() ?? String(value);
  if (Array.isArray(value)) return `[${value.map(toComparisonKey).join()}]`;
  if (!isRecord(value)) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((name) => `${JSON.stringify(name)}:${toComparisonKey(value[name])}`).join()}}`;
}

function isList(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

function describeConst(wanted: unknown): string {
  return wanted !== null && ["array", "object"].includes(getType(wanted)) ? "'const' failed" : `value must be ${formatValue(wanted)}`;
}

function describeEnum(wanted: readonly unknown[]): string {
  if (wanted.some((item) => ["array", "object"].includes(getType(item)))) return "'enum' failed";
  return `value must be ${wanted.length === 1 ? "" : "one of "}${wanted.map(formatValue).join(", ")}`;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return quoteText(value);
  if (value === null) return "<nil>";
  return typeof value === "number" ? formatGoFloat(value) : String(value);
}

/** Writes a number like Go's message printer for English, such as "1,234.5" and "1.5×10⁰⁶". */
function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return value < 0 ? "-∞" : "∞";
  const [mantissa = "", exponent] = formatGoFloat(value).split("e");
  if (exponent === undefined) return mantissa.replace(/^-?\d+/u, (digits) => digits.replace(/\B(?=(?:\d{3})+$)/gu, ","));
  return `${mantissa}×10${exponent.replace("+", "").replace("-", "⁻").replace(/\d/gu, (digit) => "⁰¹²³⁴⁵⁶⁷⁸⁹".charAt(Number(digit)))}`;
}

function escapeToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

function quoteText(text: string): string {
  // A backslash at the end stands before the closing quote, so Go drops one there.
  return `'${quoteGoString(text).replaceAll('\\"', '"').replaceAll("'", "\\'").slice(1, -1)}'`;
}

function quoteAll(texts: readonly string[]): string {
  return texts.map(quoteText).join(", ");
}
