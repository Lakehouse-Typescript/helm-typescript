import { readFileSync } from "node:fs";
import path from "node:path";

export type CompletionShell = "bash" | "fish" | "powershell" | "zsh";

const quoteCommand: Readonly<Record<CompletionShell, (name: string) => string>> = {
  bash: quoteForPosixShell,
  zsh: quoteForPosixShell,
  fish: (name) => isPlainWord(name) ? name : `'${name.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`,
  powershell: (name) => `'${name.replaceAll("'", "''")}'`,
};

/** Creates the script that a shell loads to complete the command. An alias is another name that the script also completes. */
export function generateCompletionScript(shell: CompletionShell, binary = "helm-typescript", noDescriptions = false, alias?: string): string {
  const commandName = path.basename(binary);
  const template = readFileSync(new URL(`./completion-scripts/${shell}.txt`, import.meta.url), "utf8");
  let script = template.replaceAll("__HELM_BINARY__", quoteCommand[shell](commandName));
  if (noDescriptions) script = script.replaceAll(" __complete ", " __completeNoDesc ");
  if (shell === "zsh") script = script.trimEnd();

  const aliasName = alias === undefined ? commandName : path.basename(alias);
  return aliasName === commandName ? script : script + formatAlias(shell, quoteCommand[shell](aliasName));
}

function formatAlias(shell: CompletionShell, alias: string): string {
  if (shell === "zsh") return `\ncompdef _helm ${alias}\n`;
  if (shell !== "bash") return "";
  return `
if [[ $(type -t compopt) = "builtin" ]]; then
    complete -o default -F __start_helm ${alias}
else
    complete -o default -o nospace -F __start_helm ${alias}
fi
`;
}

function quoteForPosixShell(name: string): string {
  return isPlainWord(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;
}

function isPlainWord(name: string): boolean {
  return /^[A-Za-z0-9_.-]+$/u.test(name);
}
