import { errorMessage } from "../compat/go-errors.js";
import { readGoCsvRecord } from "../compat/encoding/go-csv.js";
import { parseGoFloat } from "../compat/go-float.js";
import { parseGoBoolean, parseGoDuration, parseGoInteger, parseGoUnsignedInteger } from "../compat/go-parse.js";
import { quoteGoString } from "../compat/go-quote.js";
import { formatHelmLog } from "../helm-log.js";

/** Turns the text of a flag into its value. */
export interface FlagType<Value> {
  /** The name that the help text shows for the value. */
  readonly name: string;
  /** Gets the earlier value when the flag is given more than once. */
  parse(source: string, previous: Value | undefined, onWarning: (message: string) => void): Value;
}

interface FlagSettings {
  /** The name on the command line. By default the key of the flag in kebab case. */
  readonly name?: string;
  readonly shorthand?: string;
  /** What the help text tells the user to do instead. */
  readonly deprecated?: string;
  readonly hidden?: boolean;
}

export interface Flag<Value> extends FlagSettings {
  readonly type: FlagType<Value>;
  /** Used for "--flag" without "=value". Such a flag never takes its value from the next argument. */
  readonly valueWhenOmitted?: string;
}

/** Another name for a flag. Both set the same value, and the last one wins. */
export interface FlagAlias extends FlagSettings {
  readonly aliasFor: string;
}

export type FlagSet = Readonly<Record<string, Flag<unknown> | FlagAlias>>;

/** The values of the flags that were given, by the keys of the flag set. */
export type FlagValues<Flags extends FlagSet> = {
  readonly [Key in keyof Flags as Flags[Key] extends FlagAlias ? never : Key]?:
    Flags[Key] extends Flag<infer Value> ? Value : never;
};

export interface ParsedArguments<Flags extends FlagSet> {
  readonly options: FlagValues<Flags>;
  readonly positionals: readonly string[];
  /** The names of the flags that were given. */
  readonly changed: ReadonlySet<string>;
}

export interface ParseFlagsOptions {
  readonly onWarning?: (message: string) => void;
  /** Skips unknown flags and stops quietly at the first invalid one. */
  readonly lenient?: boolean;
}

export interface NamedFlag {
  readonly key: string;
  readonly name: string;
  readonly shorthand?: string;
  readonly valueWhenOmitted?: string;
  readonly deprecated?: string;
  readonly type: FlagType<unknown>;
}

export interface FlagIndex {
  readonly byName: ReadonlyMap<string, NamedFlag>;
  readonly byShorthand: ReadonlyMap<string, NamedFlag>;
}

const booleanType: FlagType<boolean> = {
  name: "bool",
  parse(source) {
    const value = parseGoBoolean(source);
    if (value === undefined) throw new Error(`strconv.ParseBool: parsing ${quoteGoString(source)}: invalid syntax`);
    return value;
  },
};

const stringListType = (name: string, split: (source: string) => readonly string[]): FlagType<readonly string[]> => ({
  name,
  parse: (source, previous = []) => [...previous, ...split(source)],
});

export type WaitStrategy = "watcher" | "hookOnly" | "legacy";
export type OutputFormat = "table" | "json" | "yaml";

function createFlagBuilder<Value>(type: FlagType<Value>, defaults: Partial<Flag<Value>> = {}) {
  return (settings: FlagSettings = {}): Flag<Value> => ({ type, ...defaults, ...settings });
}

/** Creates flags of the types that Helm uses. */
export const flag = {
  boolean: createFlagBuilder(booleanType, { valueWhenOmitted: "true" }),
  string: createFlagBuilder<string>({ name: "string", parse: (source) => source }),
  integer: createFlagBuilder<number>({ name: "int", parse: (source) => Number(parseGoInteger(source)) }),
  /** Keeps every digit of a 64-bit number. */
  exactInteger: createFlagBuilder<bigint>({ name: "int", parse: parseGoInteger }),
  unsignedInteger: createFlagBuilder<number>({ name: "uint", parse: (source) => Number(parseGoUnsignedInteger(source)) }),
  float32: createFlagBuilder<number>({ name: "float32", parse: (text) => parseGoFloat(text, 32) }),
  /** Gives the duration in milliseconds. */
  duration: createFlagBuilder<number>({
    name: "duration",
    parse: (source) => Math.ceil(Number(parseGoDuration(source)) / 1_000_000),
  }),
  /** Each use of the flag adds one value. */
  stringArray: createFlagBuilder(stringListType("stringArray", (source) => [source])),
  /** Each use of the flag adds comma-separated values. */
  stringSlice: createFlagBuilder(stringListType("strings", (source) => source === "" ? [] : readGoCsvRecord(source))),
  stringMap: createFlagBuilder<Readonly<Record<string, string>>>({ name: "stringToString", parse: parseStringMap }),
  outputFormat: createFlagBuilder<OutputFormat>({
    name: "format",
    parse(source) {
      if (source !== "table" && source !== "json" && source !== "yaml") throw new Error("invalid format type");
      return source;
    },
  }),
  wait: createFlagBuilder<WaitStrategy>({ name: "WaitStrategy", parse: parseWaitStrategy }, { valueWhenOmitted: "watcher" }),
  postRenderer: createFlagBuilder<string>({
    name: "postRendererString",
    parse(source, previous = "") {
      if (source !== "" && previous !== "") throw new Error("cannot specify --post-renderer flag more than once");
      return source || previous;
    },
  }),
  postRendererArguments: createFlagBuilder(stringListType("postRendererArgsSlice", (source) => [source])),
};

export function flagAlias(aliasFor: string, settings: FlagSettings = {}): FlagAlias {
  return { aliasFor, ...settings };
}

export function indexFlags(flags: FlagSet): FlagIndex {
  const byName = new Map<string, NamedFlag>();
  const byShorthand = new Map<string, NamedFlag>();
  for (const [ownKey, definition] of Object.entries(flags)) {
    const { name = toKebabCase(ownKey), hidden: _hidden, ...settings } = definition;
    const key = "aliasFor" in settings ? settings.aliasFor : ownKey;
    const target = flags[key];
    if (target === undefined || "aliasFor" in target) throw new Error(`flag --${name} is an alias for the unknown flag ${key}`);
    const { type, valueWhenOmitted } = target;
    const { shorthand, deprecated } = settings;
    const namedFlag: NamedFlag = {
      key,
      name,
      type,
      ...(shorthand === undefined ? {} : { shorthand }),
      ...(valueWhenOmitted === undefined ? {} : { valueWhenOmitted }),
      ...(deprecated === undefined ? {} : { deprecated }),
    };
    byName.set(name, namedFlag);
    if (shorthand !== undefined) byShorthand.set(shorthand, namedFlag);
  }
  return { byName, byShorthand };
}

/** Reads command-line arguments by the rules of "github.com/spf13/pflag", the flag library of Helm. */
export function parseFlags<Flags extends FlagSet>(
  arguments_: readonly string[],
  flags: Flags,
  { onWarning = () => undefined, lenient = false }: ParseFlagsOptions = {},
): ParsedArguments<Flags> {
  const { byName, byShorthand } = indexFlags(flags);
  const options: Record<string, unknown> = {};
  const positionals: string[] = [];
  const changed = new Set<string>();
  const deprecations: string[] = [];
  let index = 0;

  const setFlag = (flagToSet: NamedFlag, source: string): void => {
    const { key, name, shorthand, type, deprecated } = flagToSet;
    try {
      options[key] = type.parse(source, options[key], onWarning);
    } catch (error) {
      const usage = `${shorthand === undefined ? "" : `-${shorthand}, `}--${name}`;
      const cause = errorMessage(error);
      throw new Error(`invalid argument ${quoteGoString(source)} for ${quoteGoString(usage)} flag: ${cause}`, { cause: error });
    }
    changed.add(name);
    if (deprecated !== undefined) deprecations.push(`Flag --${name} has been deprecated, ${deprecated}\n`);
  };
  const skipValueOfUnknownFlag = (): void => {
    if (arguments_[index]?.startsWith("-") === false) index += 1;
  };

  const readLongFlag = (argument: string): void => {
    const equals = argument.indexOf("=");
    const name = argument.slice(2, equals < 0 ? undefined : equals);
    if (name === "" || name.startsWith("-")) throw new Error(`bad flag syntax: ${argument}`);
    const longFlag = byName.get(name);
    if (longFlag === undefined) {
      if (!lenient) throw new Error(`unknown flag: --${name}`);
      if (equals < 0) skipValueOfUnknownFlag();
      return;
    }
    if (equals >= 0) setFlag(longFlag, argument.slice(equals + 1));
    else if (longFlag.valueWhenOmitted !== undefined) setFlag(longFlag, longFlag.valueWhenOmitted);
    else {
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: --${name}`);
      index += 1;
      setFlag(longFlag, value);
    }
  };

  // One argument can hold several flags: "-hq" means "-h -q", and "-m3" means "-m 3".
  const readShortFlags = (argument: string): void => {
    let letters = argument.slice(1);
    while (letters !== "") {
      const letter = letters.charAt(0);
      const shortFlag = byShorthand.get(letter);
      const hasInlineValue = letters.length > 2 && letters[1] === "=";
      if (shortFlag === undefined) {
        if (!lenient) throw new Error(`unknown shorthand flag: ${quoteCharacter(letter)} in -${letters}`);
        if (hasInlineValue) return;
        skipValueOfUnknownFlag();
        letters = letters.slice(1);
      } else if (hasInlineValue) {
        setFlag(shortFlag, letters.slice(2));
        return;
      } else if (shortFlag.valueWhenOmitted !== undefined) {
        setFlag(shortFlag, shortFlag.valueWhenOmitted);
        letters = letters.slice(1);
      } else {
        let value: string | undefined = letters.slice(1);
        if (value === "") {
          value = arguments_[index];
          if (value === undefined) throw new Error(`flag needs an argument: ${quoteCharacter(letter)} in -${letters}`);
          index += 1;
        }
        setFlag(shortFlag, value);
        return;
      }
    }
  };

  try {
    while (index < arguments_.length) {
      const argument = arguments_[index] ?? "";
      index += 1;
      if (argument === "--") {
        positionals.push(...arguments_.slice(index));
        break;
      }
      if (argument.startsWith("--")) readLongFlag(argument);
      else if (argument.startsWith("-") && argument !== "-") readShortFlags(argument);
      else positionals.push(argument);
    }
  } catch (error) {
    if (!lenient) throw error;
  }
  for (const deprecation of deprecations) onWarning(deprecation);
  return { options: options as FlagValues<Flags>, positionals, changed };
}

export function toKebabCase(key: string): string {
  return key.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
}

function quoteCharacter(character: string): string {
  return character === "'" ? "'\\''" : `'${quoteGoString(character).slice(1, -1).replace('\\"', '"')}'`;
}

function parseStringMap(source: string, previous: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> {
  const equalsCount = source.split("=").length - 1;
  if (equalsCount === 0) throw new Error(`${source} must be formatted as key=value`);
  const pairs = equalsCount === 1 ? [source.replace(/^"+|"+$/gu, "")] : readGoCsvRecord(source);
  const values = new Map(Object.entries(previous));
  for (const pair of pairs) {
    const equals = pair.indexOf("=");
    if (equals < 0) throw new Error(`${pair} must be formatted as key=value`);
    values.set(pair.slice(0, equals), pair.slice(equals + 1));
  }
  return Object.fromEntries(values);
}

function parseWaitStrategy(source: string, _previous: WaitStrategy | undefined, onWarning: (message: string) => void): WaitStrategy {
  if (source === "watcher" || source === "hookOnly" || source === "legacy") return source;
  if (source !== "true" && source !== "false") {
    throw new Error(`invalid wait input ${quoteGoString(source)}. Valid inputs are watcher, hookOnly, and legacy`);
  }
  const strategy = source === "true" ? "watcher" : "hookOnly";
  onWarning(formatHelmLog("WARN", `--wait=${source} is deprecated (boolean value) and can be replaced with --wait=${strategy}`));
  return strategy;
}
