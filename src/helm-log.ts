import { quoteGoString } from "./compat/go-quote.js";
import { isGoUnicode17Printable } from "./compat/go-unicode.js";

export type HelmLogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";
export type HelmLogAttribute = readonly [name: string, value: string | number | boolean];

/** Formats one line the way Helm's logger (Go's slog text handler without a timestamp) prints it. */
export function formatHelmLog(level: HelmLogLevel, message: string, attributes: readonly HelmLogAttribute[] = []): string {
  const fields = attributes.map(([name, value]) => ` ${formatLogText(name)}=${typeof value === "string" ? formatLogText(value) : String(value)}`);
  return `level=${level} msg=${formatLogText(message)}${fields.join("")}\n`;
}

function formatLogText(value: string): string {
  return needsQuoting(value) ? quoteGoString(value) : value;
}

function needsQuoting(value: string): boolean {
  if (value === "") return true;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x80) {
      if (code <= 0x20 || code === 0x7f || character === '"' || character === "=") return true;
    } else if (code === 0xfffd || !isGoUnicode17Printable(character)) return true;
  }
  return false;
}

export interface HelmLogOptions {
  /** Receives notes, warnings and errors, as whole lines. They go to the standard error output by default. */
  readonly onWarning?: (line: string) => void;
  /** Receives messages about single steps, as whole lines. They are dropped by default. */
  readonly onDebug?: (line: string) => void;
}

/** Writes log lines for a caller that may not want all of them. */
export class HelmLog {
  constructor(private readonly options: HelmLogOptions = {}) {}

  debug(message: string, ...attributes: HelmLogAttribute[]): void {
    this.options.onDebug?.(formatHelmLog("DEBUG", message, attributes));
  }

  info(message: string, ...attributes: HelmLogAttribute[]): void {
    this.report(formatHelmLog("INFO", message, attributes));
  }

  warn(message: string, ...attributes: HelmLogAttribute[]): void {
    this.report(formatHelmLog("WARN", message, attributes));
  }

  error(message: string, ...attributes: HelmLogAttribute[]): void {
    this.report(formatHelmLog("ERROR", message, attributes));
  }

  private report(line: string): void {
    if (this.options.onWarning === undefined) process.stderr.write(line);
    else this.options.onWarning(line);
  }
}
