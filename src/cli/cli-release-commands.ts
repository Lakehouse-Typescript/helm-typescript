import { printOutput, type CommandInput, type CommandRunners } from "./cli-context.js";
import { getReleaseOptions, parseDryRun, parseServerSideApply } from "./cli-release-options.js";
import { ReleaseTestError } from "../error-definitions.js";
import { withErrorPrefix } from "../compat/go-errors.js";
import { parseGoDecimalInteger } from "../compat/go-parse.js";
import {
  formatReleaseAll, formatReleaseHooks, formatReleaseManifest, formatReleaseMetadata, formatReleaseNotes, formatReleaseValues,
  getRelease, getReleaseMetadata, getReleaseValues,
} from "../releases/release-get.js";
import type { HelmStoredRelease } from "../releases/release-record.js";
import { checkKubernetesClusterReachability } from "../releases/release-session.js";
import { runWithReleaseSignals } from "../releases/release-signals.js";

/* The commands that show or change releases, except for those that start from a chart. */

type GetCommand = "get all" | "get hooks" | "get manifest" | "get metadata" | "get notes" | "get values";

const cascadeModes = ["background", "foreground", "orphan"] as const;

export const releaseCommands: CommandRunners<GetCommand | "history" | "list" | "rollback" | "status" | "test" | "uninstall"> = {
  async "get all"(input) {
    const release = await loadRelease(input);
    const { template } = input.options;
    printOutput(template
      ? (await import("../releases/release-template.js")).formatReleaseAllTemplate(release, template)
      : formatReleaseAll(release, input.context.colorMode));
  },
  async "get hooks"(input) {
    printOutput(formatReleaseHooks(await loadRelease(input)));
  },
  async "get manifest"(input) {
    printOutput(formatReleaseManifest(await loadRelease(input)));
  },
  async "get metadata"(input) {
    printOutput(formatReleaseMetadata(getReleaseMetadata(await loadRelease(input)), input.options.output));
  },
  async "get notes"(input) {
    printOutput(formatReleaseNotes(await loadRelease(input)));
  },
  async "get values"(input) {
    const release = await loadRelease(input);
    printOutput(formatReleaseValues(getReleaseValues(release, input.options.allValues), input.options));
  },

  async history({ options, positionals: [releaseName = ""], context }) {
    const { formatReleaseHistory, listReleaseHistory } = await import("../releases/release-history.js");
    const historyOptions = { ...options, ...getReleaseOptions(context), releaseName };
    await checkKubernetesClusterReachability(historyOptions);
    printOutput(formatReleaseHistory(await listReleaseHistory(historyOptions), options));
  },

  async list({ options, context }) {
    const { formatReleaseList, listReleases } = await import("../releases/release-list.js");
    const listOptions = { ...options, ...getReleaseOptions(context) };
    await checkKubernetesClusterReachability(listOptions);
    printOutput(formatReleaseList(await listReleases(listOptions), listOptions));
  },

  async rollback({ options, positionals: [releaseName = "", revisionText], context }) {
    const { dryRun: dryRunFlag, serverSideApply, ...rollbackOptions } = options;
    const revision = revisionText === undefined
      ? 0
      : await withErrorPrefix("could not convert revision to a number", () => Number(parseGoDecimalInteger(revisionText)));
    const { rollbackRelease } = await import("../releases/release-rollback.js");
    const dryRun = parseDryRun(dryRunFlag);
    const result = await runWithReleaseSignals((signal) => rollbackRelease({
      ...rollbackOptions,
      ...getReleaseOptions(context),
      signal, dryRun, releaseName, revision,
      serverSideApply: parseServerSideApply(serverSideApply),
    }));
    printOutput(result.output);
  },

  async status({ options, positionals: [releaseName = ""], context }) {
    const { formatReleaseStatus, getReleaseStatus } = await import("../releases/release-status.js");
    const { release, resources } = await getReleaseStatus({ ...options, ...getReleaseOptions(context), releaseName });
    printOutput(formatReleaseStatus(release, resources, options.output, context.colorMode));
  },

  async test({ options: { filters = [], ...testOptions }, positionals: [releaseName = ""], context }) {
    const { runReleaseTests } = await import("../releases/release-testing.js");
    const excludePrefix = /^!\s?name=/u;
    try {
      const { output } = await runReleaseTests({
        ...testOptions,
        ...getReleaseOptions(context),
        releaseName,
        includeHookNames: filters.filter((filter) => filter.startsWith("name=")).map((filter) => filter.slice("name=".length)),
        excludeHookNames: filters.filter((filter) => excludePrefix.test(filter)).map((filter) => filter.replace(excludePrefix, "")),
      });
      printOutput(output);
    } catch (error) {
      if (error instanceof Error && error.cause instanceof ReleaseTestError) printOutput(error.cause.output);
      throw error;
    }
  },

  async uninstall({ options, positionals, context }) {
    const { cascade: cascadeFlag = "background", ...uninstallOptions } = options;
    const cascade = cascadeModes.find((mode) => mode === cascadeFlag);
    if (cascade === undefined) {
      throw new Error(`invalid cascade value (${cascadeFlag}). Must be "background", "foreground", or "orphan"`);
    }
    const { uninstallRelease } = await import("../releases/release-uninstall.js");
    for (const releaseName of positionals) {
      const { output } = await uninstallRelease({ ...uninstallOptions, ...getReleaseOptions(context), cascade, releaseName });
      printOutput(output);
    }
  },
};

async function loadRelease({ options, positionals: [releaseName = ""], context }: CommandInput<GetCommand>): Promise<HelmStoredRelease> {
  const releaseOptions = { ...options, ...getReleaseOptions(context), releaseName };
  await checkKubernetesClusterReachability(releaseOptions);
  return getRelease(releaseOptions);
}
