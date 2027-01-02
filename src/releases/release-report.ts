import { getColors } from "../cli/colors.js";
import type { ColorMode } from "../cli/environment.js";
import { encodeGoJson, sortKeys } from "../compat/encoding/go-json.js";
import { KubernetesTablePrinter } from "../kubernetes/kubernetes-table.js";
import { isRecord } from "../record.js";
import { getReleaseValues } from "./release-values.js";
import { toReleaseObject, type HelmStoredRelease } from "./release-record.js";
import { ansiTime, formatReleaseTime, isZeroReleaseTime } from "./release-time.js";
import { stringifyYaml } from "../yaml.js";

export type OutputFormat = "table" | "json" | "yaml";

/** The objects of a release, grouped by names such as "v1/Service". The pods that they manage are under "v1/Pod(related)". */
export type HelmReleaseStatusResources = Readonly<Record<string, readonly unknown[]>>;

export interface ReleaseReportOptions {
  readonly output?: OutputFormat | undefined;
  readonly colorMode?: ColorMode | undefined;
  readonly resources?: HelmReleaseStatusResources;
  readonly hideNotes?: boolean | undefined;
  /** Also shows the name and versions of the chart. */
  readonly showChart?: boolean;
  /** Also shows the values, hooks and manifest. Those of a dry run are always shown, except for the values. */
  readonly showDetails?: boolean | undefined;
}

/** Describes a release like the commands that show or change one. */
export function formatReleaseReport(release: HelmStoredRelease, options: ReleaseReportOptions = {}): string {
  const { output = "table", colorMode, resources = {}, hideNotes = false, showChart = false, showDetails = false } = options;
  if (output !== "table") {
    const record = toReleaseObject({ ...release, resources: sortKeys(resources) as HelmReleaseStatusResources });
    return output === "json" ? `${encodeGoJson(record)}\n` : stringifyYaml(record);
  }
  const { name, namespace, status, revision, chartName, chartVersion, appVersion, lastDeployed, description = "", hooks = [], manifest = "", notes, config } = release;
  const colors = getColors(colorMode);
  const lines = [
    `NAME: ${name}`,
    ...(isZeroReleaseTime(lastDeployed) ? [] : [`LAST DEPLOYED: ${formatReleaseTime(lastDeployed, ansiTime)}`]),
    `NAMESPACE: ${colors.namespace(namespace)}`,
    `STATUS: ${colors.status(status)}`,
    `REVISION: ${revision}`,
    ...(showChart ? [`CHART: ${chartName ?? ""}`, `VERSION: ${chartVersion ?? ""}`, `APP_VERSION: ${appVersion ?? ""}`] : []),
    `DESCRIPTION: ${description}`,
  ];
  let text = lines.map((line) => `${line}\n`).join("") + formatResources(resources) + formatTestRuns(release);
  if (showDetails) {
    text += `USER-SUPPLIED VALUES:\n${stringifyYaml(config ?? null)}\n`;
    text += `COMPUTED VALUES:\n${stringifyYaml(getReleaseValues(release, true) ?? null)}\n`;
  }
  if (showDetails || description.toLowerCase() === "dry run complete") {
    text += `HOOKS:\n${hooks.map((hook) => `---\n# Source: ${hook.path}\n${hook.manifest}\n`).join("")}MANIFEST:\n${manifest}\n`;
  }
  return hideNotes || !notes ? text : `${text}NOTES:\n${notes.trim()}\n`;
}

function formatResources(resources: HelmReleaseStatusResources): string {
  const groups = Object.entries(resources);
  if (groups.length === 0) return "";
  const printer = new KubernetesTablePrinter();
  const text = groups.map(([name, objects]) => `==> ${name}\n${objects.filter(isRecord).map((object) => printer.print(object)).join("")}\n`).join("");
  return `RESOURCES:\n${text}\n`;
}

function formatTestRuns({ hooks = [] }: HelmStoredRelease): string {
  const tests = hooks.filter(({ events }) => Array.isArray(events) && events.includes("test"));
  if (tests.length === 0) return "TEST SUITE: None\n";
  return tests.map(({ name, last_run: run }) => {
    const { started_at: started, completed_at: completed, phase } = (isRecord(run) ? run : {}) as Readonly<Record<string, string | undefined>>;
    if (isZeroReleaseTime(started)) return "";
    return [
      `TEST SUITE:     ${String(name ?? "")}`,
      `Last Started:   ${formatReleaseTime(started, ansiTime)}`,
      `Last Completed: ${formatReleaseTime(completed, ansiTime)}`,
      `Phase:          ${phase ?? ""}`,
    ].map((line) => `${line}\n`).join("");
  }).join("");
}
