import type { CommandOptions, RunnableCommandPath } from "./cli-commands.js";
import type { ColorMode } from "./environment.js";
import { goStringToBytes, hasInvalidBytes } from "../compat/go-string.js";
import { formatHelmLog, type HelmLogAttribute } from "../helm-log.js";

/** What the global flags say. The other global flags reach the commands through environment variables. */
export interface CommandContext {
  readonly debug: boolean;
  readonly colorMode: ColorMode;
  /** Values that environment variables cannot express. */
  readonly connection: {
    readonly kubeConfig?: string;
    readonly kubeAsGroups?: readonly string[];
  };
}

export interface CommandInput<Path extends RunnableCommandPath> {
  readonly options: CommandOptions<Path>;
  readonly positionals: readonly string[];
  readonly context: CommandContext;
}

export type CommandRunners<Paths extends RunnableCommandPath> = {
  readonly [Path in Paths]: (input: CommandInput<Path>) => Promise<void>;
};

export function printOutput(text: string | Buffer): void {
  process.stdout.write(typeof text === "string" && hasInvalidBytes(text) ? goStringToBytes(text) : text);
}

export function printWarning(text: string): void {
  process.stderr.write(text);
}

export function logWarning(message: string, attributes: readonly HelmLogAttribute[] = []): void {
  printWarning(formatHelmLog("WARN", message, attributes));
}

export function logError(message: string, attributes: readonly HelmLogAttribute[] = []): void {
  printWarning(formatHelmLog("ERROR", message, attributes));
}

export function logDebug(message: string, attributes: readonly HelmLogAttribute[] = []): void {
  printWarning(formatHelmLog("DEBUG", message, attributes));
}

/** Prints what a command reports while it runs. */
export const commandOutput = { onMessage: printOutput, onWarning: printWarning };
