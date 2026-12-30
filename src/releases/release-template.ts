import { utc } from "../compat/time/go-time-zone.js";
import { GoTime, parseGoTime, rfc3339Nano } from "../compat/time/go-time.js";
import {
  anyType, boolType, bytesType, getEntry, GoStruct, intType, listType, mapOf, mapType, nilOf, setEntry, sliceOf, stringListType, stringMapType, stringType,
  timeType, toInt, withType, type GoFunction, type GoMap, type GoType,
} from "../compat/go-values.js";
import { isRecord } from "../record.js";
import type { HelmStoredRelease } from "./release-storage.js";
import { defineMethod } from "../templates/template-function.js";
import { goFunctions } from "../templates/template-functions.js";
import { renderGoTemplate } from "../templates/template-renderer.js";

/* The types of a stored release, as the templates of "helm get all" see them. */

type Field = readonly [name: string, type: GoType, json?: string];

function structType(name: string, fields: readonly Field[], methods?: Readonly<Record<string, GoFunction>>): GoType {
  return {
    name,
    kind: name.startsWith("*") ? "ptr" : "struct",
    fields: fields.map(([field, type, json = `${field.charAt(0).toLowerCase()}${field.slice(1)}`]) => ({ name: field, type, json })),
    ...(methods && { methods }),
  };
}

const fileType = structType("*common.File", [["Name", stringType], ["Data", bytesType], ["ModTime", timeType, "modtime"]]);
const maintainerType = structType("*v2.Maintainer", [["Name", stringType], ["Email", stringType], ["URL", stringType, "url"]]);
const dependencyType = structType("*v2.Dependency", [
  ["Name", stringType], ["Version", stringType], ["Repository", stringType], ["Condition", stringType], ["Tags", stringListType], ["Enabled", boolType],
  ["ImportValues", listType, "import-values"], ["Alias", stringType],
]);
const metadataType = structType("*v2.Metadata", [
  ["Name", stringType], ["Home", stringType], ["Sources", stringListType], ["Version", stringType], ["Description", stringType], ["Keywords", stringListType],
  ["Maintainers", sliceOf(maintainerType)], ["Icon", stringType], ["APIVersion", stringType, "apiVersion"], ["Condition", stringType], ["Tags", stringType],
  ["AppVersion", stringType], ["Deprecated", boolType], ["Annotations", stringMapType], ["KubeVersion", stringType], ["Dependencies", sliceOf(dependencyType)],
  ["Type", stringType],
]);
const lockType = structType("*v2.Lock", [["Generated", timeType], ["Digest", stringType], ["Dependencies", sliceOf(dependencyType)]]);

const readMetadata = (chart: GoStruct, name: string): unknown => chart.fields.Metadata instanceof GoStruct ? chart.fields.Metadata.fields[name] : "";
const getName = defineMethod([], (chart: GoStruct) => readMetadata(chart, "Name"));
// A stored chart keeps no subcharts, so it always is a root without dependencies.
const chartMethods: Record<string, GoFunction> = {
  Name: getName,
  ChartPath: getName,
  ChartFullPath: getName,
  AppVersion: defineMethod([], (chart: GoStruct) => readMetadata(chart, "AppVersion")),
  IsRoot: defineMethod([], () => true),
  Root: defineMethod([], (chart: GoStruct) => chart),
  Parent: defineMethod([], () => nilOf(chartType)),
  Dependencies: defineMethod([], () => nilOf(sliceOf(chartType))),
};
const chartType = structType("*v2.Chart", [
  ["Raw", sliceOf(fileType), "-"], ["Metadata", metadataType], ["Lock", lockType], ["Templates", sliceOf(fileType)], ["Values", mapType], ["Schema", bytesType],
  ["SchemaModTime", timeType, "schemamodtime"], ["Files", sliceOf(fileType)], ["ModTime", timeType, "modtime"],
], chartMethods);

const infoType = structType("*v1.Info", [
  ["FirstDeployed", timeType, "first_deployed"], ["LastDeployed", timeType, "last_deployed"], ["Deleted", timeType], ["Description", stringType],
  ["Status", stringType], ["RollbackRevision", intType, "rollback_revision"], ["Notes", stringType],
  ["Resources", mapOf(sliceOf({ name: "runtime.Object", kind: "interface" }))],
]);
const hookExecutionType = structType("v1.HookExecution", [
  ["StartedAt", timeType, "started_at"], ["CompletedAt", timeType, "completed_at"], ["Phase", stringType],
]);
const hookType = structType("*v1.Hook", [
  ["Name", stringType], ["Kind", stringType], ["Path", stringType], ["Manifest", stringType], ["Events", stringListType],
  ["LastRun", hookExecutionType, "last_run"], ["Weight", intType], ["DeletePolicies", stringListType, "delete_policies"],
  ["OutputLogPolicies", stringListType, "output_log_policies"],
]);
const releaseType = structType("*v1.Release", [
  ["Name", stringType], ["Info", infoType], ["Chart", chartType], ["Config", mapType], ["Manifest", stringType], ["Hooks", sliceOf(hookType)],
  ["Version", intType], ["Namespace", stringType], ["Labels", stringMapType], ["ApplyMethod", stringType, "apply_method"],
]);

function readTime(source: unknown): GoTime {
  return typeof source === "string" && source !== "" ? parseGoTime(rfc3339Nano, source, utc) : new GoTime();
}

/** Gives data from JSON the types of Go. Missing parts get the zero value of their type. */
function readValue(source: unknown, type: GoType): unknown {
  switch (type.kind) {
    case "string": return typeof source === "string" ? source : "";
    case "bool": return source === true;
    case "int": return toInt(Number.isSafeInteger(source) ? source as number : 0);
    case "slice":
      if (type.element?.name === "uint8") return typeof source === "string" ? Buffer.from(source, "base64") : nilOf(type);
      return Array.isArray(source) ? withType(source.map((item) => readValue(item, type.element ?? anyType)), type) : nilOf(type);
    case "map": {
      if (!isRecord(source)) return nilOf(type);
      if (type === mapType) return source;
      const map: GoMap = {};
      for (const [key, value] of Object.entries(source)) setEntry(map, key, readValue(value, type.element ?? anyType));
      return withType(map, type);
    }
    case "ptr": case "struct": {
      if (type === timeType) return readTime(source);
      if (type.kind === "ptr" && !isRecord(source)) return nilOf(type);
      const record = isRecord(source) ? source : {};
      return new GoStruct(type, Object.fromEntries((type.fields ?? []).map((field) => [field.name, readValue(getEntry(record, field.json ?? field.name), field.type)])));
    }
    default: return source ?? null;
  }
}

/** Renders a template with a stored release, like `helm get all --template`. */
export function formatReleaseAllTemplate(release: HelmStoredRelease, template: string): string {
  const { name, namespace, revision, chart, config, manifest, hooks, labels, applyMethod } = release;
  const info = release.status === "" && release.lastDeployed === undefined ? undefined : {
    first_deployed: release.firstDeployed, last_deployed: release.lastDeployed, deleted: release.deleted, description: release.description,
    status: release.status, rollback_revision: release.rollbackRevision, notes: release.notes,
  };
  const data = readValue({ name, info, chart, config, manifest, hooks, version: revision, namespace, labels, apply_method: applyMethod }, releaseType);
  return renderGoTemplate("_", template, { Release: data }, goFunctions);
}
