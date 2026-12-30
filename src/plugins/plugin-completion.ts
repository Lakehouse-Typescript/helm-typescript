import { readFile } from "node:fs/promises";
import path from "node:path";
import { findFirstPositional, globalFlags } from "../cli/cli-commands.js";
import { flag, indexFlags, parseFlags, type FlagSet } from "../cli/cli-flags.js";
import { parsePluginArguments, type PluginCommand } from "../cli/cli-plugins.js";
import { listDocumentedGlobalFlags, suggestFlags } from "../cli/completion-flags.js";
import { completionDirective, type Completion } from "../cli/completion-values.js";
import { runPluginCompletion } from "./plugin-runtime.js";
import { isRecord } from "../record.js";
import { parseYamlDocument } from "../yaml.js";

/** What the "completion.yaml" file of a plugin says about one of its commands. */
interface PluginSubcommand {
  readonly name: string;
  readonly validArguments: readonly string[];
  readonly flags: ReadonlyArray<{ readonly name: string; readonly shorthand?: string }>;
  readonly commands?: readonly PluginSubcommand[];
}

/** Suggests the next argument of a plugin, from its files "completion.yaml" and "plugin.complete". */
export async function completePluginArgument(plugin: PluginCommand, arguments_: readonly string[], typed: string): Promise<Completion> {
  const { names, command, remaining } = findPluginSubcommand(await readPluginCommands(plugin), arguments_);
  const suggestions: string[] = [];
  let directive: number = completionDirective.default;

  if (typed.startsWith("-") && !typed.includes("=")) {
    const { changed } = parseFlags(arguments_, globalFlags, { lenient: true });
    const unusedGlobalFlags = listDocumentedGlobalFlags().filter(({ name, type }) => !changed.has(name) || type === "stringArray");
    const ownFlags = command.flags.map((ownFlag) => ({ ...ownFlag, type: "", description: "" }));
    suggestions.push(...suggestFlags([...unusedGlobalFlags, ...ownFlags], typed));
    directive = completionDirective.noFiles;
  } else {
    const isFirst = remaining.length === 0;
    const candidates = isFirst ? [...(command.commands ?? []).map(({ name }) => name).sort(), ...command.validArguments] : [];
    if (candidates.length > 0) directive = completionDirective.noFiles;
    suggestions.push(...candidates.filter((candidate) => candidate.startsWith(typed)));
    if (command.validArguments.length > 0) return { suggestions, directive };
  }
  if (command.commands !== undefined) return { suggestions, directive };

  const dynamic = askPlugin(plugin, names, remaining, typed);
  return { suggestions: [...suggestions, ...dynamic.suggestions], directive: dynamic.directive };
}

/** Lists the names of the commands that a plugin documents. */
export async function listPluginSubcommands(plugin: PluginCommand, arguments_: readonly string[] = []): Promise<readonly string[]> {
  const { command: { commands = [] } } = findPluginSubcommand(await readPluginCommands(plugin), arguments_);
  return commands.map(({ name }) => name).sort();
}

function askPlugin({ plugin }: PluginCommand, names: readonly string[], arguments_: readonly string[], typed: string): Completion {
  if (plugin.runtime !== "subprocess") return { suggestions: [], directive: completionDirective.default };
  let pluginArguments: readonly string[];
  try {
    ({ pluginArguments } = parsePluginArguments(arguments_));
  } catch {
    return { suggestions: [], directive: completionDirective.error };
  }
  const output = runPluginCompletion(plugin, plugin.config.ignoreFlags === true ? names : [...names, ...pluginArguments, typed]);
  const lines = output?.split("\n").filter((line) => line !== "") ?? [];
  const directive = /^:([+-]?\d+)$/u.exec(lines.at(-1) ?? "")?.[1];
  return directive === undefined
    ? { suggestions: lines, directive: completionDirective.default }
    : { suggestions: lines.slice(0, -1), directive: Number(directive) };
}

function findPluginSubcommand(root: PluginSubcommand, arguments_: readonly string[]) {
  const names: string[] = [];
  let command = root;
  let remaining = arguments_;
  for (;;) {
    const ownFlags: FlagSet = Object.fromEntries(command.flags.map((ownFlag) => [ownFlag.name, flag.boolean(ownFlag)]));
    const nameIndex = findFirstPositional(remaining, indexFlags({ ...globalFlags, ...ownFlags }));
    const subcommand = nameIndex === undefined ? undefined : command.commands?.find(({ name }) => name === remaining[nameIndex]);
    if (nameIndex === undefined || subcommand === undefined) return { names, command, remaining };
    names.push(subcommand.name);
    command = subcommand;
    remaining = [...remaining.slice(0, nameIndex), ...remaining.slice(nameIndex + 1)];
  }
}

async function readPluginCommands({ name, plugin }: PluginCommand): Promise<PluginSubcommand> {
  try {
    const filePath = path.join(plugin.path, "completion.yaml");
    return parsePluginSubcommand(parseYamlDocument(await readFile(filePath, "utf8"), filePath), name);
  } catch {
    // The file is optional.
    return { name, validArguments: [], flags: [] };
  }
}

function parsePluginSubcommand(value: unknown, name: string): PluginSubcommand {
  const { validArgs, flags, commands } = isRecord(value) ? value : {};
  const readNames = (names: unknown): string[] => Array.isArray(names) ? names.map(String) : [];
  const flagNames = readNames(flags);
  const shorthands = flagNames.filter((flagName) => flagName.length === 1);
  const longNames = flagNames.filter((flagName) => flagName.length !== 1);
  return {
    name,
    validArguments: readNames(validArgs),
    // Helm needs a long name for every short one, so it pairs them in the order of the file.
    flags: Array.from({ length: Math.max(shorthands.length, longNames.length) }, (_, index) => {
      const shorthand = shorthands[index];
      return { name: longNames[index] ?? shorthand ?? "", ...(shorthand === undefined ? {} : { shorthand }) };
    }).sort((left, right) => left.name < right.name ? -1 : 1),
    ...(Array.isArray(commands)
      ? { commands: commands.filter(isRecord).filter((command) => command.name).map((command) => parsePluginSubcommand(command, String(command.name))) }
      : {}),
  };
}
