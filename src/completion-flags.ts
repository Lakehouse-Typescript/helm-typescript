import { rootUsageText } from "./cli-help.js";
import type { CommandPath } from "./cli-commands.js";
import { readCommandHelp } from "./command-help-snapshots.js";

export interface DocumentedFlag {
  readonly name: string;
  readonly shorthand?: string;
  /** The type of the value as the help text shows it. Empty for a flag without a value. */
  readonly type: string;
  readonly description: string;
}

/** Reads the flags of a command from its help text, the global ones first. */
export function listDocumentedFlags(path: CommandPath | "help" | ""): readonly DocumentedFlag[] {
  const help = path === "" ? rootUsageText([], { listsHelpFlag: true }) : readCommandHelp(path);
  const [ownHelp = "", globalHelp = ""] = help.slice(help.indexOf("\nFlags:\n")).split("\nGlobal Flags:\n");
  return [...parseFlagLines(globalHelp), ...parseFlagLines(ownHelp)];
}

/** Lists only the flags that work with every command. */
export function listDocumentedGlobalFlags(): readonly DocumentedFlag[] {
  return listDocumentedFlags("").filter(({ name }) => name !== "help");
}

/** Suggests the long and the short form of each flag that matches the typed text. */
export function suggestFlags(flags: readonly DocumentedFlag[], typed: string): string[] {
  return flags.flatMap(({ name, shorthand, description }) => {
    const forms = shorthand === undefined ? [`--${name}`] : [`--${name}`, `-${shorthand}`];
    return forms.filter((form) => form.startsWith(typed)).map((form) => `${form}\t${description}`);
  });
}

function parseFlagLines(help: string): DocumentedFlag[] {
  return [...help.matchAll(/^ {2}(?:-(?<shorthand>\S),| {3}) --(?<name>\S+)(?: (?<type>\S+))? {2,}(?<text>.*)$/gmu)].map(({ groups = {} }) => {
    const { shorthand, name = "", type = "", text = "" } = groups;
    const defaultStart = text.endsWith(")") ? text.lastIndexOf(" (default ") : -1;
    return {
      name,
      type,
      description: defaultStart < 0 ? text : text.slice(0, defaultStart),
      ...(shorthand === undefined ? {} : { shorthand }),
    };
  });
}
