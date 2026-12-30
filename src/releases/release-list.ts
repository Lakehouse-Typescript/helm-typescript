import { getColors } from "../cli/colors.js";
import type { ColorMode } from "../cli/environment.js";
import { encodeGoJson } from "../compat/encoding/go-json.js";
import { compileGoRegexp } from "../compat/go-regexp.js";
import { parseLabelSelector } from "../kubernetes/label-selector.js";
import { describeChart } from "./release-history.js";
import type { OutputFormat } from "./release-status.js";
import { KubernetesReleaseStorage, type HelmReleaseStorageOptions, type HelmStoredRelease, type ReleaseStorage } from "./release-storage.js";
import { formatReleaseTime, isZeroReleaseTime } from "./release-time.js";
import { compareUtf8 } from "../string-order.js";
import { formatTable } from "../cli/table.js";
import { stringifyYaml } from "../yaml.js";

export interface ListReleasesOptions extends HelmReleaseStorageOptions {
  readonly allNamespaces?: boolean;
  readonly byDate?: boolean;
  readonly reverse?: boolean;
  readonly uninstalled?: boolean;
  readonly superseded?: boolean;
  readonly uninstalling?: boolean;
  readonly deployed?: boolean;
  readonly failed?: boolean;
  readonly pending?: boolean;
  /** The number of releases to return. The default is 256, and 0 means all. */
  readonly max?: number;
  readonly offset?: number;
  /** A regular expression that the name of a release has to match. */
  readonly filter?: string;
  readonly short?: boolean;
  readonly noHeaders?: boolean;
  /** A layout of Go's package "time". */
  readonly timeFormat?: string;
  readonly colorMode?: ColorMode;
  readonly output?: OutputFormat;
}

export interface HelmReleaseListRow {
  readonly name: string;
  readonly namespace: string;
  readonly revision: string;
  readonly updated: string;
  readonly status: string;
  readonly chart: string;
  readonly app_version: string;
}

/** Lists the last revision of each release, or all superseded revisions when only those are asked for. */
export async function listReleases(options: ListReleasesOptions = {}, storage: ReleaseStorage = new KubernetesReleaseStorage()): Promise<readonly HelmReleaseListRow[]> {
  const { filter, selector = "", max = 256, offset = 0, reverse, timeFormat } = options;
  const expression = filter ? compileGoRegexp(filter) : undefined;
  let releases = (await storage.list(options)).filter(({ name }) => expression === undefined || expression.matcher(name).find());
  const states = getSelectedStates(options);
  if (states.size !== 1 || !states.has("superseded")) releases = getLastRevisions(releases);
  const matches = parseLabelSelector(selector);
  releases = releases.filter(({ status, labels }) => states.has(status) && matches(labels));
  releases.sort(options.byDate ? compareDates : compareNames);
  if (reverse) releases.reverse();
  const start = Math.max(0, Math.trunc(offset));
  return releases.slice(start, max > 0 ? start + Math.trunc(max) : undefined).map((release) => toRow(release, timeFormat));
}

export function formatReleaseList(rows: readonly HelmReleaseListRow[], options: Pick<ListReleasesOptions, "short" | "noHeaders" | "output" | "colorMode"> = {}): string {
  const { short = false, noHeaders = false, output = "table", colorMode } = options;
  const names = rows.map(({ name }) => name);
  if (output === "json") return `${encodeGoJson(short ? names : rows)}\n`;
  if (output === "yaml") return stringifyYaml(short ? names : rows);
  if (short) return names.map((name) => `${name}\n`).join("");
  const colors = getColors(colorMode);
  const headers = ["NAME", "NAMESPACE", "REVISION", "UPDATED", "STATUS", "CHART", "APP VERSION"].map(colors.header);
  return formatTable([
    ...(noHeaders ? [] : [headers]),
    ...rows.map(({ name, namespace, revision, updated, status, chart, app_version: appVersion }) =>
      [name, colors.namespace(namespace), revision, updated, colors.status(status), chart, appVersion]),
  ]);
}

function getSelectedStates(options: ListReleasesOptions): ReadonlySet<string> {
  const all = {
    deployed: options.deployed,
    uninstalled: options.uninstalled,
    superseded: options.superseded,
    failed: options.failed,
    uninstalling: options.uninstalling,
    "pending-install": options.pending,
    "pending-upgrade": options.pending,
    "pending-rollback": options.pending,
  };
  const selected = Object.entries(all).filter(([, isSelected]) => isSelected).map(([status]) => status);
  return new Set(selected.length === 0 ? Object.keys(all) : selected);
}

function getLastRevisions(releases: readonly HelmStoredRelease[]): HelmStoredRelease[] {
  const last = new Map<string, HelmStoredRelease>();
  for (const release of releases) {
    const key = `${release.namespace}/${release.name}`;
    if (release.revision >= (last.get(key)?.revision ?? 0)) last.set(key, release);
  }
  return [...last.values()];
}

const compareNames = (left: HelmStoredRelease, right: HelmStoredRelease): number =>
  compareUtf8(left.name, right.name) || compareUtf8(left.namespace, right.namespace) || left.revision - right.revision;
const compareDates = (left: HelmStoredRelease, right: HelmStoredRelease): number =>
  getSeconds(left.lastDeployed) - getSeconds(right.lastDeployed) || compareNames(left, right);

/** The time in whole seconds. A missing time counts as the year 1, like in Go. */
const getSeconds = (time: string | undefined): number => Math.floor(Date.parse(time || "0001-01-01T00:00:00Z") / 1000) || 0;

function toRow(release: HelmStoredRelease, timeFormat: string | undefined): HelmReleaseListRow {
  const { name, namespace, revision, lastDeployed, status } = release;
  return {
    name,
    namespace,
    revision: String(revision),
    updated: isZeroReleaseTime(lastDeployed) ? "-" : formatReleaseTime(lastDeployed, timeFormat),
    status,
    ...describeChart(release),
  };
}
