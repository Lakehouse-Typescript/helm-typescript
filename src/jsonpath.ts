import { isUtf8 } from "node:buffer";
import { compareUtf8 } from "./string-order.js";

type Selector =
  | { readonly kind: "field"; readonly key: string }
  | { readonly kind: "field-path"; readonly keys: readonly string[] }
  | { readonly kind: "wildcard" }
  | { readonly kind: "array-wildcard" }
  | { readonly kind: "recursive" }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "slice"; readonly start?: number; readonly end?: number; readonly step?: number }
  | { readonly kind: "union"; readonly selections: readonly Selector[] }
  | { readonly kind: "filter"; readonly condition: FilterCondition };

type FilterCondition =
  | { readonly kind: "exists"; readonly path: JsonPathExpression }
  | { readonly kind: "compare"; readonly left: JsonPathExpression; readonly operator: string; readonly right: JsonPathExpression };

class JsonPathNumber {
  constructor(readonly kind: "integer" | "float", readonly value: number) {}
}

class JsonPathByteString {
  constructor(readonly bytes: Buffer) {}
}

interface JsonPathExpression {
  readonly source: string;
  readonly root: "root" | "current";
  readonly selectors: readonly Selector[];
  readonly literal?: unknown;
  readonly unsupported?: boolean;
}

type TemplateNode =
  | { readonly kind: "text"; readonly value: string | JsonPathByteString }
  | { readonly kind: "expression"; readonly expression: JsonPathExpression }
  | { readonly kind: "range"; readonly expression: JsonPathExpression; readonly children: readonly TemplateNode[] };

interface RawTemplateNode {
  readonly kind: "text" | "action";
  readonly value: string;
}

const slicePattern = /^(-?\d*)?:(-?\d*)?(?::(-?\d*))?$/u;

export function renderJsonPathTemplate(template: string, value: unknown): string {
  return renderJsonPathTemplateBytes(template, value).toString("utf8");
}

export function renderJsonPathTemplateBytes(template: string, value: unknown): Buffer {
  let nodes: readonly TemplateNode[];
  try {
    nodes = parseTemplate(template);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`error parsing jsonpath ${template}: ${message}`, { cause: error });
  }

  try {
    return renderNodes(nodes, value, value);
  } catch {
    return Buffer.alloc(0);
  }
}

function parseTemplate(template: string): readonly TemplateNode[] {
  const rawNodes = scanTemplate(template);
  const parsed = parseTemplateNodes(rawNodes, 0, false);
  return parsed.nodes;
}

function scanTemplate(template: string): RawTemplateNode[] {
  const nodes: RawTemplateNode[] = [];
  let cursor = 0;
  while (cursor < template.length) {
    const opening = template.indexOf("{", cursor);
    if (opening < 0) {
      nodes.push({ kind: "text", value: template.slice(cursor) });
      break;
    }
    if (opening > cursor) nodes.push({ kind: "text", value: template.slice(cursor, opening) });
    const closing = findActionEnd(template, opening + 1);
    if (closing < 0) throw new Error("unclosed action");
    nodes.push({ kind: "action", value: template.slice(opening + 1, closing).trim() });
    cursor = closing + 1;
  }
  return nodes;
}

function findActionEnd(template: string, start: number): number {
  let bracketDepth = 0;
  let parenthesisDepth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let index = start; index < template.length; index += 1) {
    const character = template[index] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") quote = character;
    else if (character === "[") bracketDepth += 1;
    else if (character === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (character === "(" && bracketDepth > 0) parenthesisDepth += 1;
    else if (character === ")" && bracketDepth > 0) parenthesisDepth = Math.max(0, parenthesisDepth - 1);
    else if (character === "}" && bracketDepth === 0 && parenthesisDepth === 0) return index;
  }
  return -1;
}

function parseTemplateNodes(
  nodes: readonly RawTemplateNode[],
  start: number,
  insideRange: boolean,
): { readonly nodes: readonly TemplateNode[]; readonly next: number; readonly ended: boolean } {
  const parsed: TemplateNode[] = [];
  for (let index = start; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    if (node.kind === "text") {
      parsed.push({ kind: "text", value: node.value });
      continue;
    }

    const action = node.value;
    if (action === "end" && insideRange) return { nodes: parsed, next: index + 1, ended: true };
    if (action.startsWith("range ")) {
      const expression = parseExpression(action.slice("range".length).trim());
      const body = parseTemplateNodes(nodes, index + 1, true);
      if (!body.ended) throw new Error("unclosed range");
      parsed.push({ kind: "range", expression, children: body.nodes });
      index = body.next - 1;
      continue;
    }
    if (action === "end") {
      parsed.push({ kind: "expression", expression: { source: action, root: "current", selectors: [], unsupported: true } });
      continue;
    }
    if (action === "") throw new Error("unclosed action");
    if (action.startsWith("\"") || action.startsWith("'")) {
      parsed.push({ kind: "text", value: unquote(action) });
      continue;
    }
    parsed.push({ kind: "expression", expression: parseExpression(action) });
  }
  return { nodes: parsed, next: nodes.length, ended: false };
}

function parseExpression(source: string): JsonPathExpression {
  const expression = source.trim();
  if (expression === "") throw new Error("unclosed action");
  if (expression.startsWith("\"") || expression.startsWith("'")) {
    return { source: expression, root: "current", selectors: [], literal: unquote(expression) };
  }
  if (/^(?:true|false)$/u.test(expression)) return { source: expression, root: "current", selectors: [], literal: expression === "true" };
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(expression)) {
    const numeric = Number(expression);
    return {
      source: expression,
      root: "current",
      selectors: [],
      literal: new JsonPathNumber(expression.includes(".") ? "float" : "integer", numeric),
    };
  }
  if (!expression.startsWith(".") && !expression.startsWith("$") && !expression.startsWith("@") && !expression.startsWith("[")) {
    return { source: expression, root: "current", selectors: [], unsupported: true };
  }

  let cursor = 0;
  let root: "root" | "current" = "current";
  if (expression[cursor] === "$") {
    root = "root";
    cursor += 1;
  } else if (expression[cursor] === "@") cursor += 1;

  const selectors: Selector[] = [];
  while (cursor < expression.length) {
    while (/\s/u.test(expression[cursor] ?? "")) cursor += 1;
    if (cursor >= expression.length) break;
    if (expression.startsWith("..", cursor)) {
      if (selectors.at(-1)?.kind === "recursive") throw new Error("invalid multiple recursive descent");
      selectors.push({ kind: "recursive" });
      cursor += 2;
      if (isFieldCharacter(expression[cursor])) {
        const field = readField(expression, cursor);
        selectors.push(field.selector);
        cursor = field.next;
      }
      continue;
    }
    if (expression[cursor] === ".") {
      cursor += 1;
      if (expression[cursor] === "*") {
        selectors.push({ kind: "wildcard" });
        cursor += 1;
        continue;
      }
      const field = readField(expression, cursor);
      selectors.push(field.selector);
      cursor = field.next;
      continue;
    }
    if (expression[cursor] === "[") {
      const bracket = readBracket(expression, cursor);
      selectors.push(parseBracketSelector(bracket.contents));
      cursor = bracket.next;
      continue;
    }
    throw new Error(`unrecognized character in action: ${JSON.stringify(expression[cursor])}`);
  }
  return { source: expression, root, selectors };
}

function readField(source: string, start: number): { readonly selector: Selector; readonly next: number } {
  let field = "";
  let cursor = start;
  while (cursor < source.length) {
    const character = source[cursor] ?? "";
    if (character === "\\") {
      cursor += 1;
      if (cursor >= source.length) throw new Error("unclosed action");
      field += source[cursor] ?? "";
      cursor += 1;
      continue;
    }
    if (character === "." || character === "[" || character === "]" || /\s/u.test(character)) break;
    field += character;
    cursor += 1;
  }
  if (field === "") throw new Error("unexpected path termination");
  return { selector: field === "*" ? { kind: "wildcard" } : { kind: "field", key: field }, next: cursor };
}

function isFieldCharacter(character: string | undefined): boolean {
  return character !== undefined && character !== "" && !/[\s.[\]]/u.test(character);
}

function readBracket(source: string, start: number): { readonly contents: string; readonly next: number } {
  let quote: string | undefined;
  let escaped = false;
  let depth = 0;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") quote = character;
    else if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) return { contents: source.slice(start + 1, cursor), next: cursor + 1 };
    }
  }
  throw new Error("unterminated array");
}

function parseBracketSelector(source: string): Selector {
  const contents = source.trim();
  if (contents === "*") return { kind: "array-wildcard" };
  if (contents.startsWith("?(") && contents.endsWith(")")) {
    return { kind: "filter", condition: parseFilterCondition(contents.slice(2, -1)) };
  }
  const union = splitTopLevel(contents, ",");
  if (union.length > 1) return { kind: "union", selections: union.map(parseBracketSelector) };
  const quotedField = /^'([^']*)'$/u.exec(contents);
  if (quotedField) return { kind: "field-path", keys: parseBracketFieldPath(quotedField[1] ?? "") };
  if (/^-?\d+$/u.test(contents)) return { kind: "index", index: Number(contents) };
  const slice = slicePattern.exec(contents);
  if (slice) {
    if (!contents.includes(":")) throw new Error(`invalid array index ${contents}`);
    return {
      kind: "slice",
      ...(slice[1] === undefined || slice[1] === "" ? {} : { start: Number(slice[1]) }),
      ...(slice[2] === undefined || slice[2] === "" ? {} : { end: Number(slice[2]) }),
      ...(slice[3] === undefined || slice[3] === "" ? {} : { step: Number(slice[3]) }),
    };
  }
  throw new Error(`invalid array index ${contents}`);
}

function parseBracketFieldPath(value: string): string[] {
  const keys: string[] = [];
  let key = "";
  for (let cursor = 0; cursor < value.length; cursor += 1) {
    const character = value[cursor] ?? "";
    if (character === "\\") {
      cursor += 1;
      const escaped = value[cursor];
      if (escaped !== undefined && escaped !== "\\") key += escaped;
    } else if (character === ".") {
      keys.push(key);
      key = "";
    } else {
      key += character;
    }
  }
  keys.push(key);
  return keys;
}

function parseFilterCondition(source: string): FilterCondition {
  const comparison = findFilterComparison(source);
  if (!comparison) return { kind: "exists", path: parseExpression(source.trim()) };
  return {
    kind: "compare",
    left: parseExpression(comparison.left.trim()),
    operator: comparison.operator,
    right: parseExpression(comparison.right.trim()),
  };
}

function findFilterComparison(source: string): { readonly left: string; readonly operator: string; readonly right: string } | undefined {
  let quote: string | undefined;
  let escaped = false;
  for (let cursor = 0; cursor < source.length; cursor += 1) {
    const character = source[cursor] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }
    const operator = ["==", "!=", "<=", ">=", "<", ">"].find((candidate) => source.startsWith(candidate, cursor));
    if (operator) return { left: source.slice(0, cursor), operator, right: source.slice(cursor + operator.length) };
  }
  return undefined;
}

function splitTopLevel(source: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | undefined;
  let escaped = false;
  let nested = 0;
  for (let cursor = 0; cursor < source.length; cursor += 1) {
    const character = source[cursor] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") quote = character;
    else if (character === "(" || character === "[") nested += 1;
    else if (character === ")" || character === "]") nested -= 1;
    else if (character === separator && nested === 0) {
      parts.push(source.slice(start, cursor).trim());
      start = cursor + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts;
}

function unquote(value: string): string | JsonPathByteString {
  const quote = value[0];
  if (value.length < 2 || (quote !== "\"" && quote !== "'") || value.at(-1) !== quote) {
    throw new Error(`unquote string ${value} error invalid syntax`);
  }
  const input = Buffer.from(value.slice(1, -1), "utf8");
  const output: number[] = [];
  const quoteByte = quote.charCodeAt(0);
  let cursor = 0;

  while (cursor < input.length) {
    const character = input[cursor] ?? 0;
    if (character === quoteByte) throw new Error(`unquote string ${value} error invalid syntax`);
    if (character !== 0x5c) {
      const width = character < 0x80 ? 1 : character < 0xe0 ? 2 : character < 0xf0 ? 3 : 4;
      output.push(...input.subarray(cursor, cursor + width));
      cursor += width;
      continue;
    }

    cursor += 1;
    const escaped = input[cursor];
    if (escaped === undefined) throw new Error(`unquote string ${value} error invalid syntax`);
    cursor += 1;

    if (escaped === 0x61) output.push(0x07);
    else if (escaped === 0x62) output.push(0x08);
    else if (escaped === 0x66) output.push(0x0c);
    else if (escaped === 0x6e) output.push(0x0a);
    else if (escaped === 0x72) output.push(0x0d);
    else if (escaped === 0x74) output.push(0x09);
    else if (escaped === 0x76) output.push(0x0b);
    else if (escaped === 0x5c) output.push(0x5c);
    else if (escaped === 0x27 || escaped === 0x22) {
      if (escaped !== quoteByte) throw new Error(`unquote string ${value} error invalid syntax`);
      output.push(escaped);
    } else if (escaped === 0x78 || escaped === 0x75 || escaped === 0x55) {
      const length = escaped === 0x78 ? 2 : escaped === 0x75 ? 4 : 8;
      const parsed = parseHexEscape(input, cursor, length, value);
      cursor = parsed.next;
      if (escaped === 0x78) output.push(parsed.codePoint);
      else {
        if (parsed.codePoint > 0x10ffff || parsed.codePoint >= 0xd800 && parsed.codePoint <= 0xdfff) {
          throw new Error(`unquote string ${value} error invalid syntax`);
        }
        output.push(...Buffer.from(String.fromCodePoint(parsed.codePoint), "utf8"));
      }
    } else if (escaped >= 0x30 && escaped <= 0x37) {
      if (cursor + 2 > input.length) throw new Error(`unquote string ${value} error invalid syntax`);
      const second = input[cursor] ?? 0;
      const third = input[cursor + 1] ?? 0;
      if (second < 0x30 || second > 0x37 || third < 0x30 || third > 0x37) {
        throw new Error(`unquote string ${value} error invalid syntax`);
      }
      const codePoint = ((escaped - 0x30) << 6) | ((second - 0x30) << 3) | (third - 0x30);
      if (codePoint > 0xff) throw new Error(`unquote string ${value} error invalid syntax`);
      output.push(codePoint);
      cursor += 2;
    } else {
      throw new Error(`unquote string ${value} error invalid syntax`);
    }
  }

  const bytes = Buffer.from(output);
  return isUtf8(bytes) ? bytes.toString("utf8") : new JsonPathByteString(bytes);
}

function parseHexEscape(
  input: Buffer,
  start: number,
  length: number,
  original: string,
): { readonly codePoint: number; readonly next: number } {
  if (start + length > input.length) throw new Error(`unquote string ${original} error invalid syntax`);
  let codePoint = 0;
  for (let cursor = start; cursor < start + length; cursor += 1) {
    const character = input[cursor] ?? 0;
    const digit = character >= 0x30 && character <= 0x39
      ? character - 0x30
      : character >= 0x41 && character <= 0x46
        ? character - 0x41 + 10
        : character >= 0x61 && character <= 0x66
          ? character - 0x61 + 10
          : -1;
    if (digit < 0) throw new Error(`unquote string ${original} error invalid syntax`);
    codePoint = codePoint * 16 + digit;
  }
  return { codePoint, next: start + length };
}

function renderNodes(nodes: readonly TemplateNode[], root: unknown, current: unknown): Buffer {
  const output: Buffer[] = [];
  for (const node of nodes) {
    if (node.kind === "text") {
      output.push(node.value instanceof JsonPathByteString ? node.value.bytes : Buffer.from(node.value, "utf8"));
      continue;
    }
    if (node.kind === "range") {
      const items = evaluateExpression(node.expression, root, current);
      for (const item of items) output.push(renderNodes(node.children, item, item));
      continue;
    }
    const results = evaluateExpression(node.expression, root, current);
    results.forEach((result, index) => {
      if (index > 0) output.push(Buffer.from(" ", "utf8"));
      output.push(formatJsonPathValue(result));
    });
  }
  return Buffer.concat(output);
}

function evaluateExpression(expression: JsonPathExpression, root: unknown, current: unknown): unknown[] {
  if (expression.unsupported) throw new Error(`unrecognized identifier ${expression.source}`);
  if (Object.hasOwn(expression, "literal")) return [expression.literal];
  let values = [expression.root === "root" ? root : current];
  let previousWasRecursive = false;
  for (const selector of expression.selectors) {
    if (selector.kind === "recursive") {
      values = values.flatMap((value) => recursiveValues(value));
      previousWasRecursive = true;
      continue;
    }
    values = applySelector(values, selector, root);
    previousWasRecursive = false;
  }
  void previousWasRecursive;
  return values;
}

function applySelector(values: readonly unknown[], selector: Selector, root: unknown): unknown[] {
  if (selector.kind === "union") return selector.selections.flatMap((selection) => applySelector(values, selection, root));
  if (selector.kind === "filter") return values.flatMap((value) => filterValues(value, selector.condition));

  const results: unknown[] = [];
  for (const value of values) {
    if (selector.kind === "field") {
      if (isRecord(value) && Object.hasOwn(value, selector.key)) results.push(value[selector.key]);
    } else if (selector.kind === "field-path") {
      let selected: unknown[] = [value];
      for (const key of selector.keys) {
        selected = selected.flatMap((item) => isRecord(item) && Object.hasOwn(item, key) ? [item[key]] : []);
      }
      results.push(...selected);
    } else if (selector.kind === "wildcard") {
      if (Array.isArray(value)) results.push(...value);
      else if (isRecord(value)) results.push(...Object.values(value));
      else if (isJsonPathString(value)) results.push(...(jsonPathStringBytes(value) ?? []));
    } else if (selector.kind === "index") {
      if (!Array.isArray(value)) throw new Error(`${typeName(value)} is not array or slice`);
      const index = selector.index < 0 ? value.length + selector.index : selector.index;
      if (index < 0 || index >= value.length) throw new Error(`array index out of bounds: index ${index}, length ${value.length}`);
      results.push(value[index]);
    } else if (selector.kind === "array-wildcard") {
      if (!Array.isArray(value)) throw new Error(`${typeName(value)} is not array or slice`);
      results.push(...value);
    } else if (selector.kind === "slice") {
      if (!Array.isArray(value)) throw new Error(`${typeName(value)} is not array or slice`);
      const step = selector.step ?? 1;
      if (step <= 0) throw new Error("step must be > 0");
      let start = selector.start ?? 0;
      let end = selector.end ?? value.length;
      if (start < 0) start += value.length;
      if (end < 0) end += value.length;
      if (start < 0 || start >= value.length && end !== start) throw new Error(`array index out of bounds: index ${start}, length ${value.length}`);
      if (end > value.length || end < 0) throw new Error(`array index out of bounds: index ${end - 1}, length ${value.length}`);
      if (start > end) throw new Error(`starting index ${start} is greater than ending index ${end}`);
      for (let index = start; index < end; index += step) results.push(value[index]);
    }
  }
  if (results.length === 0 && selector.kind === "field") throw new Error(`${selector.key} is not found`);
  return results;
}

function filterValues(value: unknown, condition: FilterCondition): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${typeName(value)} is not array or slice and cannot be filtered`);
  const results: unknown[] = [];
  for (const item of value) {
    if (condition.kind === "exists") {
      try {
        if (evaluateExpression(condition.path, item, item).length > 0) results.push(item);
      } catch {
        continue;
      }
      continue;
    }
    const left = evaluateExpression(condition.left, item, item);
    const right = evaluateExpression(condition.right, item, item);
    if (left.length !== 1 || right.length !== 1) continue;
    if (compareValues(left[0], right[0], condition.operator)) results.push(item);
  }
  return results;
}

function compareValues(left: unknown, right: unknown, operator: string): boolean {
  const leftNumber = numericValue(left);
  const rightNumber = numericValue(right);
  const leftType = leftNumber?.kind ?? (typeof left === "number" ? "float" : isJsonPathString(left) ? "string" : typeof left);
  const rightType = rightNumber?.kind ?? (typeof right === "number" ? "float" : isJsonPathString(right) ? "string" : typeof right);
  if (leftType !== rightType) throw new Error("incompatible types for comparison");

  if (operator === "==") return deepEqual(leftNumber?.value ?? left, rightNumber?.value ?? right);
  if (operator === "!=") return !deepEqual(leftNumber?.value ?? left, rightNumber?.value ?? right);
  if (leftNumber && rightNumber) {
    if (operator === "<") return leftNumber.value < rightNumber.value;
    if (operator === ">") return leftNumber.value > rightNumber.value;
    if (operator === "<=") return leftNumber.value <= rightNumber.value;
    if (operator === ">=") return leftNumber.value >= rightNumber.value;
  }
  if (isJsonPathString(left) && isJsonPathString(right)) {
    const comparison = Buffer.compare(jsonPathStringBytes(left) ?? Buffer.alloc(0), jsonPathStringBytes(right) ?? Buffer.alloc(0));
    if (operator === "<") return comparison < 0;
    if (operator === ">") return comparison > 0;
    if (operator === "<=") return comparison <= 0;
    if (operator === ">=") return comparison >= 0;
  }
  throw new Error("invalid type for comparison");
}

function recursiveValues(value: unknown): unknown[] {
  const children = Array.isArray(value)
    ? value
    : isRecord(value)
      ? Object.values(value)
      : isJsonPathString(value)
        ? Array.from(jsonPathStringBytes(value) ?? [])
        : [];
  if (children.length === 0) return [];
  return [value, ...children.flatMap(recursiveValues)];
}

function formatJsonPathValue(value: unknown): Buffer {
  const stringBytes = jsonPathStringBytes(value);
  if (stringBytes !== undefined) return stringBytes;
  const number = numericValue(value);
  if (number) return Buffer.from(String(number.value), "utf8");
  if (value === undefined) return Buffer.from("null", "utf8");
  if (value === null || typeof value === "number" || typeof value === "boolean") return Buffer.from(String(value), "utf8");
  return Buffer.from(JSON.stringify(sortJsonObject(value)), "utf8");
}

function sortJsonObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonObject);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort(compareUtf8).map((key) => [key, sortJsonObject(value[key])]));
}

function deepEqual(left: unknown, right: unknown): boolean {
  const leftString = jsonPathStringBytes(left);
  const rightString = jsonPathStringBytes(right);
  if (leftString !== undefined || rightString !== undefined) {
    return leftString !== undefined && rightString !== undefined && leftString.equals(rightString);
  }
  if (Object.is(left, right)) return true;
  return JSON.stringify(sortJsonObject(left)) === JSON.stringify(sortJsonObject(right));
}

function isJsonPathString(value: unknown): value is string | JsonPathByteString {
  return typeof value === "string" || value instanceof JsonPathByteString;
}

function jsonPathStringBytes(value: unknown): Buffer | undefined {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value instanceof JsonPathByteString) return value.bytes;
  return undefined;
}

function numericValue(value: unknown): JsonPathNumber | undefined {
  if (value instanceof JsonPathNumber) return value;
  if (typeof value === "number") return { kind: "float", value };
  return undefined;
}

function typeName(value: unknown): string {
  if (value === null) return "<nil>";
  if (Array.isArray(value)) return "[]interface {}";
  if (value instanceof JsonPathByteString) return "string";
  if (isRecord(value)) return "map[string]interface {}";
  if (typeof value === "number") return "float64";
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !(value instanceof JsonPathByteString) && !Array.isArray(value);
}
