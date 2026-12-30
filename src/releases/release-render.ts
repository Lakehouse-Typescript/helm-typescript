import { errorMessage } from "../compat/go-errors.js";
import type { PreparedChart } from "../charts/chart-values.js";
import { bytesToGoString, trimGoSpace } from "../compat/go-string.js";
import { formatManifest, sortManifests, type RenderedHook } from "../templates/manifests.js";
import type { HelmPostRenderer } from "../plugins/plugin-runtime.js";
import { mergeFiles, splitFiles } from "../templates/post-render-files.js";
import { getChartCrds, getRenderedChartNotes, renderPreparedChart, type AsyncRenderOptions } from "../templates/render.js";

/*
 * Turns a chart into the manifest, hooks and notes of a release, like renderResources in Helm's
 * pkg/action/action.go. "template", "install" and "upgrade" all go through here.
 */

/**
 * How hooks reach a post-renderer: in one stream with everything else, in a stream of their own, or
 * not at all.
 */
export type HelmPostRenderStrategy = "combined" | "separate" | "nohooks";

export interface RenderReleaseOptions extends AsyncRenderOptions {
  readonly postRenderer?: HelmPostRenderer;
  readonly postRenderStrategy?: HelmPostRenderStrategy;
  readonly hideSecret?: boolean;
  readonly renderSubchartNotes?: boolean;
}

export interface RenderedReleaseDocument {
  readonly source: string;
  readonly content: string;
  readonly crd: boolean;
}

export interface RenderedRelease {
  readonly manifest: string;
  /** The parts of the manifest, in order. */
  readonly documents: readonly RenderedReleaseDocument[];
  readonly hooks: readonly RenderedHook[];
  readonly notes: string;
}

/** Rendering worked, but the result is not valid. The text helps to find the mistake. @internal */
export class InvalidManifestError extends Error {
  constructor(message: string, readonly manifest: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidManifestError";
  }
}

const hiddenSecret = "# HIDDEN: The Secret output has been suppressed";

export async function renderRelease(prepared: PreparedChart, options: RenderReleaseOptions = {}): Promise<RenderedRelease> {
  const { includeCrds = false, ...renderOptions } = options;
  const rendered = await renderPreparedChart(prepared, renderOptions);
  const notes = getRenderedChartNotes(rendered, prepared.chart.metadata.name, options.renderSubchartNotes);
  let files = new Map([...rendered].filter(([source]) => !source.endsWith("NOTES.txt")));
  if (options.postRenderer) files = await postRender(files, options.postRenderer, options);

  const { hooks: renderedHooks, manifests } = sortRenderedFiles(files, options);
  const hooks = renderedHooks.map((hook) => ({ ...hook, last_run: { phase: "" } }));
  const documents: RenderedReleaseDocument[] = [];
  if (includeCrds) {
    for (const { source, content } of getChartCrds(prepared.chart)) documents.push({ source, content, crd: true });
  }
  for (const { source, content, head } of manifests) {
    const hidden = options.hideSecret && head.kind === "Secret" && head.apiVersion === "v1";
    documents.push({ source, content: hidden ? hiddenSecret : content, crd: false });
  }
  return {
    manifest: documents.map(({ source, content }) => formatManifest(source, content)).join(""),
    documents,
    // Helm itself prints the Secrets among the hooks, which defeats the purpose of hiding them.
    hooks: options.hideSecret ? hooks.map((hook) => hook.kind === "Secret" ? { ...hook, manifest: hiddenSecret } : hook) : hooks,
    notes,
  };
}

function sortRenderedFiles(files: ReadonlyMap<string, string>, options: RenderReleaseOptions): ReturnType<typeof sortManifests> {
  try {
    return sortManifests(files, options);
  } catch (error) {
    const manifest = [...files].filter(([, content]) => trimGoSpace(content) !== "")
      .map(([source, content]) => formatManifest(source, content)).join("");
    throw new InvalidManifestError(errorMessage(error), manifest, { cause: error });
  }
}

async function postRender(
  files: ReadonlyMap<string, string>,
  postRenderer: HelmPostRenderer,
  options: RenderReleaseOptions,
): Promise<Map<string, string>> {
  const strategy = options.postRenderStrategy ?? "combined";
  if (strategy === "combined") {
    const merged = merge(files, "manifests");
    return split(await runPostRenderer(postRenderer, merged, "files"));
  }
  if (strategy !== "separate" && strategy !== "nohooks") throw new Error(`unknown post-render strategy: '${String(strategy)}'`);

  const { hooks, manifests } = sortRenderedFiles(files, options);
  const hookFiles = new Map<string, string>();
  for (const hook of hooks) appendDocument(hookFiles, hook.path, hook.manifest);
  const manifestFiles = new Map<string, string>();
  for (const manifest of manifests) appendDocument(manifestFiles, manifest.source, manifest.content);

  const result = new Map<string, string>();
  for (const [group, groupFiles] of [["hooks", hookFiles], ["manifests", manifestFiles]] as const) {
    if (groupFiles.size === 0) continue;
    const output = group === "hooks" && strategy === "nohooks"
      ? groupFiles
      : split(await runPostRenderer(postRenderer, merge(groupFiles, group), group), group);
    for (const [source, content] of output) appendDocument(result, source, content);
  }
  return result;
}

function merge(files: ReadonlyMap<string, string>, group: string): string {
  try {
    return mergeFiles(files);
  } catch (error) {
    throw new Error(`error merging ${group}: ${errorMessage(error)}`, { cause: error });
  }
}

function split(output: string, group = ""): Map<string, string> {
  try {
    return splitFiles(output, group);
  } catch (error) {
    throw new Error(`error while parsing post rendered output${group === "" ? "" : ` for ${group}`}: ${errorMessage(error)}`, { cause: error });
  }
}

async function runPostRenderer(postRenderer: HelmPostRenderer, manifest: string, group: string): Promise<string> {
  try {
    return bytesToGoString(await postRenderer.run(Buffer.from(manifest, "utf8")));
  } catch (error) {
    throw new Error(`error while running post render on ${group}: ${errorMessage(error)}`, { cause: error });
  }
}

function appendDocument(files: Map<string, string>, source: string, content: string): void {
  const existing = files.get(source);
  files.set(source, existing === undefined ? content : `${existing}\n---\n${content}`);
}
