import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { compileGoRegexp } from "../compat/go-regexp.js";
import { escapeGoPathSegment, formatGoUrl, parseGoUrl, resolveReference, unescapeGoPath } from "../compat/encoding/go-url.js";
import { Rational } from "./json-number.js";
import { schemaFormats, type FormatCheck } from "./json-schema-formats.js";
import { metaschemas } from "./json-schema-metaschemas.js";
import { validateJsonSchema } from "./json-schema-validator.js";
import { isRecord } from "../record.js";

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

export interface SchemaResource {
  readonly pointer: string;
  readonly id: string;
  draft: Draft;
  readonly anchors: Map<string, string>;
  readonly dynamicAnchors: Set<string>;
}

interface SchemaDocument {
  readonly url: string;
  readonly content: unknown;
  /** The resources by their JSON pointer. */
  readonly resources: Map<string, SchemaResource>;
  readonly processed: Set<string>;
}

/** Loads a document that is not a metaschema, or throws an error that says why not. */
type SchemaLoader = (url: string) => unknown;

type JsonObject = Readonly<Record<string, unknown>>;

/** Where a schema can hold other schemas. A "*" stands for each property or item. */
const draft4Places = [
  "definitions/*", "not", "allOf/*", "anyOf/*", "oneOf/*", "properties/*", "additionalProperties", "patternProperties/*",
  "items", "items/*", "additionalItems", "dependencies/*",
];
const draft6Places = [...draft4Places, "propertyNames", "contains"];
const draft7Places = [...draft6Places, "if", "then", "else"];
const draft2019Places = [...draft7Places, "$defs/*", "dependentSchemas/*", "unevaluatedProperties", "unevaluatedItems", "contentSchema"];

export class Draft {
  private compiled?: JsonSchema;

  constructor(readonly version: number, private readonly url: string, readonly idKeyword: string, readonly places: readonly string[]) {}

  /** The schema for schemas. */
  get metaschema(): JsonSchema {
    return this.compiled ??= metaschemaCompiler.compile(this.url);
  }

  getId(schema: JsonObject): string {
    // Before draft 2019-09 everything next to a "$ref" is ignored.
    if (this.version < 2019 && Object.hasOwn(schema, "$ref")) return "";
    return splitFragment(getText(schema, this.idKeyword) ?? "")[0];
  }
}

const drafts: Readonly<Record<string, Draft>> = {
  "draft-04/schema": new Draft(4, "http://json-schema.org/draft-04/schema", "id", draft4Places),
  "draft-06/schema": new Draft(6, "http://json-schema.org/draft-06/schema", "$id", draft6Places),
  "draft-07/schema": new Draft(7, "http://json-schema.org/draft-07/schema", "$id", draft7Places),
  "draft/2019-09/schema": new Draft(2019, "https://json-schema.org/draft/2019-09/schema", "$id", draft2019Places),
  "draft/2020-12/schema": new Draft(2020, "https://json-schema.org/draft/2020-12/schema", "$id", [...draft2019Places, "prefixItems/*"]),
};
const latestDraftPath = "draft/2020-12/schema";
const latestDraft = drafts[latestDraftPath] as Draft;

export class JsonSchemaCompiler {
  private readonly schemas = new Map<string, JsonSchema>();
  private readonly queue: JsonSchema[] = [];
  private readonly documents = new Map<string, SchemaDocument>();
  private readonly loaded = new Map<string, unknown>();

  constructor(private readonly loader: SchemaLoader, private readonly options: { readonly isMetaschema?: boolean } = {}) {}

  add(url: string, content: unknown): void {
    this.loaded.set(url, content);
  }

  /** Compiles a document and everything that it refers to. */
  compile(url: string): JsonSchema {
    this.getDocument(url);
    const schema = this.request(url, "");
    for (let next = this.queue.shift(); next; next = this.queue.shift()) this.compileSchema(next);
    return schema;
  }

  private request(url: string, pointer: string): JsonSchema {
    const key = `${url}#${pointer}`;
    let schema = this.schemas.get(key);
    if (!schema) {
      const created = {
        url, pointer, draft: 0, dynamicAnchors: new Map<string, JsonSchema>(), evaluatesAllProperties: false, evaluatesAllItems: false, evaluatedItemCount: 0,
      };
      schema = Object.assign(created, { resource: created as unknown as JsonSchema });
      this.schemas.set(key, schema);
      this.queue.push(schema);
    }
    return schema;
  }

  private load(url: string): unknown {
    if (this.loaded.has(url)) return this.loaded.get(url);
    let content: unknown;
    const path = /^https?:\/\/json-schema\.org\/(.*)$/su.exec(url)?.[1] ?? "";
    const metaschemaPath = path === "schema" ? latestDraftPath : path;
    if (Object.hasOwn(metaschemas, metaschemaPath)) content = metaschemas[metaschemaPath];
    else {
      try {
        content = this.loader(url);
      } catch (error) {
        throw new Error(`failing loading ${quoteGoString(url)}: ${errorMessage(error)}`, { cause: error });
      }
    }
    this.loaded.set(url, content);
    return content;
  }

  private getDocument(url: string): SchemaDocument {
    let document = this.documents.get(url);
    if (!document) {
      document = { url, content: this.load(url), resources: new Map(), processed: new Set() };
      this.collectResources(document, document.content, url, "", latestDraft);
      if (!/^https?:\/\/json-schema\.org\//u.test(url)) this.validate(document, document.content, "");
      this.documents.set(url, document);
    }
    return document;
  }

  /** Finds the draft that "$schema" asks for, if necessary by loading that schema too. */
  private findDraft(url: string, pointer: string, content: unknown, defaultDraft: Draft, visited = new Set<string>()): Draft {
    const declared = isRecord(content) ? getText(content, "$schema") : undefined;
    if (declared === undefined) return defaultDraft;
    const [schemaUrl, fragment] = splitFragment(declared);
    const path = /^(?:https?:\/\/)?json-schema\.org\/(.*)$/su.exec(schemaUrl)?.[1] ?? "";
    const known = path === "schema" ? latestDraft : Object.hasOwn(drafts, path) ? drafts[path] : undefined;
    if (known && fragment === "") return known;
    try {
      parseGoUrl(schemaUrl);
    } catch (error) {
      throw new Error(`invalid $schema in ${quoteGoString(`${url}#${encodeFragment(pointer)}`)}: ${errorMessage(error)}`, { cause: error });
    }
    if (pointer === "" && schemaUrl === url) throw new Error(`draft ${quoteGoString(schemaUrl)} is not supported`);
    if (visited.has(schemaUrl)) throw new Error(`cycle in resolving $schema in ${quoteGoString(schemaUrl)}`);
    visited.add(schemaUrl);
    return this.findDraft(schemaUrl, "", this.load(schemaUrl), defaultDraft, visited);
  }

  /** Finds the ids and anchors in a schema and in all schemas within it. */
  private collectResources(document: SchemaDocument, content: unknown, parentId: string, pointer: string, parentDraft: Draft): void {
    if (document.processed.has(pointer)) return;
    const { resources } = document;
    const addResource = (id: string, draft: Draft): void => {
      resources.set(pointer, { pointer, id, draft, anchors: new Map(), dynamicAnchors: new Set() });
    };
    if (!isRecord(content)) {
      if (pointer === "") addResource(parentId, parentDraft);
      document.processed.add(pointer);
      return;
    }

    let declaresDraft = getText(content, "$schema") !== undefined;
    let draft = this.findDraft(document.url, pointer, content, parentDraft);
    let id = draft.getId(content);
    if (id === "" && pointer !== "") {
      // Only a schema with an id can choose a draft.
      draft = parentDraft;
      declaresDraft = false;
      id = draft.getId(content);
    }

    let base = parentId;
    if (id !== "") {
      try {
        base = resolveSchemaUrl(parentId, id).url;
      } catch (error) {
        throw new Error(`error in parsing id at ${quoteGoString(`${document.url}#${encodeFragment(pointer)}`)}`, { cause: error });
      }
    }
    if (id !== "" || pointer === "") {
      const existing = findResource(document, base);
      if (existing && existing.pointer !== pointer) {
        throw new Error(`duplicate id ${quoteGoString(base)} in ${quoteGoString(document.url)} at ${quoteGoString(pointer)} and ${quoteGoString(existing.pointer)}`);
      }
      if (!existing) addResource(base, declaresDraft ? draft : parentDraft);
    }

    const resource = findResource(document, base);
    if (!resource) throw new Error("baseres is nil");
    collectAnchors(document, content, pointer, resource);
    for (const [childPointer, child] of findSubschemas(draft.places, content, pointer)) this.collectResources(document, child, base, childPointer, resource.draft);
    document.processed.add(pointer);
  }

  /** Prepares a part of a document that "$ref" points to although no schema is expected there. */
  private ensureSchema(url: string, pointer: string): SchemaDocument {
    const document = this.getDocument(url);
    if (document.processed.has(pointer)) return document;
    const content = lookUp(document, pointer);
    const parent = getResource(document, pointer);
    this.collectResources(document, content, parent.id, pointer, parent.draft);
    if (!document.resources.has(pointer)) collectAnchors(document, content, pointer, getResource(document, pointer));
    this.validate(document, content, pointer);
    return document;
  }

  private validate(document: SchemaDocument, content: unknown, pointer: string): void {
    const error = validateJsonSchema(getResource(document, pointer).draft.metaschema, content, document.resources);
    if (error !== undefined) throw new Error(`${quoteGoString(`${document.url}#${encodeFragment(pointer)}`)} is not valid against metaschema: ${error}`);
  }

  private compileSchema(schema: JsonSchema): void {
    const { url, pointer } = schema;
    const document = this.ensureSchema(url, pointer);
    const content = lookUp(document, pointer);
    const resource = getResource(document, pointer);
    schema.draft = resource.draft.version;
    schema.resource = this.request(url, resource.pointer);
    if (schema.draft >= 2020 && schema === schema.resource) {
      for (const anchor of resource.dynamicAnchors) schema.dynamicAnchors.set(anchor, this.request(url, resource.anchors.get(anchor) ?? ""));
    }

    if (typeof content === "boolean") schema.boolean = content;
    else if (isRecord(content)) {
      if (Object.keys(content).length === 0) schema.boolean = true;
      else this.compileKeywords(schema, content, document, resource);
    }
    schema.evaluatesAllProperties = schema.additionalProperties !== undefined;
    schema.evaluatesAllItems = schema.items !== undefined;
    schema.evaluatedItemCount = schema.prefixItems?.length ?? 0;
  }

  private compileKeywords(schema: JsonSchema, content: JsonObject, document: SchemaDocument, resource: SchemaResource): void {
    const { draft } = schema;
    const keywords = new KeywordReader(schema, content, (pointer) => this.request(schema.url, pointer));
    const setReference = (name: "ref" | "recursiveRef"): void => {
      const target = getText(content, `$${name}`);
      if (target !== undefined) schema[name] = this.resolveSchema(document, resource, target);
    };

    setReference("ref");
    // Before draft 2019-09 "$ref" replaces the keywords of draft 4, but the library still looks at the newer ones.
    if (draft >= 2019 || !schema.ref) compileDraft4Keywords(keywords, this.options.isMetaschema ?? false);
    if (draft >= 6) {
      keywords.setSchema("contains");
      keywords.setSchema("propertyNames");
      if (Object.hasOwn(content, "const")) schema.const = { value: content.const };
    }
    if (draft >= 7) {
      keywords.setSchema("if");
      if (schema.if && content.if !== false) keywords.setSchema("then");
      if (schema.if && content.if !== true) keywords.setSchema("else");
    }
    if (draft >= 2019) {
      setReference("recursiveRef");
      schema.recursiveAnchor = content.$recursiveAnchor === true;
      if (schema.contains) {
        keywords.setInteger("minContains");
        keywords.setInteger("maxContains");
      }
      const dependentRequired = getObject(content, "dependentRequired");
      if (dependentRequired) {
        schema.dependentRequired = new Map(Object.entries(dependentRequired).flatMap(([name, value]) => Array.isArray(value) ? [[name, value.filter(isText)]] : []));
      }
      keywords.setMap("dependentSchemas");
      keywords.setSchema("unevaluatedItems");
      keywords.setSchema("unevaluatedProperties");
    }
    if (draft >= 2020) {
      const dynamicTarget = getText(content, "$dynamicRef");
      if (dynamicTarget !== undefined) {
        const fragment = unescapeFragment(dynamicTarget)[1];
        schema.dynamicRef = { schema: this.resolveSchema(document, resource, dynamicTarget), anchor: isPointer(fragment) ? "" : fragment };
      }
      const dynamicAnchor = getText(content, "$dynamicAnchor");
      if (dynamicAnchor !== undefined) schema.dynamicAnchor = dynamicAnchor;
      keywords.setList("prefixItems");
      keywords.setSchema("items");
    }
  }

  private resolveSchema(document: SchemaDocument, resource: SchemaResource, reference: string): JsonSchema {
    const { url, fragment } = resolveSchemaUrl(resource.id, reference);
    const local = url === document.url ? getResource(document, "") : findResource(document, url);
    if (local) return this.request(document.url, resolveFragment(document, local, fragment));
    const other = this.getDocument(url);
    return this.request(url, resolveFragment(other, getResource(other, ""), fragment));
  }
}

/** The keywords of one schema. Each method sets a keyword only if the schema has it with the right type. */
class KeywordReader {
  constructor(readonly schema: JsonSchema, readonly content: JsonObject, private readonly request: (pointer: string) => JsonSchema) {}

  /** Requests the schema at a place within this one. */
  at(...tokens: readonly string[]): JsonSchema {
    return this.request(this.schema.pointer + tokens.map((token) => `/${escapePointerToken(token)}`).join(""));
  }

  getSchemas(name: string): readonly JsonSchema[] | undefined {
    return getList(this.content, name)?.map((_item, index) => this.at(name, String(index)));
  }

  getSchemaMap(name: string): ReadonlyMap<string, JsonSchema> | undefined {
    const value = getObject(this.content, name);
    return value && new Map(Object.keys(value).map((key) => [key, this.at(name, key)]));
  }

  getBooleanOrSchema(name: string): boolean | JsonSchema | undefined {
    const value = this.content[name];
    if (typeof value === "boolean") return value;
    return Object.hasOwn(this.content, name) ? this.at(name) : undefined;
  }

  setSchema(name: "not" | "items" | "contains" | "propertyNames" | "if" | "then" | "else" | "unevaluatedItems" | "unevaluatedProperties"): void {
    if (Object.hasOwn(this.content, name)) this.schema[name] = this.at(name);
  }

  setList(name: "allOf" | "anyOf" | "oneOf" | "prefixItems"): void {
    const schemas = this.getSchemas(name);
    if (schemas) this.schema[name] = schemas;
  }

  setMap(name: "properties" | "patternProperties" | "dependentSchemas"): void {
    const schemas = this.getSchemaMap(name);
    if (schemas) this.schema[name] = schemas;
  }

  setNumber(name: "multipleOf" | "maximum" | "minimum" | "exclusiveMaximum" | "exclusiveMinimum", source: string = name): void {
    const value = Rational.from(this.content[source]);
    if (value) this.schema[name] = value;
  }

  setInteger(name: "minLength" | "maxLength" | "minItems" | "maxItems" | "minProperties" | "maxProperties" | "minContains" | "maxContains"): void {
    const value = Rational.from(this.content[name]);
    if (value?.isInteger) this.schema[name] = value.toNumber();
  }
}

function compileDraft4Keywords(keywords: KeywordReader, isMetaschema: boolean): void {
  const { schema, content } = keywords;
  keywords.setList("allOf");
  keywords.setList("anyOf");
  keywords.setList("oneOf");
  keywords.setSchema("not");
  const firstItems = schema.draft < 2020 ? keywords.getSchemas("items") : undefined;
  if (firstItems) {
    schema.prefixItems = firstItems;
    const items = keywords.getBooleanOrSchema("additionalItems");
    if (items !== undefined) schema.items = items;
  } else if (schema.draft < 2020) keywords.setSchema("items");
  keywords.setMap("properties");
  keywords.setMap("patternProperties");
  const additionalProperties = keywords.getBooleanOrSchema("additionalProperties");
  if (additionalProperties !== undefined) schema.additionalProperties = additionalProperties;
  const dependencies = getObject(content, "dependencies");
  if (dependencies) {
    schema.dependencies = new Map(Object.entries(dependencies).map(([name, value]) => [name, Array.isArray(value) ? value.filter(isText) : keywords.at("dependencies", name)]));
  }

  const types = Object.hasOwn(content, "type") ? [content.type].flat().filter(isText) : [];
  if (types.length > 0) schema.types = new Set(types);
  const allowedValues = getList(content, "enum");
  if (allowedValues) schema.enum = allowedValues;
  keywords.setNumber("multipleOf");
  if (content.exclusiveMaximum === true) keywords.setNumber("exclusiveMaximum", "maximum");
  else {
    keywords.setNumber("maximum");
    keywords.setNumber("exclusiveMaximum");
  }
  if (content.exclusiveMinimum === true) keywords.setNumber("exclusiveMinimum", "minimum");
  else {
    keywords.setNumber("minimum");
    keywords.setNumber("exclusiveMinimum");
  }
  for (const name of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"] as const) keywords.setInteger(name);
  const pattern = getText(content, "pattern");
  if (pattern !== undefined) schema.pattern = pattern;
  // The patterns of the metaschemas are correct. Not looking at them here saves loading the regular expression library.
  if (!isMetaschema) {
    for (const source of schema.patternProperties?.keys() ?? []) checkPattern(source, schema, "patternProperties");
    if (pattern !== undefined) checkPattern(pattern, schema, "pattern");
  }
  schema.uniqueItems = content.uniqueItems === true;
  const required = getList(content, "required");
  if (required) schema.required = required.filter(isText);
  const format = getText(content, "format") ?? "";
  const check = schema.draft < 2019 || isMetaschema ? schemaFormats.get(format) : undefined;
  if (check) schema.format = { name: format, check };
}

const metaschemaCompiler = new JsonSchemaCompiler((url) => {
  throw new Error(`no metaschema at ${url}`);
}, { isMetaschema: true });

function isPointer(fragment: string): boolean {
  return fragment === "" || fragment.startsWith("/");
}

function resolveFragment(document: SchemaDocument, resource: SchemaResource, fragment: string): string {
  if (isPointer(fragment)) return resource.pointer + fragment;
  const pointer = resource.anchors.get(fragment);
  if (pointer === undefined) {
    throw new Error(`anchor in ${quoteGoString(`${resource.id}#${encodeFragment(fragment)}`)} not found in schema ${quoteGoString(document.url)}`);
  }
  return pointer;
}

function findResource(document: SchemaDocument, id: string): SchemaResource | undefined {
  for (const resource of document.resources.values()) if (resource.id === id) return resource;
  return undefined;
}

/** Finds the resource that a part of a document belongs to. */
function getResource(document: SchemaDocument, pointer: string): SchemaResource {
  for (let current = pointer; current !== ""; current = current.slice(0, current.lastIndexOf("/"))) {
    const resource = document.resources.get(current);
    if (resource) return resource;
  }
  return document.resources.get("") as SchemaResource;
}

function collectAnchors(document: SchemaDocument, content: unknown, pointer: string, resource: SchemaResource): void {
  if (!isRecord(content)) return;
  const addAnchor = (anchor: string): void => {
    const existing = resource.anchors.get(anchor);
    if (existing !== undefined && existing !== pointer) {
      throw new Error(`duplicate anchor ${quoteGoString(anchor)} in ${quoteGoString(document.url)} at ${quoteGoString(existing)} and ${quoteGoString(pointer)}`);
    }
    resource.anchors.set(anchor, pointer);
  };
  const { version, idKeyword } = resource.draft;
  if (version < 2019) {
    // The fragment of the id is the anchor.
    const id = Object.hasOwn(content, "$ref") ? undefined : getText(content, idKeyword);
    if (id === undefined) return;
    let fragment: string;
    try {
      [, fragment] = unescapeFragment(id);
    } catch (error) {
      throw new Error(`error in parsing anchor at ${quoteGoString(`${document.url}#${encodeFragment(pointer)}`)}`, { cause: error });
    }
    if (!isPointer(fragment)) addAnchor(fragment);
    return;
  }
  const anchor = getText(content, "$anchor");
  if (anchor !== undefined) addAnchor(anchor);
  const dynamicAnchor = version >= 2020 ? getText(content, "$dynamicAnchor") : undefined;
  if (dynamicAnchor === undefined) return;
  addAnchor(dynamicAnchor);
  resource.dynamicAnchors.add(dynamicAnchor);
}

function findSubschemas(places: readonly string[], content: JsonObject, pointer: string): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (const place of places) {
    const [name = "", isMany] = place.split("/");
    if (!Object.hasOwn(content, name)) continue;
    const value = content[name];
    const childPointer = `${pointer}/${name}`;
    if (isMany === undefined) found.set(childPointer, value);
    else if (Array.isArray(value) === (place === "items/*" || place === "allOf/*" || place === "anyOf/*" || place === "oneOf/*" || place === "prefixItems/*") && typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value)) found.set(`${childPointer}/${escapePointerToken(key)}`, child);
    }
  }
  return found;
}

function lookUp(document: SchemaDocument, pointer: string): unknown {
  let value = document.content;
  const describe = (): string => quoteGoString(`${document.url}#${encodeFragment(pointer)}`);
  for (const token of pointer.split("/").slice(1)) {
    if (/~(?![01])/u.test(token)) throw new Error(`invalid json-pointer ${describe()}`);
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    const isFound = Array.isArray(value) ? /^[+-]?\d+$/u.test(key) && Number(key) >= 0 && Number(key) < value.length : isRecord(value) && Object.hasOwn(value, key);
    if (!isFound) throw new Error(`json-pointer in ${describe()} not found`);
    value = Array.isArray(value) ? value[Number(key)] as unknown : (value as JsonObject)[key];
  }
  return value;
}

function escapePointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function getSchemaLocation({ url, pointer }: JsonSchema): string {
  return `${url}#${encodeFragment(pointer)}`;
}

function encodeFragment(fragment: string): string {
  return fragment.split("/").map(escapeGoPathSegment).join("/");
}

function splitFragment(url: string): readonly [url: string, fragment: string] {
  const hash = url.indexOf("#");
  return hash < 0 ? [url, ""] : [url.slice(0, hash), url.slice(hash + 1)];
}

function unescapeFragment(url: string): readonly [url: string, fragment: string] {
  const [address, fragment] = splitFragment(url);
  return [address, parsePart(url, () => unescapeGoPath(fragment))];
}

function resolveSchemaUrl(base: string, reference: string): { readonly url: string; readonly fragment: string } {
  const baseUrl = parsePart(base, () => parseGoUrl(base));
  const [address, fragment] = unescapeFragment(reference);
  const referenceUrl = parsePart(address, () => parseGoUrl(address));
  const resolved = resolveReference(baseUrl, referenceUrl);
  return { url: formatGoUrl(referenceUrl.scheme === "" && baseUrl.opaque !== "" ? { ...resolved, opaque: baseUrl.opaque } : resolved), fragment };
}

function parsePart<T>(url: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new Error(`error in parsing ${quoteGoString(url)}: ${errorMessage(error)}`, { cause: error });
  }
}

function checkPattern(source: string, schema: JsonSchema, keyword: string): void {
  try {
    compileGoRegexp(source);
  } catch (error) {
    throw new Error(`invalid regex ${quoteGoString(source)} at ${quoteGoString(`${getSchemaLocation(schema)}/${keyword}`)}: ${errorMessage(error)}`, { cause: error });
  }
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function getText(content: JsonObject, name: string): string | undefined {
  const value = Object.hasOwn(content, name) ? content[name] : undefined;
  return isText(value) ? value : undefined;
}

function getList(content: JsonObject, name: string): readonly unknown[] | undefined {
  const value = content[name];
  return Array.isArray(value) ? value : undefined;
}

function getObject(content: JsonObject, name: string): JsonObject | undefined {
  const value = content[name];
  return isRecord(value) ? value : undefined;
}
