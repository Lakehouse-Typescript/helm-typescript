#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { formatToolVersion, TOOL_VERSION_INFO } from "./package-version.js";

// Reuses compiled code between runs. Node ignores the call when the cache directory is not writable.
enableCompileCache();

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const args = process.argv.slice(2);
if (args.length === 1 && ["version", "--version", "-v"].includes(args[0] ?? "")) {
  process.stdout.write(formatToolVersion());
} else if (args.length === 2 && args[0] === "version" && args[1] === "--short") {
  process.stdout.write(`${TOOL_VERSION_INFO.Version}\n`);
} else {
  const { runCli } = await import("./cli/cli-main.js");
  await runCli(args);
}
