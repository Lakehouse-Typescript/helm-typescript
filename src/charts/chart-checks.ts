import { checkChartApiVersion, checkDependencies, type HelmChart } from "./chart.js";
import { errorMessage } from "../compat/go-errors.js";
import type { HelmLog } from "../helm-log.js";

/* The checks that a chart has to pass before Helm installs it. */

/** Rejects library charts. */
export function assertInstallableType({ metadata: { type } }: HelmChart): void {
  if (type && type !== "application") throw new Error(`${type} charts are not installable`);
}

/** Rejects charts with missing dependencies. */
export function assertCompleteChart(chart: HelmChart): void {
  checkChartApiVersion(chart);
  try {
    checkDependencies(chart);
  } catch (error) {
    throw new Error(`an error occurred while checking for chart dependencies. You may need to run 'helm dependency build' to fetch missing dependencies: ${errorMessage(error)}`, { cause: error });
  }
}

export function warnIfDeprecated({ metadata: { deprecated } }: HelmChart, log: HelmLog): void {
  if (deprecated === true) log.warn("this chart is deprecated");
}
