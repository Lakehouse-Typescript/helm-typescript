import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateCompletionScript } from "./completion.js";

export type HelmDocumentationFormat = "markdown" | "man" | "bash";

export interface HelmDocumentationCommand {
  readonly path: readonly string[];
  readonly help: string;
}

export interface HelmDocumentationOptions {
  readonly directory: string;
  readonly format: HelmDocumentationFormat;
  readonly generateHeaders?: boolean;
  readonly commands: readonly HelmDocumentationCommand[];
}

export interface ParsedHelmDocumentationArguments {
  readonly directory: string;
  readonly format: HelmDocumentationFormat;
  readonly generateHeaders: boolean;
}

export function parseHelmDocumentationArguments(args: readonly string[]): ParsedHelmDocumentationArguments {
  let directory = "./";
  let rawFormat = "markdown";
  let generateHeaders = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = args[index];
      if (value === undefined || value.startsWith("--")) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };

    if (flag === "--dir") directory = takeValue();
    else if (flag === "--type") rawFormat = takeValue();
    else if (flag === "--generate-headers") {
      generateHeaders = inlineValue === undefined ? true : parseBoolean(inlineValue, flag);
    } else if (argument.startsWith("-")) throw new Error(`unknown docs option ${JSON.stringify(argument)}`);
    else throw new Error("docs accepts no arguments");
  }

  if (["markdown", "mdown", "md"].includes(rawFormat)) {
    return { directory, format: "markdown", generateHeaders };
  }
  if (rawFormat === "man" || rawFormat === "bash") return { directory, format: rawFormat, generateHeaders };
  throw new Error(`unknown doc type ${JSON.stringify(rawFormat)}. Try 'markdown' or 'man'`);
}

export async function writeHelmDocumentation(options: HelmDocumentationOptions): Promise<void> {
  await mkdir(options.directory, { recursive: true });
  if (options.format === "bash") {
    await writeFile(path.join(options.directory, "completions.bash"), generateCompletionScript("bash"));
    return;
  }

  for (const command of options.commands) {
    const filePath = options.format === "markdown"
      ? markdownPath(options.directory, command)
      : manPath(options.directory, command);
    await writeFile(filePath, options.format === "markdown"
      ? renderMarkdown(command, options.commands, options.generateHeaders ?? false)
      : renderManPage(command, options.commands));
  }
}

function renderMarkdown(
  command: HelmDocumentationCommand,
  commands: readonly HelmDocumentationCommand[],
  generateHeaders: boolean,
): string {
  const commandName = command.path.length === 0 ? "helm" : `helm ${command.path.join(" ")}`;
  const description = firstDescriptionLine(command.help);
  const relatedCommands = getRelatedCommands(command, commands);
  const sections = [
    `## ${commandName}`,
    "",
    description,
    "",
    "### Synopsis",
    "",
    "```text",
    command.help.trimEnd(),
    "```",
  ];
  if (relatedCommands.length > 0) {
    sections.push("", "### See also", "", ...relatedCommands.map((related) => {
      const title = related.path.length === 0 ? "helm" : `helm ${related.path.join(" ")}`;
      const label = firstDescriptionLine(related.help);
      return `- [${title}](${markdownFileName(related)}) — ${label}`;
    }));
  }
  const content = `${sections.join("\n")}\n`;
  if (!generateHeaders) return content;
  return `---\ntitle: ${JSON.stringify(markdownTitle(command))}\n---\n\n${content}`;
}

function renderManPage(command: HelmDocumentationCommand, commands: readonly HelmDocumentationCommand[]): string {
  const commandName = command.path.length === 0 ? "helm" : `helm ${command.path.join(" ")}`;
  const title = command.path.length === 0 ? "HELM" : `HELM-${command.path.join("-")}`.toUpperCase();
  const synopsis = command.help.match(/Usage:\n([\s\S]*?)(?=\n(?:Aliases:|Flags:|Available Commands:|Global Flags:)|$)/u)?.[1]?.trim() ?? commandName;
  const relatedCommands = getRelatedCommands(command, commands);
  const optionsMatch = /(?:^|\n)(Flags:|Global Flags:|Global options)\n/u.exec(command.help);
  const description = optionsMatch?.index === undefined ? command.help.trim() : command.help.slice(0, optionsMatch.index).trim();
  const options = optionsMatch?.index === undefined
    ? undefined
    : command.help.slice(optionsMatch.index + (command.help[optionsMatch.index] === "\n" ? 1 : 0)).trim();
  const lines = [
    "'\\\" t",
    ".nh",
    `.TH ${roffQuote(title)} "1" ${roffQuote(currentManDate())} "helm-typescript" ""`,
    "",
    ".SH NAME",
    `${roffText(commandName)} \\- ${roffText(firstDescriptionLine(command.help))}`,
    "",
    ".SH SYNOPSIS",
    ".nf",
    ...synopsis.split("\n").map(roffText),
    ".fi",
    "",
    ".SH DESCRIPTION",
    ...description.split("\n").map((line) => line.length === 0 ? ".PP" : roffText(line)),
  ];
  if (options) lines.push("", ".SH OPTIONS", ".nf", ...options.split("\n").map(roffText), ".fi");
  if (relatedCommands.length > 0) {
    lines.push("", ".SH SEE ALSO", ...relatedCommands.map((related) => `.BR ${roffText(related.path.length === 0 ? "helm" : `helm ${related.path.join(" ")}`)} (1)`));
  }
  return `${lines.join("\n")}\n`;
}

function getRelatedCommands(
  command: HelmDocumentationCommand,
  commands: readonly HelmDocumentationCommand[],
): HelmDocumentationCommand[] {
  if (command.path.length === 0) return commands.filter((candidate) => candidate.path.length === 1);
  return commands.filter((candidate) => {
    if (candidate === command) return false;
    const sameParent = candidate.path.length === command.path.length
      && candidate.path.slice(0, -1).every((part, index) => part === command.path[index]);
    const directChild = candidate.path.length === command.path.length + 1
      && command.path.every((part, index) => part === candidate.path[index]);
    const directParent = candidate.path.length + 1 === command.path.length
      && candidate.path.every((part, index) => part === command.path[index]);
    return sameParent || directChild || directParent;
  });
}

function markdownPath(directory: string, command: HelmDocumentationCommand): string {
  return path.join(directory, markdownFileName(command));
}

function markdownFileName(command: HelmDocumentationCommand): string {
  return `${["helm", ...command.path].join("_")}.md`;
}

function manPath(directory: string, command: HelmDocumentationCommand): string {
  const name = ["helm", ...command.path].join("-");
  return path.join(directory, `${name}.1`);
}

function markdownTitle(command: HelmDocumentationCommand): string {
  return ["Helm", ...command.path]
    .join(" ")
    .split(/\s+/u)
    .map((word) => word.length === 0 ? word : `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`)
    .join(" ");
}

function firstDescriptionLine(help: string): string {
  return help.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "Helm command documentation";
}

function roffQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

function roffText(value: string): string {
  const escaped = value.replaceAll("\\", "\\e").replaceAll("-", "\\-");
  return /^[.']/u.test(escaped) ? `\\&${escaped}` : escaped;
}

function currentManDate(): string {
  return new Date().toLocaleDateString("en-US", { month: "short", year: "numeric" });
}

function parseBoolean(value: string, flag: string): boolean {
  if (["true", "1", "t"].includes(value.toLowerCase())) return true;
  if (["false", "0", "f"].includes(value.toLowerCase())) return false;
  throw new Error(`invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flag)} flag`);
}
