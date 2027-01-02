import type { ChartDependency, ChartMetadata, HelmChart } from "../charts/chart.js";
import { coalesceValues } from "../charts/chart-values.js";
import { isRecord } from "../record.js";
import type { HelmStoredRelease, HelmStoredReleaseChart } from "./release-storage.js";
import type { Values } from "../yaml.js";

export function getReleaseValues(release: HelmStoredRelease, allValues = false): Values | undefined {
  if (!allValues) return release.config;
  if (!release.chart) return release.config ?? {};
  return coalesceValues(asHelmChart(release.chart), release.config ?? {});
}

function asHelmChart(chart: HelmStoredReleaseChart): HelmChart {
  const name = typeof chart.metadata.name === "string" ? chart.metadata.name : "";
  const version = typeof chart.metadata.version === "string" ? chart.metadata.version : "";
  const apiVersion = typeof chart.metadata.apiVersion === "string" ? chart.metadata.apiVersion : "v2";
  const dependencies = Array.isArray(chart.metadata.dependencies)
    ? chart.metadata.dependencies.filter(isRecord) as unknown as ChartDependency[]
    : undefined;
  const metadata: ChartMetadata = {
    apiVersion,
    name,
    version,
    ...(dependencies === undefined ? {} : { dependencies }),
  };
  return {
    path: "",
    metadata,
    values: chart.values ?? {},
    dependencies: chart.dependencies.map(asHelmChart),
    templates: [],
    files: [],
    raw: new Map(),
  };
}
