import type { ChartFile, HelmChart } from "../charts/chart.js";
import { goChartDependency, goChartMetadata } from "../charts/chart-metadata.js";
import { formatGoLocalTime } from "../compat/time/go-timestamp.js";
import { sortKeys } from "../compat/encoding/go-json.js";

const schemaFile = "values.schema.json";

/** The chart as Helm stores it with a release. */
export function toStoredChart(chart: HelmChart): Record<string, unknown> {
  const { metadata, lock, values, templates, files, raw, rawModTimes, rawModTimesNanoseconds } = chart;
  const schema = raw.get(schemaFile);
  const getModTime = (name: string): string | undefined => {
    const time = rawModTimes?.get(name);
    return time && formatTime(time, rawModTimesNanoseconds?.get(name));
  };
  const modtime = getModTime("Chart.yaml");
  return {
    metadata: goChartMetadata(metadata),
    lock: lock === undefined ? null : { ...lock, dependencies: lock.dependencies.map((dependency) => dependency && goChartDependency(dependency)) },
    templates: templates.map(toStoredFile),
    values: raw.has("values.yaml") || Object.keys(values).length > 0 ? sortKeys(values) : null,
    schema: schema?.toString("base64") ?? null,
    schemamodtime: getModTime(schemaFile) ?? "0001-01-01T00:00:00Z",
    files: files.map(toStoredFile),
    ...(modtime === undefined ? {} : { modtime }),
  };
}

function toStoredFile({ name, data, modTime, modTimeNanoseconds }: ChartFile): Record<string, unknown> {
  return { name, data: data.toString("base64"), ...(modTime === undefined ? {} : { modtime: formatTime(modTime, modTimeNanoseconds) }) };
}

function formatTime(date: Date, nanoseconds = 0n): string {
  return formatGoLocalTime(date, Number((nanoseconds % 1_000_000n + 1_000_000n) % 1_000_000n));
}
