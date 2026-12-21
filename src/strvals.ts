import type { Values } from "./yaml.js";

export type StrvalsMode = "typed" | "string" | "file" | "json" | "literal";
export type StrvalsFileReader = (filePath: string) => Promise<string>;

export async function parseStrvalsInto(
  destination: Values,
  source: string,
  mode: StrvalsMode,
  readFileValue?: StrvalsFileReader,
): Promise<void> {
  if (mode === "json" && source.trimStart().startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source.trim()) as unknown;
    } catch {
      throw new Error(`failed parsing --set-json data JSON: ${source}`);
    }
    if (!isRecord(parsed)) throw new Error(`failed parsing --set-json data JSON: ${source}`);
    mergeMaps(destination, parsed);
    return;
  }

  if (mode === "file" && readFileValue === undefined) {
    throw new Error("--set-file requires a file reader");
  }

  await new StrvalsParser(source, destination, mode, readFileValue).parse();
}

class StrvalsParser {
  private position = 0;

  constructor(
    private readonly source: string,
    private readonly destination: Values,
    private readonly mode: StrvalsMode,
    private readonly readFileValue?: StrvalsFileReader,
  ) {}

  async parse(): Promise<void> {
    while (true) {
      if (await this.parseKey(this.destination, 0) === "end") return;
    }
  }

  private async parseKey(data: Record<string, unknown>, nestedNameLevel: number): Promise<"continue" | "end"> {
    const keyStops = this.mode === "literal" ? ["=", "[", "."] : ["=", "[", ",", "."];
    const key = this.readUntil(new Set(keyStops), this.mode !== "literal");
    if (key.end) {
      if (key.value === "") return "end";
      throw new Error(`key ${JSON.stringify(key.value)} has no value`);
    }

    if (key.stop === "=") {
      const parsed = this.mode === "json"
        ? this.readJsonValue()
        : await this.readValue();
      setValue(data, key.value, parsed.value);
      return this.mode === "literal" && parsed.end ? "end" : "continue";
    }

    if (key.stop === ",") {
      setValue(data, key.value, "");
      throw new Error(`key ${JSON.stringify(key.value)} has no value (cannot end with ,)`);
    }

    if (key.stop === ".") {
      nestedNameLevel += 1;
      if (nestedNameLevel > 30) {
        throw new Error("value name nested level is greater than maximum supported nested level of 30");
      }
      const inner = this.getOrCreateMapping(data, key.value);
      const result = await this.parseKey(inner, nestedNameLevel);
      if (result === "continue" && Object.keys(inner).length === 0) {
        throw new Error(`key map ${JSON.stringify(key.value)} has no value`);
      }
      if (Object.keys(inner).length > 0) setValue(data, key.value, inner);
      return result;
    }

    if (key.stop === "[") {
      const index = this.readIndex();
      const list = this.getOrCreateList(data, key.value);
      const parsed = await this.readListItem(list, index, nestedNameLevel);
      setValue(data, key.value, parsed.value);
      return parsed.end ? "end" : "continue";
    }

    throw new Error(`unable to parse key ${JSON.stringify(key.value)}`);
  }

  private async readListItem(
    list: unknown[],
    index: number,
    nestedNameLevel: number,
  ): Promise<{ value: unknown[]; end: boolean }> {
    if (index < 0) throw new Error(`negative ${index} index not allowed`);
    if (index > 65_536) {
      throw new Error(`index of ${index} is greater than maximum supported index of 65536`);
    }

    const item = this.readUntil(new Set(["[", ".", "="]), this.mode !== "literal");
    if (item.value !== "") {
      throw new Error(`unexpected data at end of array index: ${JSON.stringify(item.value)}`);
    }
    if (item.end) throw new Error("unexpected end of input after array index");

    if (item.stop === "=") {
      const parsed = this.mode === "json"
        ? this.readJsonValue()
        : await this.readValue();
      setIndex(list, index, parsed.value);
      return { value: list, end: this.mode === "literal" && parsed.end };
    }

    if (item.stop === ".") {
      let inner: Record<string, unknown> = {};
      if (index < list.length && isRecord(list[index])) inner = list[index];
      else if (index < list.length) list[index] = inner;
      const result = await this.parseKey(inner, nestedNameLevel);
      if (result === "continue") setIndex(list, index, inner);
      return { value: list, end: result === "end" };
    }

    if (item.stop === "[") {
      const nestedIndex = this.readIndex();
      let nestedList: unknown[] = [];
      if (index < list.length) {
        const existing = list[index];
        if (existing !== null && existing !== undefined) {
          if (!Array.isArray(existing)) {
            throw new Error(`unable to parse key: interface conversion: interface {} is ${goDynamicType(existing)}, not []interface {}`);
          }
          nestedList = existing;
        }
      }
      const parsed = await this.readListItem(nestedList, nestedIndex, nestedNameLevel);
      setIndex(list, index, parsed.value);
      return { value: list, end: parsed.end };
    }

    throw new Error("unexpected token after array index");
  }

  private async readValue(): Promise<{ value: unknown; end: boolean }> {
    if (this.mode === "literal") {
      const literal = this.readUntil(new Set(), false);
      return { value: literal.value, end: true };
    }

    if (this.mode !== "json" && this.peek() === "{") {
      return { value: await this.readValueList(), end: false };
    }

    const raw = this.readUntil(new Set([","]), true);
    return { value: await this.convertValue(raw.value), end: raw.end };
  }

  private async readValueList(): Promise<unknown[]> {
    this.readCharacter();
    const result: unknown[] = [];
    while (true) {
      const item = this.readUntil(new Set([",", "}"]), true);
      if (item.end) throw new Error("list must terminate with '}'");
      result.push(await this.convertValue(item.value));
      if (item.stop === "}") {
        if (this.peek() === ",") this.readCharacter();
        return result;
      }
    }
  }

  private async convertValue(value: string): Promise<unknown> {
    if (this.mode === "string") return value;
    if (this.mode === "file") return this.readFileValue?.(value) ?? value;
    return parseTypedValue(value);
  }

  private readJsonValue(): { value: unknown; end: boolean } {
    while (this.peek() !== undefined && isWhitespace(this.peek() ?? "")) this.readCharacter();
    if (this.peek() === undefined) return { value: null, end: true };
    if (this.peek() === ",") {
      this.readCharacter();
      return { value: null, end: false };
    }

    const start = this.position;
    const first = this.peek() ?? "";
    if (first === '"') {
      this.readCharacter();
      let escaped = false;
      while (this.peek() !== undefined) {
        const character = this.readCharacter() ?? "";
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') break;
      }
    } else if (first === "{" || first === "[") {
      const closers: string[] = [first === "{" ? "}" : "]"];
      this.readCharacter();
      let inString = false;
      let escaped = false;
      while (this.peek() !== undefined && closers.length > 0) {
        const character = this.readCharacter() ?? "";
        if (inString) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') inString = false;
        } else if (character === '"') inString = true;
        else if (character === "{") closers.push("}");
        else if (character === "[") closers.push("]");
        else if (character === "}" || character === "]") closers.pop();
      }
    } else {
      while (this.peek() !== undefined && this.peek() !== "," && !isWhitespace(this.peek() ?? "")) this.readCharacter();
    }

    const sourceValue = this.source.slice(start, this.position);
    let value: unknown;
    try {
      value = JSON.parse(sourceValue) as unknown;
    } catch {
      throw new Error(`invalid JSON value ${JSON.stringify(sourceValue)}`);
    }

    while (this.peek() !== undefined && isWhitespace(this.peek() ?? "")) this.readCharacter();
    if (this.peek() === ",") {
      this.readCharacter();
      return { value, end: false };
    }
    return { value, end: this.peek() === undefined };
  }

  private readIndex(): number {
    const raw = this.readUntil(new Set(["]"]), false);
    if (raw.stop !== "]") throw new Error("error parsing index: unexpected end of input");
    if (!/^[+-]?\d+$/u.test(raw.value)) {
      throw new Error(`error parsing index: invalid syntax ${JSON.stringify(raw.value)}`);
    }
    const index = Number(raw.value);
    if (!Number.isSafeInteger(index)) {
      throw new Error(`error parsing index: value out of range ${JSON.stringify(raw.value)}`);
    }
    return index;
  }

  private getOrCreateMapping(data: Record<string, unknown>, key: string): Record<string, unknown> {
    if (!Object.hasOwn(data, key)) return {};
    const existing = data[key];
    if (!isRecord(existing)) {
      throw new Error(`unable to parse key: interface conversion: interface {} is ${goDynamicType(existing)}, not map[string]interface {}`);
    }
    return existing;
  }

  private getOrCreateList(data: Record<string, unknown>, key: string): unknown[] {
    if (!Object.hasOwn(data, key)) return [];
    const existing = data[key];
    if (!Array.isArray(existing)) {
      throw new Error(`unable to parse key: interface conversion: interface {} is ${goDynamicType(existing)}, not []interface {}`);
    }
    return existing;
  }

  private readUntil(stops: ReadonlySet<string>, unescape: boolean): { value: string; stop?: string; end: boolean } {
    let value = "";
    while (this.peek() !== undefined) {
      const character = this.readCharacter() ?? "";
      if (unescape && character === "\\") {
        const escaped = this.readCharacter();
        if (escaped === undefined) return { value, end: true };
        value += escaped;
      } else if (stops.has(character)) {
        return { value, stop: character, end: false };
      } else {
        value += character;
      }
    }
    return { value, end: true };
  }

  private peek(): string | undefined {
    if (this.position >= this.source.length) return undefined;
    return String.fromCodePoint(this.source.codePointAt(this.position) ?? 0);
  }

  private readCharacter(): string | undefined {
    const character = this.peek();
    if (character === undefined) return undefined;
    this.position += character.length;
    return character;
  }
}

function parseTypedValue(value: string): unknown {
  const normalized = value.toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  if (normalized === "null") return null;
  if (value === "0") return 0n;
  if (value !== "" && value[0] !== "0" && /^[+-]?\d+$/u.test(value)) {
    try {
      const parsed = BigInt(value);
      if (parsed >= -(1n << 63n) && parsed <= (1n << 63n) - 1n) return parsed;
    } catch {
      // Values outside int64 remain strings, as in Helm's strvals parser.
    }
  }
  return value;
}

function setValue(data: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== "") Object.defineProperty(data, key, { value, writable: true, configurable: true, enumerable: true });
}

function setIndex(list: unknown[], index: number, value: unknown): void {
  while (list.length <= index) list.push(null);
  list[index] = value;
}

function mergeMaps(destination: Values, overrides: Record<string, unknown>): void {
  for (const [key, override] of Object.entries(overrides)) {
    const existing = Object.hasOwn(destination, key) ? destination[key] : undefined;
    if (isRecord(existing) && isRecord(override)) mergeMaps(existing, override);
    else setValue(destination, key, structuredClone(override));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

function goDynamicType(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (Array.isArray(value)) return "[]interface {}";
  if (isRecord(value)) return "map[string]interface {}";
  if (typeof value === "bigint") return "int64";
  if (typeof value === "number") return "float64";
  if (typeof value === "boolean") return "bool";
  return typeof value;
}

function isWhitespace(value: string): boolean {
  return /^\s$/u.test(value);
}
