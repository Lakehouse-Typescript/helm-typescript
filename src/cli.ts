#!/usr/bin/env node
import { formatToolVersion, TOOL_VERSION_INFO } from "./package-version.js";

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const args = process.argv.slice(2);
if (args.length === 1 && ["version", "--version", "-v"].includes(args[0] ?? "")) {
  process.stdout.write(formatToolVersion());
} else if (args.length === 2 && args[0] === "version" && args[1] === "--short") {
  process.stdout.write(`${TOOL_VERSION_INFO.Version}\n`);
} else if (args.length === 0 || (args.length === 1 && ["help", "--help", "-h"].includes(args[0] ?? ""))) {
  const { helpText } = await import("./cli-help.js");
  process.stdout.write(helpText());
} else if (args[0] === "help" && args.slice(1).every((argument) => /^[a-z][a-z0-9-]*$/u.test(argument))) {
  const { commandHelpText } = await import("./cli-help.js");
  process.stdout.write(commandHelpText(args[1] ?? "", args.slice(2)));
} else if (args.length >= 2 && ["--help", "-h"].includes(args.at(-1) ?? "") &&
  args.slice(0, -1).every((argument) => /^[a-z][a-z0-9-]*$/u.test(argument))) {
  const { getCommandHelpSnapshot } = await import("./command-help-snapshots.js");
  const command = args[0] ?? "";
  if (getCommandHelpSnapshot(command, []) !== undefined) {
    const { commandHelpText } = await import("./cli-help.js");
    process.stdout.write(commandHelpText(command, args.slice(1, -1)));
  } else {
    await import("./cli-main.js");
  }
} else {
  await import("./cli-main.js");
}
