import { unsetDryRun } from "./cli-commands.js";
import { logWarning, printWarning, type CommandContext } from "./cli-context.js";
import type { ColorMode } from "./environment.js";
import { parseGoBoolean } from "../compat/go-parse.js";
import { quoteGoString } from "../compat/go-quote.js";
import type { HelmDryRun, ServerSideApplySetting } from "../releases/release-plan.js";

/* Options that the commands for releases have in common. */

/** Where the library finds the cluster, and where its messages go. */
export function getReleaseOptions({ connection, colorMode, debug }: CommandContext) {
  const output = { colorMode, onWarning: printWarning, onHookLog: printWarning, showDetails: debug } satisfies Readonly<Record<string, unknown>> & { readonly colorMode: ColorMode };
  return { ...connection, ...output, ...(debug ? { onDebug: printWarning } : {}) };
}

/** Reads the value of --dry-run, which used to be a boolean flag. */
export function parseDryRun(value = "none"): HelmDryRun {
  if (value === unsetDryRun) {
    logWarning("--dry-run is deprecated and should be replaced with '--dry-run=client'");
    return "client";
  }
  if (value === "none" || value === "client" || value === "server") return value;
  const isEnabled = parseGoBoolean(value);
  if (isEnabled === undefined) throw new Error(`invalid dry-run value (${quoteGoString(value)}). Must be "none", "server", or "client"`);
  const mode = isEnabled ? "client" : "none";
  logWarning(`boolean '--dry-run=${value}' flag is deprecated and must be replaced with '--dry-run=${mode}'`);
  return mode;
}

export function parseServerSideApply(value = "auto"): ServerSideApplySetting {
  if (value === "auto") return value;
  if (value === "true" || value === "false") return value === "true";
  throw new Error(`invalid/unknown release server-side apply method: ${value}`);
}
