import path from "node:path";
import { assertCompleteChart, assertInstallableType, warnIfDeprecated } from "../charts/chart-checks.js";
import type { HelmChart } from "../charts/chart.js";
import { printOutput } from "./cli-context.js";
import { errorMessage } from "../compat/go-errors.js";
import { locateResources, planInstall, type PlanInstallOptions } from "../releases/release-install.js";
import { InvalidManifestError, renderRelease, type RenderedRelease } from "../releases/release-render.js";
import { ReleaseSession } from "../releases/release-session.js";
import { KubernetesReleaseStorage } from "../releases/release-storage.js";
import { formatTemplateOutput, isTestHook, pathExists, selectManifests, writeRenderedFile } from "../templates/render.js";

export interface TemplateCommandOptions extends PlanInstallOptions {
  readonly includeCrds?: boolean;
  readonly skipTests?: boolean;
  /** Patterns of the templates to show. Without any, all of them are shown. */
  readonly showOnly?: readonly string[];
  readonly outputDir?: string;
  /** Puts the files into a directory with the name of the release. */
  readonly useReleaseName?: boolean;
}

const debugHint = "\n\nUse --debug flag to render out invalid YAML";

/** Runs "helm template" for a loaded chart and returns the exit code. */
export async function runTemplateCommand(chart: HelmChart, options: TemplateCommandOptions): Promise<number> {
  const { releaseName, showOnly = [], outputDir = "", includeCrds = false } = options;
  const session = new ReleaseSession(options, new KubernetesReleaseStorage());
  assertInstallableType(chart);
  warnIfDeprecated(chart, session.log);
  assertCompleteChart(chart);
  const { prepared, settings } = await planInstall(session, chart, options);

  let release: RenderedRelease;
  try {
    release = await renderRelease(prepared, { ...settings, includeCrds });
  } catch (error) {
    if (!options.showDetails) throw new Error(`${errorMessage(error)}${debugHint}`, { cause: error });
    const output = formatTemplateOutput(error instanceof InvalidManifestError ? error.manifest : "", []);
    // A chart that cannot be rendered has no documents to choose from.
    printOutput(showOnly.length === 0 ? output : selectManifests(output, showOnly).output);
    process.stderr.write(`Error: ${errorMessage(error)}\n`);
    return 1;
  }

  const releaseDirectory = options.useReleaseName ? releaseName : "";
  if (outputDir !== "") {
    const written = new Set<string>();
    for (const { source, content, crd } of release.documents) {
      // Helm leaves the release name out of the path of a CRD.
      await writeDocument(outputDir, crd ? "" : releaseDirectory, source, content, written.has(source));
      written.add(source);
    }
  }
  if (options.dryRun === "server") await locateResources(session, release.manifest, options);

  const hooks = options.disableHooks ? [] : release.hooks.filter((hook) => !(options.skipTests && isTestHook(hook)));
  let output: string;
  if (outputDir === "") output = formatTemplateOutput(release.manifest, hooks);
  else {
    for (const hook of hooks) {
      const exists = await pathExists(path.join(outputDir, releaseDirectory, hook.path));
      await writeDocument(outputDir, releaseDirectory, hook.path, hook.manifest, exists);
    }
    output = "\n";
  }
  if (showOnly.length > 0) {
    const selection = selectManifests(output, showOnly);
    if (selection.missingPattern !== undefined) throw new Error(`could not find template ${selection.missingPattern} in chart`);
    output = selection.output;
  }
  printOutput(output);
  return 0;
}

async function writeDocument(outputDir: string, directory: string, source: string, content: string, append: boolean): Promise<void> {
  printOutput(`wrote ${await writeRenderedFile({ outputDir, directory, source, content, append })}\n`);
}
