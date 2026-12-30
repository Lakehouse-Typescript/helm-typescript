import { spawnSync, type StdioOptions } from "node:child_process";
import { hasErrorCode } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { isRecord } from "../record.js";

const maxOutputBytes = 1024 * 1024 * 1024;
const operatingSystem = process.platform === "win32" ? "windows" : process.platform;
const architecture = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;

interface PlatformCommand {
  readonly os: string;
  readonly arch: string;
  readonly command: string;
  readonly args: readonly string[];
}

export interface PluginProcessOptions {
  readonly environment: NodeJS.ProcessEnv;
  /** Stands in front of the error when there is no command for this computer. */
  readonly errorPrefix?: string;
  /** Whether variables such as "$HELM_PLUGIN_DIR" are replaced in the arguments. They always are in the command. */
  readonly expandsArguments?: boolean;
  readonly extraArguments?: readonly string[];
  /** Turns the command from plugin.yaml into the program to start. */
  readonly resolveCommand?: (command: string) => string;
  readonly stdio: StdioOptions;
  readonly input?: Buffer;
}

export interface PluginProcessResult {
  readonly exitCode: number;
  readonly output: Buffer;
}

/** Starts the command of a plugin that fits this computer, in the current directory. */
export function runPluginProcess(commands: unknown, options: PluginProcessOptions): PluginProcessResult {
  const { environment, errorPrefix = "", expandsArguments = true, extraArguments = [], resolveCommand = (command) => command, stdio, input } = options;
  const selected = selectPlatformCommand(readPlatformCommands(commands));
  const [program = "", ...commandArguments] = selected?.command.split(" ") ?? [];
  if (selected === undefined || program === "") throw new Error(`${errorPrefix}no plugin command is applicable`);

  const expand = (text: string): string => expandVariables(text, environment);
  const ownArguments = [...commandArguments, ...selected.args];
  const command = resolveCommand(expand(program));
  const result = spawnSync(command, [...(expandsArguments ? ownArguments.map(expand) : ownArguments), ...extraArguments], {
    env: environment,
    stdio,
    maxBuffer: maxOutputBytes,
    ...(input === undefined ? {} : { input }),
  });
  // A plugin may stop before it has read everything.
  if (result.error !== undefined && !hasErrorCode(result.error, "EPIPE")) throw describeStartFailure(command, result.error);
  return { exitCode: result.status ?? 255, output: result.stdout ?? Buffer.alloc(0) };
}

function describeStartFailure(command: string, error: NodeJS.ErrnoException): Error {
  const reason = error.code === "ENOENT" ? "no such file or directory" : error.code === "EACCES" ? "permission denied" : undefined;
  if (reason === undefined) return error;
  const message = command.includes("/") ? `fork/exec ${command}: ${reason}` : `exec: ${quoteGoString(command)}: executable file not found in $PATH`;
  return new Error(message, { cause: error });
}

function readPlatformCommands(value: unknown): PlatformCommand[] {
  if (!Array.isArray(value)) return [];
  const readText = (text: unknown): string => typeof text === "string" ? text : "";
  return value.filter(isRecord).map(({ os, arch, command, args }) => ({
    os: readText(os).toLowerCase(),
    arch: readText(arch).toLowerCase(),
    command: readText(command),
    args: Array.isArray(args) ? args.map(String) : [],
  }));
}

/** Prefers a command for this system and processor, then one for this system, then one for all systems. */
function selectPlatformCommand(commands: readonly PlatformCommand[]): PlatformCommand | undefined {
  return commands.find(({ os, arch }) => os === operatingSystem && arch === architecture)
    ?? commands.find(({ os, arch }) => os === operatingSystem && arch === "")
    ?? commands.find(({ os, arch }) => os === "" && arch === "");
}

/** Replaces "$NAME" and "${NAME}" like Go's os.Expand. Unknown variables become empty. */
export function expandVariables(text: string, variables: Readonly<Record<string, string | undefined>>): string {
  return text.replace(
    /\$(?:\{([^}]*)\}|\{|([*#$@!?\-0-9]|\w+))/gu,
    (_match, braced: string | undefined, plain: string | undefined) => variables[braced ?? plain ?? ""] ?? "",
  );
}
