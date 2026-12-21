import { Scalar, stringify as stringifyYaml } from "yaml";
import { formatReleaseTime, isZeroReleaseTime } from "./release-list.js";
import { KubernetesReleaseStorage, type HelmReleaseStorageOptions, type HelmStoredRelease, type ReleaseStorage } from "./release-storage.js";

export interface ReleaseHistoryOptions extends Omit<HelmReleaseStorageOptions, "allNamespaces" | "selector"> {
  readonly releaseName: string;
  readonly max?: number;
  readonly showRollbackRevision?: boolean;
  readonly output?: "table" | "json" | "yaml";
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

export async function listReleaseHistory(options: ReleaseHistoryOptions, storage: ReleaseStorage = new KubernetesReleaseStorage()): Promise<readonly HelmReleaseHistoryRow[]> {
  validateReleaseName(options.releaseName);
  const releases = await storage.list(options);
  const history = releases
    .filter((release) => release.name === options.releaseName)
    .sort((left, right) => left.revision - right.revision);
  if (history.length === 0) throw new Error("release: not found");
  const max = Math.trunc(options.max ?? 256);
  const selected = max > 0 ? history.slice(Math.max(0, history.length - max)) : [];
  return selected.map(releaseToHistoryRow);
}

export function formatReleaseHistory(rows: readonly HelmReleaseHistoryRow[], options: Pick<ReleaseHistoryOptions, "output" | "showRollbackRevision"> = {}): string {
  if (options.output === "json") return `${JSON.stringify(rows)}\n`;
  if (options.output === "yaml") return stringifyYaml(rows.map(yamlHistoryRow));

  const headers = options.showRollbackRevision
    ? ["REVISION", "UPDATED", "STATUS", "CHART", "APP VERSION", "ROLLBACK", "DESCRIPTION"]
    : ["REVISION", "UPDATED", "STATUS", "CHART", "APP VERSION", "DESCRIPTION"];
  const values = rows.map((row) => {
    const cells = [
      String(row.revision),
      row.updated ? formatReleaseTime(row.updated, "Mon Jan _2 15:04:05 2006") : formatReleaseTime("0001-01-01T00:00:00Z", "Mon Jan _2 15:04:05 2006"),
      row.status,
      row.chart,
      row.app_version,
    ];
    if (options.showRollbackRevision) cells.push(row.rollback_revision !== undefined && row.rollback_revision > 0 ? String(row.rollback_revision) : "");
    cells.push(row.description);
    return cells;
  });
  const tableRows = [headers, ...values];
  const widths = headers.map((_, index) => Math.max(...tableRows.map((row) => (row[index] ?? "").length)));
  return tableRows.map((row) => row.map((value, index) => value.padEnd(widths[index] ?? 0)).join("\t")).join("\n") + "\n";
}

function releaseToHistoryRow(release: HelmStoredRelease): HelmReleaseHistoryRow {
  return {
    revision: release.revision,
    ...(isZeroReleaseTime(release.lastDeployed) ? {} : { updated: release.lastDeployed }),
    status: release.status,
    chart: release.chartName === undefined ? "MISSING" : `${release.chartName}-${release.chartVersion ?? ""}`,
    app_version: release.chartName === undefined ? "MISSING" : release.appVersion ?? "",
    ...(release.rollbackRevision === undefined || release.rollbackRevision <= 0 ? {} : { rollback_revision: release.rollbackRevision }),
    description: release.description ?? "",
  };
}

function yamlHistoryRow(row: HelmReleaseHistoryRow): Record<string, unknown> {
  return {
    app_version: row.app_version,
    chart: row.chart,
    description: row.description,
    revision: row.revision,
    ...(row.rollback_revision === undefined ? {} : { rollback_revision: row.rollback_revision }),
    status: row.status,
    ...(row.updated === undefined ? {} : { updated: quotedYamlString(row.updated) }),
  };
}

function quotedYamlString(value: string): Scalar<string> {
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function validateReleaseName(name: string): void {
  if (name === "") throw new Error("no name provided");
  if (name.length > 53 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/u.test(name)) {
    throw new Error(`release name is invalid: ${name}`);
  }
}
