import { encodeGoJson } from "../compat/encoding/go-json.js";
import { HelmLog } from "../helm-log.js";
import { assertReleaseName } from "./release-names.js";
import { ReleaseReader } from "./release-records.js";
import type { OutputFormat } from "./release-status.js";
import { KubernetesReleaseStorage, type HelmReleaseStorageOptions, type HelmStoredRelease, type ReleaseStorage } from "./release-storage.js";
import { ansiTime, formatReleaseTime, isZeroReleaseTime } from "./release-time.js";
import { formatTable } from "../cli/table.js";
import { stringifyYaml } from "../yaml.js";

export interface ReleaseHistoryOptions extends Omit<HelmReleaseStorageOptions, "allNamespaces" | "selector"> {
  readonly releaseName: string;
  /** The number of revisions to show. The default is 256. */
  readonly max?: number;
  readonly showRollbackRevision?: boolean;
  readonly output?: OutputFormat;
}

export interface HelmReleaseHistoryRow {
  readonly revision: number;
  readonly updated?: string;
  readonly status: string;
  readonly chart: string;
  readonly app_version: string;
  readonly rollback_revision?: number;
  readonly description: string;
}

/** Returns the newest revisions of a release, the oldest of them first. */
export async function listReleaseHistory(options: ReleaseHistoryOptions, storage: ReleaseStorage = new KubernetesReleaseStorage()): Promise<readonly HelmReleaseHistoryRow[]> {
  const { releaseName, max = 256 } = options;
  assertReleaseName(releaseName);
  const log = new HelmLog(options);
  log.debug("getting history for release", ["release", releaseName]);
  const history = await new ReleaseReader(storage, options, log).getHistory(releaseName);
  return max > 0 ? history.slice(-Math.trunc(max)).map(toHistoryRow) : [];
}

export function formatReleaseHistory(rows: readonly HelmReleaseHistoryRow[], options: Pick<ReleaseHistoryOptions, "output" | "showRollbackRevision"> = {}): string {
  const { output, showRollbackRevision = false } = options;
  if (output === "json") return `${encodeGoJson(rows)}\n`;
  if (output === "yaml") return stringifyYaml(rows);
  return formatTable([
    ["REVISION", "UPDATED", "STATUS", "CHART", "APP VERSION", ...(showRollbackRevision ? ["ROLLBACK"] : []), "DESCRIPTION"],
    ...rows.map(({ revision, updated, status, chart, app_version: appVersion, rollback_revision: source = 0, description }) => [
      String(revision), formatReleaseTime(updated, ansiTime), status, chart, appVersion,
      ...(showRollbackRevision ? [source > 0 ? String(source) : ""] : []),
      description,
    ]),
  ]);
}

function toHistoryRow(release: HelmStoredRelease): HelmReleaseHistoryRow {
  const { revision, lastDeployed, status, rollbackRevision, description = "" } = release;
  return {
    revision,
    ...(lastDeployed === undefined || isZeroReleaseTime(lastDeployed) ? {} : { updated: lastDeployed }),
    status,
    ...describeChart(release),
    ...(rollbackRevision ? { rollback_revision: rollbackRevision } : {}),
    description,
  };
}

/** The chart of a release as lists show it. */
export function describeChart({ chartName, chartVersion = "", appVersion = "" }: HelmStoredRelease): { readonly chart: string; readonly app_version: string } {
  return chartName === undefined ? { chart: "MISSING", app_version: "MISSING" } : { chart: `${chartName}-${chartVersion}`, app_version: appVersion };
}
