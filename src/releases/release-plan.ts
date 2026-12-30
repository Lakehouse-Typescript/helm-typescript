import type { HelmChart } from "../charts/chart.js";
import { coalesceValues, type PreparedChart } from "../charts/chart-values.js";
import { getHelmEnvironment } from "../cli/environment.js";
import { errorMessage } from "../compat/go-errors.js";
import type { HelmPostRenderer } from "../plugins/plugin-runtime.js";
import { toStoredChart } from "./release-chart.js";
import type { HookSettings } from "./release-hooks.js";
import { createLookup } from "./release-lookup.js";
import { withChartFields, type HelmStoredRelease } from "./release-record.js";
import type { ActiveRelease } from "./release-records.js";
import type { HelmPostRenderStrategy, RenderedRelease, RenderReleaseOptions } from "./release-render.js";
import { defaultTimeout, resolveHelmWaitStrategy, type ClusterSession, type HelmWaitSetting } from "./release-session.js";
import type { HelmReleaseStorageOptions } from "./release-storage.js";
import { validateChartSchemas } from "../schema/schema.js";
import type { Values } from "../yaml.js";

/* What installing and upgrading have in common: how a chart becomes a new revision of a release. */

export type HelmDryRun = "none" | "client" | "server";

/** How a chart is rendered. */
export interface ReleaseRenderingOptions extends HelmReleaseStorageOptions {
  readonly skipSchemaValidation?: boolean;
  /** Lets the template function `getHostByName` ask the network. */
  readonly enableDNS?: boolean;
  /** Leaves Secrets out of the output of a dry run. */
  readonly hideSecret?: boolean;
  /** Adds the notes of subcharts to those of the chart. */
  readonly renderSubchartNotes?: boolean;
  readonly postRenderer?: HelmPostRenderer;
  readonly postRenderStrategy?: HelmPostRenderStrategy;
}

/** How the objects of a release are changed, and how Helm waits for them. */
export interface ReleaseChangeOptions extends HelmReleaseStorageOptions {
  readonly disableHooks?: boolean;
  /** Replaces objects as a whole. This is not possible with server-side apply. */
  readonly forceReplace?: boolean;
  /** Takes over fields that belong to other programs. This needs server-side apply. */
  readonly forceConflicts?: boolean;
  readonly wait?: HelmWaitSetting;
  /** Also waits until jobs have finished. */
  readonly waitForJobs?: boolean;
  /** The limit for each hook, and for waiting. The default is five minutes. */
  readonly timeoutMs?: number;
}

/** What templates see as `.Release`. */
export type ReleasePlace = Required<Pick<RenderReleaseOptions, "name" | "namespace" | "revision" | "isUpgrade">>;
/** What templates can find out about the cluster. */
export type ClusterFacts = Pick<RenderReleaseOptions, "kubeVersion" | "apiVersions" | "serverApiVersions" | "lookup">;

export interface RenderingPlan {
  readonly prepared: PreparedChart;
  readonly settings: RenderReleaseOptions;
}

export async function readClusterFacts(session: ClusterSession): Promise<ClusterFacts> {
  const { kubeVersion, apiVersions } = await session.getCapabilities();
  return { kubeVersion, ...(apiVersions === undefined ? {} : { serverApiVersions: apiVersions }), lookup: createLookup(session.objects, session.log) };
}

/** Combines the values for a chart whose dependencies are processed already, and checks them. */
export function planRendering(chart: HelmChart, values: Values, place: ReleasePlace, facts: ClusterFacts, options: ReleaseRenderingOptions): RenderingPlan {
  const {
    skipSchemaValidation = false, enableDNS = false, hideSecret = false, renderSubchartNotes = false, postRenderStrategy = "combined",
    postRenderer, onWarning, onDebug,
  } = options;
  const logging = { ...(onWarning === undefined ? {} : { onWarning }), ...(onDebug === undefined ? {} : { onDebug }) };
  const prepared = { chart, values: coalesceValues(chart, values, logging) };
  const problem = skipSchemaValidation ? undefined : validateChartSchemas(chart, prepared.values, logging);
  if (problem !== undefined) throw new Error(problem);
  return {
    prepared,
    settings: {
      ...place, ...facts, ...logging,
      isInstall: !place.isUpgrade,
      enableDNS, hideSecret, renderSubchartNotes, postRenderStrategy,
      ...(postRenderer === undefined ? {} : { postRenderer }),
    },
  };
}

/** Puts a new revision of a release together. */
export function createRevision(
  chart: HelmChart,
  { manifest, hooks, notes }: RenderedRelease,
  fields: Omit<HelmStoredRelease, "chart" | "manifest" | "hooks" | "notes">,
): ActiveRelease {
  return withChartFields({ ...fields, manifest, hooks, ...(notes === "" ? {} : { notes }) }, toStoredChart(chart));
}

export type ServerSideApplySetting = boolean | "auto";

/** Decides who works out the changes. With "auto", a release stays with the way that it was made. */
export function resolveServerSideApply(setting: ServerSideApplySetting = "auto", previousMethod = ""): boolean {
  if (setting === "auto") return previousMethod === "ssa";
  if (typeof setting === "boolean") return setting;
  throw new Error(`invalid/unknown release server-side apply method: ${String(setting)}`);
}

export const getApplyMethod = (isServerSide: boolean): string => isServerSide ? "ssa" : "csa";

export function getHookSettings({ wait, timeoutMs = defaultTimeout }: ReleaseChangeOptions, isServerSide: boolean, rollbackOnFailure = false): HookSettings {
  return { waitStrategy: resolveHelmWaitStrategy(wait, rollbackOnFailure), timeoutMs, isServerSide };
}

/** Returns the reason why an action failed. When the caller has cancelled it, this is the reason that the caller gave. */
export function getFailure({ options: { signal } }: ClusterSession, error: unknown): { readonly cause: unknown; readonly problem: string } {
  const cause: unknown = signal?.aborted ? signal.reason : error;
  return { cause, problem: errorMessage(cause) };
}

/** Returns how many revisions of a release are kept. Zero means all. */
export function getHistoryMaximum(options: HelmReleaseStorageOptions & { readonly historyMax?: number }): number {
  const maximum = options.historyMax ?? Number(getHelmEnvironment(options).HELM_MAX_HISTORY ?? "10");
  if (!Number.isSafeInteger(maximum) || maximum < 0) throw new Error("history maximum must be a non-negative integer");
  return maximum;
}
