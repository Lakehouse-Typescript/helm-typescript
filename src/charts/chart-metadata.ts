import type { ChartDependency, ChartLockDependency, ChartMaintainer, ChartMetadata } from "./chart.js";
import { isRecord } from "../record.js";
import { compareUtf8 } from "../string-order.js";

const metadataFields = [
  "name", "home", "sources", "version", "description", "keywords", "maintainers", "icon", "apiVersion", "condition",
  "tags", "appVersion", "deprecated", "annotations", "kubeVersion", "dependencies", "type",
] as const;
const optionalDependencyFields = ["condition", "tags", "enabled", "import-values", "alias"] as const;

/** Chart metadata as Helm writes it to YAML and JSON: known fields only, in Helm's order, without empty ones. */
export function goChartMetadata(metadata: ChartMetadata): Record<string, unknown> {
  const result = pickFields(metadata, metadataFields);
  if (Array.isArray(result.maintainers)) {
    result.maintainers = result.maintainers.map((maintainer: ChartMaintainer | null) => maintainer && pickFields(maintainer, ["name", "email", "url"]));
  }
  if (metadata.annotations && result.annotations) {
    result.annotations = sortKeys(metadata.annotations);
  }
  if (Array.isArray(result.dependencies)) {
    result.dependencies = result.dependencies.map((dependency: ChartDependency | null) => dependency && goChartDependency(dependency));
  }
  return result;
}

/** A chart dependency as Helm writes it. The name and the repository are always there. */
export function goChartDependency(dependency: Pick<ChartDependency, "name" | "version" | "repository"> & Partial<ChartDependency | ChartLockDependency>): Record<string, unknown> {
  const optionalFields = pickFields(dependency, optionalDependencyFields);
  const importValues = optionalFields["import-values"];
  return {
    name: dependency.name ?? "",
    ...pickFields(dependency, ["version"]),
    repository: dependency.repository ?? "",
    ...optionalFields,
    ...(Array.isArray(importValues) ? { "import-values": importValues.map((item: unknown) => isRecord(item) ? sortKeys(item) : item) } : {}),
  };
}

function sortKeys(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => compareUtf8(left, right)));
}

function pickFields<T extends object>(source: T, fields: readonly (keyof T & string)[]): Record<string, unknown> {
  return Object.fromEntries(fields.flatMap((field) => isEmpty(source[field]) ? [] : [[field, source[field]]]));
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || value === false || value === 0 ||
    typeof value === "object" && Object.keys(value).length === 0;
}
