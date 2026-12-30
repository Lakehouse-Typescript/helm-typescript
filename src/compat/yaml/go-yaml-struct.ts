import type { GoStructType, GoType } from "../encoding/go-decode.js";
import { AliasTracker } from "./go-yaml-aliases.js";
import { coreTagPrefix, parseCommentedYaml, type YamlNode } from "./go-yaml-parser.js";
import { GoYamlError } from "./go-yaml-scanner.js";
import { resolveYamlScalar } from "./go-yaml.js";
import { quoteGoString } from "../go-quote.js";
import { setField } from "../../record.js";

/*
 * Decodes YAML straight into typed fields, as Helm does with go.yaml.in/yaml/v3 for plugins. All wrong
 * types are collected into one error, null leaves a field empty, and field names must match exactly.
 */

export interface DecodeYamlStructOptions {
  /** Refuse fields that the type does not have. */
  readonly knownFields?: boolean;
}

/** Decodes the first document of a text. Fields that are missing or null are left out of the result. */
export function decodeYamlStruct(source: string, type: GoStructType, { knownFields = false }: DecodeYamlStructOptions = {}): Record<string, unknown> {
  const document = parseCommentedYaml(source);
  if (document === undefined) throw new Error("EOF");
  return new YamlStructDecoder(knownFields).decodeDocument(document.root, type);
}

/** Marks a value that did not fit, or null for a type that cannot be null. */
const unset = Symbol("unset");

const trueWords = new Set(["y", "Y", "yes", "Yes", "YES", "on", "On", "ON"]);
const falseWords = new Set(["n", "N", "no", "No", "NO", "off", "Off", "OFF"]);
const integerRanges: Readonly<Record<string, readonly [least: bigint, most: bigint]>> = {
  int: [-(2n ** 63n), 2n ** 63n - 1n],
  int64: [-(2n ** 63n), 2n ** 63n - 1n],
  uint32: [0n, 2n ** 32n - 1n],
  uint64: [0n, 2n ** 64n - 1n],
};

class YamlStructDecoder {
  private readonly aliases = new AliasTracker();
  private readonly problems: string[] = [];

  constructor(private readonly knownFields: boolean) {}

  decodeDocument(root: YamlNode, type: GoStructType): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (isNull(root)) return fields;
    this.decodeInto(root, type, fields);
    if (this.problems.length > 0) throw new GoYamlError(`unmarshal errors:\n  ${this.problems.join("\n  ")}`);
    return fields;
  }

  private decode(node: YamlNode, type: GoType): unknown {
    if (node.kind !== "alias" && node.kind !== "scalar" && type.kind === "struct") {
      const fields: Record<string, unknown> = {};
      return this.decodeInto(node, type, fields) ? fields : unset;
    }
    this.aliases.count();
    switch (node.kind) {
      case "alias": return this.aliases.follow(node, (target) => this.decode(target, type));
      case "scalar": return this.decodeScalar(node, type);
      case "sequence": {
        if (type.kind !== "list" && type.kind !== "any") return this.reportType(node, type);
        const element = type.kind === "list" ? type.element : type;
        return node.children.map((child) => this.decode(child, element)).filter((value) => value !== unset);
      }
      case "mapping": {
        if (type.kind !== "map" && type.kind !== "any") return this.hasRepeatedKeys(node) ? unset : this.reportType(node, type);
        const target: Record<string, unknown> = {};
        return this.decodeMap(node, type.kind === "map" ? type.element : type, type.kind === "any", target) ? target : unset;
      }
    }
  }

  private decodeKey(node: YamlNode, isFree: boolean): string | undefined {
    const key = this.decode(node, isFree ? { kind: "any" } : { kind: "string" });
    if (key === unset) return undefined;
    if (key !== null && typeof key === "object") throw new GoYamlError(`invalid map key: ${Array.isArray(key) ? "[]interface {}" : "map[string]interface {}"}`);
    return String(key);
  }

  private decodeInto(node: YamlNode, type: GoStructType, fields: Record<string, unknown>, merged?: Set<string>): boolean {
    this.aliases.count();
    if (node.kind === "alias") return this.aliases.follow(node, (target) => this.decodeInto(target, type, fields, merged));
    if (node.kind !== "mapping") {
      if (node.kind === "scalar") this.decodeScalar(node, type);
      else this.reportType(node, type);
      return false;
    }
    if (this.hasRepeatedKeys(node)) return false;
    this.eachField(node, false, merged, (key, keyNode, valueNode) => {
      const fieldType = Object.hasOwn(type.fields, key) ? type.fields[key] : undefined;
      if (fieldType === undefined) {
        if (this.knownFields) this.problems.push(`line ${keyNode.line + 1}: field ${key} not found in type ${type.type}`);
        return;
      }
      const value = this.decode(valueNode, fieldType);
      if (value !== unset && value !== null) fields[key] = value;
    }, (source, seen) => this.decodeInto(source, type, fields, seen));
    return true;
  }

  /** Fills a map. In a free one, which has no type, any scalar can be a key. */
  private decodeMap(node: YamlNode, element: GoType, isFree: boolean, target: Record<string, unknown>, merged?: Set<string>): boolean {
    if (this.hasRepeatedKeys(node)) return false;
    this.eachField(node, isFree, merged, (key, _keyNode, valueNode) => {
      const value = this.decode(valueNode, element);
      if (value !== unset) setField(target, key, value);
      else if (isNull(valueNode) && !Object.hasOwn(target, key)) setField(target, key, element.kind === "string" ? "" : null);
    }, (source, seen) => {
      this.aliases.count();
      if (source.kind === "alias") this.aliases.follow(source, (mapping) => this.decodeMap(mapping, element, isFree, target, seen));
      else this.decodeMap(source, element, isFree, target, seen);
    });
    return true;
  }

  /** Visits the keys of a mapping, then the mappings that it merges, whose keys never replace earlier ones. */
  private eachField(
    node: YamlNode,
    hasFreeKeys: boolean,
    merged: Set<string> | undefined,
    visit: (key: string, keyNode: YamlNode, valueNode: YamlNode) => void,
    merge: (source: YamlNode, seen: Set<string>) => void,
  ): void {
    const seen = merged ?? new Set<string>();
    let mergeNode: YamlNode | undefined;
    for (const [keyNode, valueNode] of listPairs(node)) {
      if (isMergeKey(keyNode)) {
        mergeNode = valueNode;
        continue;
      }
      const key = this.decodeKey(keyNode, hasFreeKeys);
      if (key === undefined || merged?.has(key)) continue;
      seen.add(key);
      visit(key, keyNode, valueNode);
    }
    if (mergeNode === undefined) return;
    for (const source of mergeNode.kind === "sequence" ? mergeNode.children : [mergeNode]) {
      const mapping = source.kind === "alias" ? source.target : source;
      if (mapping?.kind !== "mapping") throw new GoYamlError("map merge requires map or sequence of maps as the value");
      merge(source, seen);
    }
  }

  private hasRepeatedKeys(node: YamlNode): boolean {
    const keys = listPairs(node).map(([key]) => ({ identity: `${key.kind}:${key.value}`, line: key.line + 1, text: key.value }));
    if (new Set(keys.map(({ identity }) => identity)).size === keys.length) return false;
    keys.forEach((key, index) => {
      for (const later of keys.slice(index + 1)) {
        if (later.identity === key.identity) this.problems.push(`line ${later.line}: mapping key ${quoteGoString(later.text)} already defined at line ${key.line}`);
      }
    });
    return true;
  }

  private decodeScalar(node: YamlNode, type: GoType): unknown {
    const { type: found, value } = resolveYamlScalar(node, 3);
    if (value === null) return ["any", "list", "map"].includes(type.kind) ? null : unset;
    switch (type.kind) {
      case "any": return value;
      case "string": return found === "binary" ? value : node.value;
      case "bool":
        if (typeof value === "boolean") return value;
        if (typeof value === "string" && trueWords.has(value)) return true;
        if (typeof value === "string" && falseWords.has(value)) return false;
        break;
      case "int": {
        const [least, most] = integerRanges[type.name] ?? [0n, 0n];
        const integer = typeof value === "number" && Number.isFinite(value) ? BigInt(Math.trunc(value)) : value;
        if (typeof integer === "bigint" && integer >= least && integer <= most) return Number(integer);
        break;
      }
      case "struct": case "list": case "map": case "time":
    }
    return this.reportType(node, type, found);
  }

  private reportType(node: YamlNode, type: GoType, found = node.kind === "sequence" ? "seq" : "map"): typeof unset {
    const bytes = Buffer.from(node.value);
    const text = bytes.length > 10 ? `${bytes.subarray(0, 7).toString("utf8")}...` : node.value;
    const tag = node.tag === "" ? `!!${found}` : node.tag.startsWith(coreTagPrefix) ? `!!${node.tag.slice(coreTagPrefix.length)}` : node.tag;
    const typeName = type.kind === "struct" ? type.type : "name" in type ? type.name : type.kind;
    const value = tag === "!!seq" || tag === "!!map" ? "" : ` \`${text}\``;
    this.problems.push(`line ${node.line + 1}: cannot unmarshal ${tag}${value} into ${typeName}`);
    return unset;
  }
}

function listPairs({ children }: YamlNode): (readonly [key: YamlNode, value: YamlNode])[] {
  const pairs: (readonly [YamlNode, YamlNode])[] = [];
  for (let index = 0; index + 1 < children.length; index += 2) {
    const key = children[index];
    const value = children[index + 1];
    if (key && value) pairs.push([key, value]);
  }
  return pairs;
}

function isMergeKey({ kind, value, tag, implicit }: YamlNode): boolean {
  return kind === "scalar" && value === "<<" && (tag === "" && implicit || tag === "!" || tag === `${coreTagPrefix}merge`);
}

function isNull(node: YamlNode): boolean {
  if (node.kind === "alias") return node.target !== undefined && isNull(node.target);
  return node.kind === "scalar" && resolveYamlScalar(node, 3).value === null;
}
