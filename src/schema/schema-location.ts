import { escapeGoPathSegment } from "../compat/encoding/go-url.js";
import type { Rational } from "./json-number.js";
import type { FormatCheck } from "./json-schema-formats.js";

/*
 * Prepares JSON Schemas for validation. This and json-schema-validator.ts are a port of the library that Helm uses,
 * github.com/santhosh-tekuri/jsonschema/v6 (Apache License 2.0), so that both accept the same schemas and values
 * and give the same errors. Helm registers no vocabularies of its own, so support for them is left out.
 */

/** A schema that is ready for use. Each property belongs to the keyword with the same name. */
export interface JsonSchema {
  readonly url: string;
  /** The JSON pointer within the document. */
  readonly pointer: string;
  draft: number;
  /** The nearest schema with an id of its own, or the whole document. */
  resource: JsonSchema;
  readonly dynamicAnchors: Map<string, JsonSchema>;
  evaluatesAllProperties: boolean;
  evaluatesAllItems: boolean;
  evaluatedItemCount: number;

  /** Set for the schemas true and false, and for {}. */
  boolean?: boolean;
  ref?: JsonSchema;
  recursiveRef?: JsonSchema;
  recursiveAnchor?: boolean;
  dynamicRef?: { readonly schema: JsonSchema; readonly anchor: string };
  dynamicAnchor?: string;
  types?: ReadonlySet<string>;
  enum?: readonly unknown[];
  const?: { readonly value: unknown };
  not?: JsonSchema;
  allOf?: readonly JsonSchema[];
  anyOf?: readonly JsonSchema[];
  oneOf?: readonly JsonSchema[];
  if?: JsonSchema;
  then?: JsonSchema;
  else?: JsonSchema;
  format?: { readonly name: string; readonly check: FormatCheck };

  maxProperties?: number;
  minProperties?: number;
  required?: readonly string[];
  propertyNames?: JsonSchema;
  properties?: ReadonlyMap<string, JsonSchema>;
  /** The schemas by regular expression. */
  patternProperties?: ReadonlyMap<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  dependencies?: ReadonlyMap<string, readonly string[] | JsonSchema>;
  dependentRequired?: ReadonlyMap<string, readonly string[]>;
  dependentSchemas?: ReadonlyMap<string, JsonSchema>;
  unevaluatedProperties?: JsonSchema;

  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  contains?: JsonSchema;
  minContains?: number;
  maxContains?: number;
  /** The schemas of the first items, called "items" before draft 2020-12. */
  prefixItems?: readonly JsonSchema[];
  /** The schema of the items after them, called "additionalItems" before draft 2020-12 if there are any. */
  items?: boolean | JsonSchema;
  unevaluatedItems?: JsonSchema;

  minLength?: number;
  maxLength?: number;
  /** A regular expression. */
  pattern?: string;

  maximum?: Rational;
  minimum?: Rational;
  exclusiveMaximum?: Rational;
  exclusiveMinimum?: Rational;
  multipleOf?: Rational;
}

export function getSchemaLocation({ url, pointer }: JsonSchema): string {
  return `${url}#${encodeFragment(pointer)}`;
}

export function encodeFragment(fragment: string): string {
  return fragment.split("/").map(escapeGoPathSegment).join("/");
}
