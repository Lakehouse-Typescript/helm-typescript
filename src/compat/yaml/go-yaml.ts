import { bytesToGoString, replaceInvalidBytes } from "../go-string.js";
import { formatGoFloat } from "../go-float.js";
import { quoteGoString } from "../go-quote.js";
import { compareUtf8 } from "../../string-order.js";
import { coreTagPrefix, parseYaml, type YamlNode } from "./go-yaml-parser.js";
import { GoYamlError } from "./go-yaml-scanner.js";
import { AliasTracker } from "./go-yaml-aliases.js";
import { setField } from "../../record.js";

export { GoYamlError } from "./go-yaml-scanner.js";

/*
 * Reads YAML like the library that Helm uses (go.yaml.in/yaml/v2), so that the same text gives the same
 * values and the same errors: YAML 1.1 words such as `yes` are booleans, `0755` is octal, a repeated key
 * replaces the earlier one, and merge keys and aliases behave as they do there.
 */

export interface DecodeYamlOptions {
  /** Report keys that a mapping holds more than once, instead of keeping the last one. */
  readonly strict?: boolean;
}

/** A YAML value: integers are bigint, and numbers with a fraction or an exponent are number. */
export type YamlValue = string | boolean | bigint | number | null | YamlValue[] | { [key: string]: YamlValue };

/**
 * Decodes the first document of a YAML text, or returns undefined when there is none. Later documents
 * are ignored, as they are by the functions that Helm calls.
 */
export function decodeYaml(source: string, options: DecodeYamlOptions = {}): YamlValue | undefined {
  try {
    const root = parseYaml(source);
    return root === undefined ? undefined : new YamlDecoder(options.strict ?? false).decodeDocument(root);
  } catch (error) {
    if (error instanceof RangeError) throw new GoYamlError("exceeded max depth of 10000");
    throw error;
  }
}

type MappingTarget = Record<string, YamlValue>;
type MappingKey = string | boolean | bigint | number | null;
/** The keys of a mapping that are not text, which only error messages show. */
type OtherKeys = WeakMap<MappingTarget, Map<string, MappingKey>>;

class YamlDecoder {
  private readonly aliases = new AliasTracker();
  private readonly problems: string[] = [];
  private readonly otherKeys: OtherKeys = new WeakMap();
  private keyProblem: { readonly target: MappingTarget; readonly message: string } | undefined;

  constructor(private readonly strict: boolean) {}

  decodeDocument(root: YamlNode): YamlValue {
    const value = this.decode(root);
    if (this.problems.length > 0) throw new GoYamlError(`unmarshal errors:\n  ${this.problems.join("\n  ")}`);
    if (this.keyProblem !== undefined) throw new Error(this.keyProblem.message);
    return value;
  }

  private decode(node: YamlNode): YamlValue {
    this.aliases.count();
    switch (node.kind) {
      case "scalar": return decodeScalar(node);
      case "alias": return this.aliases.follow(node, (target) => this.decode(target));
      case "sequence": return node.children.map((child) => this.decode(child));
      case "mapping": {
        const target: MappingTarget = {};
        this.decodeMapping(node, target, new Set());
        return target;
      }
    }
  }

  private decodeMapping(node: YamlNode, target: MappingTarget, keys: Set<string>): void {
    for (let index = 0; index + 1 < node.children.length; index += 2) {
      const keyNode = node.children[index];
      const valueNode = node.children[index + 1];
      if (!keyNode || !valueNode) continue;
      if (keyNode.kind === "scalar" && keyNode.value === "<<" && (keyNode.implicit || keyNode.tag === `${coreTagPrefix}merge`)) {
        this.merge(valueNode, target, keys);
        continue;
      }
      const key = this.decode(keyNode);
      if (key !== null && typeof key === "object") throw new GoYamlError(`invalid map key: ${formatGoSyntax(key, this.otherKeys)}`);
      const value = this.decode(valueNode);
      if (this.strict) {
        const identity = `${typeof key}:${String(key)}`;
        if (keys.has(identity)) {
          this.problems.push(`line ${valueNode.line + 1}: key ${key === null ? "<nil>" : formatGoSyntax(key)} already set in map`);
          continue;
        }
        keys.add(identity);
      }
      setField(target, typeof key === "string" ? key : this.keyText(key, value, target), value);
    }
  }

  private merge(node: YamlNode, target: MappingTarget, keys: Set<string>): void {
    const mergeOne = (source: YamlNode): void => {
      const mapping = source.kind === "alias" ? source.target : source;
      if (mapping?.kind !== "mapping") throw new GoYamlError("map merge requires map or sequence of maps as the value");
      this.aliases.count();
      if (source.kind === "alias") this.aliases.follow(source, () => this.decodeMapping(mapping, target, keys));
      else this.decodeMapping(mapping, target, keys);
    };
    // Of several mappings the first one wins, so it goes last.
    if (node.kind === "sequence") for (const child of [...node.children].reverse()) mergeOne(child);
    else mergeOne(node);
  }

  /** JSON only has text keys, so other keys are converted; the few that cannot be are an error. */
  private keyText(key: Exclude<MappingKey, string>, value: YamlValue, target: MappingTarget): string {
    let text = String(key);
    if (typeof key === "number") {
      text = formatGoFloat(key, "g", -1, 32);
      text = text === "+Inf" ? ".inf" : text === "-Inf" ? "-.inf" : text === "NaN" ? ".nan" : text;
    } else if (key === null || typeof key === "bigint" && key >= 2n ** 63n) {
      // When the same key follows again, its last value counts.
      if (this.keyProblem === undefined || this.keyProblem.target === target) {
        const [type, shownKey] = key === null ? ["%!s(<nil>)", "<nil>"] : ["uint64", formatGoSyntax(key)];
        const shownValue = value === null ? "<nil>" : formatGoSyntax(value, this.otherKeys);
        this.keyProblem = { target, message: `unsupported map key of type: ${type}, key: ${shownKey}, value: ${shownValue}` };
      }
    }
    const keys = this.otherKeys.get(target) ?? new Map<string, MappingKey>();
    this.otherKeys.set(target, keys.set(text, key));
    return text;
  }
}

const resolvableTags = new Set(["", ...["str", "bool", "int", "float", "null", "timestamp"].map((name) => coreTagPrefix + name)]);

function decodeScalar(node: YamlNode): string | boolean | bigint | number | null {
  return resolveYamlScalar(node, 2).value;
}

export interface ResolvedYamlScalar {
  /** The type, such as "int". Unknown tags are given in full. */
  readonly type: string;
  readonly value: string | boolean | bigint | number | null;
}

/** Finds the type and the value of a scalar by the rules of go-yaml v2 or v3. */
export function resolveYamlScalar(node: YamlNode, version: 2 | 3): ResolvedYamlScalar {
  if (node.tag === "" && !node.implicit) return { type: "str", value: node.value };
  if (version === 3 && node.tag === "" && node.value === "<<") return { type: "merge", value: node.value };
  if (node.tag === `${coreTagPrefix}binary`) {
    const encoded = node.value.replace(/[\r\n]/gu, "");
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) throw new GoYamlError("!!binary value contains invalid base64 data");
    return { type: "binary", value: replaceInvalidBytes(bytesToGoString(Buffer.from(encoded, "base64"))) };
  }
  const wanted = node.tag.startsWith(coreTagPrefix) ? node.tag.slice(coreTagPrefix.length) : node.tag;
  if (!resolvableTags.has(node.tag) || wanted === "str") return { type: wanted, value: node.value };

  const [found, value] = resolveScalar(node.value, wanted === "timestamp" || version === 3 && wanted === "", version);
  if (wanted === "" || wanted === found) return { type: found, value };
  if (wanted === "float" && found === "int" && typeof value === "bigint" && value < 2n ** 63n) return { type: wanted, value: Number(value) };
  throw new GoYamlError(`cannot decode !!${found} \`${node.value}\` as a !!${wanted}`);
}

type ResolvedScalar = readonly [type: string, value: string | boolean | bigint | number | null];

const resolvedWords: readonly (readonly [words: string, resolved: ResolvedScalar])[] = [
  ["y Y yes Yes YES true True TRUE on On ON", ["bool", true]],
  ["n N no No NO false False FALSE off Off OFF", ["bool", false]],
  ["~ null Null NULL", ["null", null]],
  [".nan .NaN .NAN", ["float", NaN]],
  [".inf .Inf .INF +.inf +.Inf +.INF", ["float", Infinity]],
  ["-.inf -.Inf -.INF", ["float", -Infinity]],
];
const words: ReadonlyMap<string, ResolvedScalar> = new Map([
  ["", ["null", null]],
  ...resolvedWords.flatMap(([list, resolved]) => list.split(" ").map((word) => [word, resolved] as const)),
]);

const longestWord = Math.max(...Array.from(words.keys(), (word) => word.length));

function resolveScalar(text: string, asTimestamp: boolean, version: 2 | 3 = 2): ResolvedScalar {
  const word = text.length <= longestWord ? words.get(text) : undefined;
  if (word) return version === 3 && yaml11Booleans.has(text) ? ["str", text] : word;
  const first = text[0] ?? "";
  if (first === ".") {
    if (/^\.\d+(?:_\d+)*(?:[eE][+-]?\d+(?:_\d+)*)?$/u.test(text)) return finiteFloat(text.replaceAll("_", "")) ?? ["str", text];
  } else if (first === "+" || first === "-" || first >= "0" && first <= "9") {
    if (asTimestamp && isYamlTimestamp(text)) return ["timestamp", text];
    const plain = text.replaceAll("_", "");
    const integer = parseYamlInteger(plain);
    if (integer !== undefined) return ["int", integer];
    if (/^[-+]?(?:\.\d+|\d+(?:\.\d*)?)(?:[eE][-+]?\d+)?$/u.test(plain)) return finiteFloat(plain) ?? ["str", text];
  }
  return ["str", text];
}

const yaml11Booleans = new Set(["y", "Y", "yes", "Yes", "YES", "on", "On", "ON", "n", "N", "no", "No", "NO", "off", "Off", "OFF"]);

/** Whether an unquoted scalar with this text reads back as the same string (by the rules of go-yaml v2 or v3). */
export function isPlainYamlString(text: string, version: 2 | 3): boolean {
  if (/^[-+]?\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?$/u.test(text)) return false;
  if (version === 3 && yaml11Booleans.has(text)) return false;
  return resolveScalar(text, true)[0] === "str";
}

function finiteFloat(text: string): ResolvedScalar | undefined {
  const value = Number(text);
  return Number.isFinite(value) ? ["float", value] : undefined;
}

/** Go's strconv.ParseInt and ParseUint with base 0. */
function parseYamlInteger(text: string): bigint | undefined {
  const match = /^([+-]?)(?:(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+)|0([0-7]+)|(0|[1-9]\d*))$/u.exec(text);
  if (!match) return undefined;
  const magnitude = BigInt(match[2]?.toLowerCase() ?? (match[3] === undefined ? match[4] ?? "0" : `0o${match[3]}`));
  const value = match[1] === "-" ? -magnitude : magnitude;
  // Only a number without a sign may use the upper half of the unsigned range.
  return value >= -(2n ** 63n) && value < (match[1] === "" ? 2n ** 64n : 2n ** 63n) ? value : undefined;
}

function isYamlTimestamp(text: string): boolean {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(?:[Tt](\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2}))|(?: (\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.,]\d+)?))?$/u.exec(text);
  if (!match) return false;
  const [year = 0, month = 0, day = 0] = match.slice(1, 4).map(Number);
  const [hour, minute, second] = [match[4] ?? match[7], match[5] ?? match[8], match[6] ?? match[9]].map((part) => Number(part ?? 0));
  const daysInMonth = new Date(Date.UTC(2000 + year % 400, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth && (hour ?? 0) <= 23 && (minute ?? 0) <= 59 && (second ?? 0) <= 59;
}

/** Formats a decoded value like Go's %#v. */
function formatGoSyntax(value: YamlValue, otherKeys?: OtherKeys): string {
  if (value === null) return "interface {}(nil)";
  if (typeof value === "string") return quoteGoString(value);
  if (typeof value === "bigint") return value >= 2n ** 63n ? `0x${value.toString(16)}` : String(value);
  if (typeof value === "number") return formatGoFloat(value);
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[]interface {}{${value.map((item) => formatGoSyntax(item, otherKeys)).join(", ")}}`;
  const other = otherKeys?.get(value);
  const entries = Object.entries(value).map(([text, item]) => [other?.has(text) ? other.get(text) ?? null : text, item] as const);
  entries.sort(([left], [right]) => compareKeys(left, right));
  return `map[interface {}]interface {}{${entries.map(([key, item]) => `${formatGoSyntax(key)}:${formatGoSyntax(item, otherKeys)}`).join(", ")}}`;
}

const keyTypeOrder = ["object", "bigint", "number", "string", "boolean"];

function compareKeys(left: MappingKey, right: MappingKey): number {
  if (typeof left === "string" && typeof right === "string") return compareUtf8(left, right);
  const byType = keyTypeOrder.indexOf(typeof left) - keyTypeOrder.indexOf(typeof right);
  return byType !== 0 || left === null || right === null ? byType : left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Turns decoded YAML into what Helm holds after its detour through JSON: every number is a 64-bit float,
 * and infinite numbers are an error.
 */
export function yamlToJsonValue(value: YamlValue | undefined): unknown {
  if (value === undefined || value === null || typeof value === "string" || typeof value === "boolean") return value ?? null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`json: unsupported value: ${formatGoFloat(value)}`);
    return value;
  }
  if (Array.isArray(value)) return value.map(yamlToJsonValue);
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) setField(result, key, yamlToJsonValue(item));
  return result;
}
