import { appendFileSync } from "node:fs";
import {
  describeSubcommands,
  findCommand,
  findFirstPositional,
  getCommandDefinition,
  getCommandFlags,
  globalFlags,
  type CommandPath,
} from "./cli-commands.js";
import { printOutput, printWarning, type CommandContext } from "./cli-context.js";
import { indexFlags, parseFlags, type FlagIndex, type NamedFlag } from "./cli-flags.js";
import { loadPluginCommands, type PluginCommand } from "./cli-plugins.js";
import { listDocumentedFlags, suggestFlags } from "./completion-flags.js";
import { completeArgument, completeFlagValue, completionDirective, type Completion } from "./completion-values.js";
import { errorMessage } from "../compat/go-errors.js";
import { parseGoBoolean } from "../compat/go-parse.js";
import { completePluginArgument, listPluginSubcommands } from "../plugins/plugin-completion.js";

const activeHelpMarker = "_activeHelp_ ";
const directiveNames = [
  "ShellCompDirectiveError",
  "ShellCompDirectiveNoSpace",
  "ShellCompDirectiveNoFileComp",
  "ShellCompDirectiveFilterFileExt",
  "ShellCompDirectiveFilterDirs",
  "ShellCompDirectiveKeepOrder",
];

export interface CompletionResult extends Completion {
  /** Why there are no suggestions. */
  readonly error?: string;
}

/** Answers the hidden "__complete" command, with which the completion scripts ask for suggestions. */
export async function runCompletionRequest(
  arguments_: readonly string[],
  noDescriptions: boolean,
  connection: CommandContext["connection"],
): Promise<void> {
  if (arguments_.length === 0) throw new Error("requires at least 1 arg(s), only received 0");
  const { suggestions, directive, error } = await getCompletions(arguments_, connection);
  if (error !== undefined) reportCompletionError(error);
  const hidesDescriptions = noDescriptions || parseGoBoolean(readCompletionSetting("COMPLETION_DESCRIPTIONS")) === false;
  printOutput(formatCompletions(suggestions, directive, hidesDescriptions));
  printWarning(`Completion ended with directive: ${describeDirective(directive)}\n`);
}

/** Suggests what can stand in place of the last argument, which can be empty or incomplete. */
export async function getCompletions(
  arguments_: readonly string[],
  connection: CommandContext["connection"] = {},
): Promise<CompletionResult> {
  const typed = arguments_.at(-1) ?? "";
  const completed = arguments_.slice(0, -1);
  const { path, arguments: commandArguments } = findCommand(completed);
  const nameIndex = path === "" ? findFirstPositional(commandArguments, indexFlags(globalFlags)) : undefined;
  if (nameIndex === undefined) return completeCommand(path, commandArguments, typed, connection);

  const name = commandArguments[nameIndex];
  const otherArguments = [...commandArguments.slice(0, nameIndex), ...commandArguments.slice(nameIndex + 1)];
  if (name === "help") return completeCommand("help", otherArguments, typed, connection);
  const plugin = (await loadPluginCommands()).find((candidate) => candidate.name === name);
  if (plugin !== undefined) return completePluginArgument(plugin, otherArguments, typed);
  return failCompletion(`unable to find a command for arguments: [${completed.join(" ")}]`);
}

async function completeCommand(
  path: CommandPath | "help" | "",
  commandArguments: readonly string[],
  lastArgument: string,
  connection: CommandContext["connection"],
): Promise<CompletionResult> {
  const flags = getCommandFlags(path === "help" ? "" : path);
  const { flag, arguments: arguments_, typed, unknownName } = findFlagToComplete(commandArguments, lastArgument, indexFlags(flags));
  let parsed;
  try {
    parsed = parseFlags(arguments_, flags);
  } catch (error) {
    return failCompletion(`Error while parsing flags from args [${arguments_.join(" ")}]: ${errorMessage(error)}`);
  }
  const { options, positionals, changed } = parsed;
  // After "--" everything is an argument, so that one more "--" becomes an argument too.
  const acceptsFlags = parseFlags([...arguments_, "--"], flags).positionals.length === positionals.length;
  if (unknownName !== undefined && acceptsFlags) {
    return failCompletion(`Subcommand '${path.split(" ").at(-1) || "helm"}' does not support flag '${unknownName}'`);
  }
  if (changed.has("help")) return { suggestions: [], directive: completionDirective.noFiles };

  const input = { options, positionals, typed, connection };
  if (acceptsFlags && flag !== undefined) return completeFlagValue(path === "help" ? "" : path, flag.name, input);
  if (acceptsFlags && typed.startsWith("-") && !typed.includes("=")) {
    return { suggestions: suggestFlags(listUnusedFlags(path, changed), typed), directive: completionDirective.noFiles };
  }
  if (path === "help") return suggestCommands(await listHelpTopics(positionals), typed);
  if (path !== "" && !getCommandDefinition(path).isGroup) return completeArgument(path, input);
  if (positionals.length > 0) return { suggestions: [], directive: completionDirective.default };
  return suggestCommands(describeSubcommands(path, path === "" ? await loadPluginCommands() : []), typed);
}

interface FlagToComplete {
  readonly flag?: NamedFlag;
  /** The arguments without the incomplete flag. */
  readonly arguments: readonly string[];
  /** The incomplete argument, or only the value for "--flag=value". */
  readonly typed: string;
  readonly unknownName?: string;
}

/** Finds the flag whose value is being typed, either as "--flag value" or as "--flag=value". */
function findFlagToComplete(arguments_: readonly string[], typed: string, { byName, byShorthand }: FlagIndex): FlagToComplete {
  const isInline = typed.startsWith("-");
  if (isInline && !typed.includes("=")) return { arguments: arguments_, typed };
  const flagText = isInline ? typed.slice(0, typed.indexOf("=")) : arguments_.at(-1) ?? "";
  if (!isInline && (flagText.includes("=") || !/^(?:-[^-]|--.)/u.test(flagText))) return { arguments: arguments_, typed };

  const name = flagText.startsWith("--") ? flagText.slice(2) : flagText.slice(-1);
  const flag = name.length === 1 ? byShorthand.get(name) : byName.get(name);
  if (flag === undefined) return { arguments: arguments_, typed, unknownName: name };
  if (isInline) return { flag, arguments: arguments_, typed: typed.slice(flagText.length + 1) };
  return flag.valueWhenOmitted === undefined ? { flag, arguments: arguments_.slice(0, -1), typed } : { arguments: arguments_, typed };
}

/** Lists the flags that still make sense, because they can be repeated or were not used yet. */
function listUnusedFlags(path: CommandPath | "help" | "", changed: ReadonlySet<string>) {
  const { exclusiveFlags = [] } = path === "" || path === "help" ? {} : getCommandDefinition(path);
  const excluded = new Set(exclusiveFlags.flatMap((group) => {
    const used = group.filter((name) => changed.has(name));
    return used.length === 0 ? [] : group.filter((name) => used.length > 1 || !used.includes(name));
  }));
  return listDocumentedFlags(path)
    .filter(({ name, type }) => !excluded.has(name) && (!changed.has(name) || /Array|Slice|^strings$|^stringTo/u.test(type)));
}

async function listHelpTopics(positionals: readonly string[]): Promise<ReadonlyArray<{ readonly name: string; readonly summary: string }>> {
  const { path, arguments: remaining } = findCommand(positionals);
  if (path !== "") return describeSubcommands(path);
  const plugins = await loadPluginCommands();
  const [name, ...pluginArguments] = remaining;
  if (name === undefined) return describeSubcommands("", plugins);
  const plugin = plugins.find((candidate: PluginCommand) => candidate.name === name);
  return plugin === undefined ? [] : (await listPluginSubcommands(plugin, pluginArguments)).map((subcommand) => ({ name: subcommand, summary: "" }));
}

function suggestCommands(commands: ReadonlyArray<{ readonly name: string; readonly summary: string }>, typed: string): Completion {
  return {
    suggestions: commands.filter(({ name }) => name.startsWith(typed)).map(({ name, summary }) => `${name}\t${summary}`),
    directive: completionDirective.noFiles,
  };
}

function failCompletion(error: string): CompletionResult {
  return { suggestions: [], directive: completionDirective.default, error };
}

/** Writes suggestions the way the completion scripts read them. */
export function formatCompletions(suggestions: readonly string[], directive: number, noDescriptions = false): string {
  const hidesActiveHelp = process.env.COBRA_ACTIVE_HELP === "0" || process.env.HELM_ACTIVE_HELP === "0";
  const lines = suggestions
    .filter((suggestion) => !hidesActiveHelp || !suggestion.startsWith(activeHelpMarker))
    .map((suggestion) => (suggestion.split(noDescriptions ? /[\t\n]/u : "\n", 1)[0] ?? "").trim());
  return `${[...lines, `:${directive}`].join("\n")}\n`;
}

function describeDirective(directive: number): string {
  if (directive >= 2 ** directiveNames.length) return `ERROR: unexpected ShellCompDirective value: ${directive}`;
  return directiveNames.filter((_, bit) => (directive & 2 ** bit) !== 0).join(", ") || "ShellCompDirectiveDefault";
}

function readCompletionSetting(name: string): string {
  return process.env[`HELM_${name}`] || process.env[`COBRA_${name}`] || "";
}

/** The completion scripts write their own debug messages to the same file. */
function reportCompletionError(error: string): void {
  const message = `[Debug] [Error] ${error}\n`;
  const debugFile = process.env.BASH_COMP_DEBUG_FILE;
  if (debugFile) appendFileSync(debugFile, message);
  printWarning(message);
}
