import path from "node:path";
import { locateChart, loadLocatedChart, type ChartLocationOptions } from "../charts/chart-locator.js";
import type { HelmChart } from "../charts/chart.js";
import { assertKubeVersion } from "./cli-chart-commands.js";
import {
  commandOutput, logDebug, printOutput, printWarning,
  type CommandContext, type CommandRunners,
} from "./cli-context.js";
import { getReleaseOptions, parseDryRun, parseServerSideApply } from "./cli-release-options.js";
import { runTemplateCommand } from "./cli-template.js";
import { readInputValues, type ValueOptions } from "./cli-values.js";
import { ReleaseNotFoundError } from "../error-definitions.js";
import { withErrorPrefix } from "../compat/go-errors.js";
import { parseGoBoolean } from "../compat/go-parse.js";
import { quoteGoString } from "../compat/go-quote.js";
import type { HelmPostRenderer } from "../plugins/plugin-runtime.js";
import { installChart } from "../releases/release-install.js";
import type { HelmStoredRelease } from "../releases/release-record.js";
import { runWithReleaseSignals } from "../releases/release-signals.js";
import { KubernetesReleaseStorage, type ReleaseStorage } from "../releases/release-storage.js";
import { renderNameTemplateAsync } from "../templates/render.js";
import { checkTlsFiles } from "../network/tls-options.js";
import type { Values } from "../yaml.js";

/* The commands that turn a chart into a release. */

const templateReleaseName = "release-name";

export const installCommands: CommandRunners<"install" | "template" | "upgrade"> = {
  async install({ options, positionals, context }) {
    const { dryRun: dryRunFlag, ...installOptions } = options;
    const postRenderer = await createPostRenderer(options);
    const dryRun = parseDryRun(dryRunFlag);
    const result = await withErrorPrefix("INSTALLATION FAILED", async () => {
      const { releaseName, chartReference } = await parseNameAndChart(positionals, options);
      const { chart, values } = await loadChartAndValues(chartReference, options, context);
      return runWithReleaseSignals((signal) => installChart(chart, {
        ...withoutNameOptions(installOptions),
        ...getReleaseOptions(context),
        ...postRenderer,
        signal, dryRun, values, releaseName, chartReference,
      }), () => printCancellation(positionals));
    });
    printOutput(result.output);
  },

  async template({ options, positionals, context }) {
    const { kubeVersion, dryRun: dryRunFlag, ...templateOptions } = options;
    const postRenderer = await createPostRenderer(options);
    if (kubeVersion) assertKubeVersion(kubeVersion);
    const dryRun = parseTemplateDryRun(dryRunFlag);
    const { releaseName, chartReference } = await parseNameAndChart(positionals, options, templateReleaseName);
    const { chart, values } = await loadChartAndValues(chartReference, options, context, { onMessage: printWarning });
    process.exitCode = await runTemplateCommand(chart, {
      ...withoutNameOptions(templateOptions),
      ...getReleaseOptions(context),
      ...postRenderer,
      ...(kubeVersion ? { kubeVersion } : {}),
      releaseName, values,
      dryRun: options.validate ? "server" : dryRun,
    });
  },

  async upgrade({ options, positionals, context }) {
    const [releaseName = "", chartReference = ""] = positionals;
    const { dryRun: dryRunFlag, serverSideApply, install: installIfMissing = false, ...upgradeOptions } = options;
    const postRenderer = await createPostRenderer(options);
    await checkTlsFiles(options);
    const sharedOptions = {
      ...upgradeOptions,
      ...getReleaseOptions(context),
      ...postRenderer,
      dryRun: parseDryRun(dryRunFlag),
      releaseName,
    };
    const storage = new KubernetesReleaseStorage();
    const latest = installIfMissing ? await findLatestRelease(releaseName, context, storage) : undefined;

    if (installIfMissing && (latest === undefined || latest.status === "uninstalled")) {
      if ((options.output ?? "table") === "table") printOutput(`Release ${quoteGoString(releaseName)} does not exist. Installing it now.\n`);
      const { chart, values } = await loadChartAndValues(chartReference, options, context);
      const result = await runWithReleaseSignals((signal) => installChart(chart, {
        ...sharedOptions,
        signal, values,
        replace: latest !== undefined,
        serverSideApply: serverSideApply !== "false",
      }, storage), () => printCancellation(positionals));
      printOutput(result.output);
      return;
    }

    const { chart, values } = await loadChartAndValues(chartReference, options, context, { isUpgrade: true });
    const { upgradeRelease } = await import("../releases/release-upgrade.js");
    const result = await withErrorPrefix("UPGRADE FAILED", () => runWithReleaseSignals((signal) => upgradeRelease(chart, {
      ...sharedOptions,
      signal, values,
      serverSideApply: parseServerSideApply(serverSideApply),
    }, storage), () => printCancellation(positionals)));
    printOutput(result.output);
  },
};

/** Like Helm, this names the first argument, which is the chart when Helm generates the release name. */
function printCancellation([firstArgument = ""]: readonly string[]): void {
  printOutput(`Release ${firstArgument} has been cancelled.\n`);
}

async function findLatestRelease(releaseName: string, context: CommandContext, storage: ReleaseStorage): Promise<HelmStoredRelease | undefined> {
  const [{ checkKubernetesClusterReachability }, { assertReleaseName }, { getRelease }] =
    await Promise.all([import("../releases/release-session.js"), import("../releases/release-names.js"), import("../releases/release-get.js")]);
  const options = getReleaseOptions(context);
  await checkKubernetesClusterReachability(options);
  assertReleaseName(releaseName);
  try {
    return await getRelease({ ...options, releaseName }, storage);
  } catch (error) {
    if (error instanceof ReleaseNotFoundError) return undefined;
    throw error;
  }
}

interface LoadChartSettings {
  readonly isUpgrade?: boolean;
  readonly onMessage?: (message: string) => void;
}

async function loadChartAndValues(
  chartReference: string,
  options: ValueOptions & Omit<ChartLocationOptions, "chartPath">,
  { debug }: CommandContext,
  { isUpgrade = false, onMessage = printOutput }: LoadChartSettings = {},
): Promise<{ readonly chart: HelmChart; readonly values: Values }> {
  const { version = "", devel = false } = options;
  if (debug && !isUpgrade) logDebug("Original chart version", [["version", version]]);
  if (debug && version === "" && devel) logDebug("setting version to >0.0.0-0");
  const location = { ...options, ...commandOutput, chartPath: chartReference };
  const chartPath = await locateChart({ ...location, onMessage });
  if (debug && !isUpgrade) logDebug("Chart path", [["path", chartPath]]);
  const values = await readInputValues(options);
  return { values, chart: await loadLocatedChart(chartPath, location, isUpgrade) };
}
interface NameOptions {
  readonly generateName?: boolean;
  readonly nameTemplate?: string;
}

/** Reads "[NAME] CHART". The name can also come from a flag, or from the command itself. */
async function parseNameAndChart(
  positionals: readonly string[],
  { generateName = false, nameTemplate = "" }: NameOptions,
  presetName?: string,
): Promise<{ readonly releaseName: string; readonly chartReference: string }> {
  const [first = "", second, ...unexpected] = positionals;
  if (unexpected.length > 0) throw new Error(`expected at most two arguments, unexpected arguments: ${unexpected.join(", ")}`);
  if (second !== undefined) {
    if (generateName) throw new Error("cannot set --generate-name and also specify a name");
    if (nameTemplate !== "") throw new Error("cannot set --name-template and also specify a name");
    return { releaseName: first, chartReference: second };
  }
  if (nameTemplate !== "") return { releaseName: await renderNameTemplateAsync(nameTemplate), chartReference: first };
  if (presetName !== undefined) return { releaseName: presetName, chartReference: first };
  if (!generateName) throw new Error("must either provide a name or specify --generate-name");
  const baseName = path.basename(first);
  const name = baseName === "" || baseName === "." ? "chart" : baseName.split(".", 1)[0] ?? "";
  return { releaseName: `${name}-${Math.floor(Date.now() / 1000)}`, chartReference: first };
}
function withoutNameOptions<Options extends NameOptions>(options: Options): Omit<Options, keyof NameOptions> {
  const { generateName: _generateName, nameTemplate: _nameTemplate, ...remaining } = options;
  return remaining;
}

/** "helm template" never changes a cluster, so its dry run cannot be turned off. */
function parseTemplateDryRun(value = "client"): "client" | "server" {
  if (value === "none" || parseGoBoolean(value) === false) {
    throw new Error(`invalid dry-run value (${quoteGoString(value)}). Must be "server" or "client"`);
  }
  return parseDryRun(value) === "server" ? "server" : "client";
}

async function createPostRenderer(
  { postRendererPlugin = "", postRendererArgs = [] }: { readonly postRendererPlugin?: string; readonly postRendererArgs?: readonly string[] },
): Promise<{ readonly postRenderer?: HelmPostRenderer }> {
  if (postRendererPlugin === "") return {};
  const { createPostRendererPlugin } = await import("../plugins/plugin-runtime.js");
  return { postRenderer: await createPostRendererPlugin(postRendererPlugin, { args: postRendererArgs }) };
}
