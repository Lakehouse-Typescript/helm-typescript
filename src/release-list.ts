import { stringify as stringifyYaml } from "yaml";
import { RE2JS } from "re2js";
import { compareUtf8 } from "./string-order.js";
import { KubernetesReleaseStorage, type HelmReleaseStorageOptions, type HelmStoredRelease, type ReleaseStorage } from "./release-storage.js";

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
  readonly max?: number;
  readonly offset?: number;
  readonly filter?: string;
  readonly short?: boolean;
  readonly noHeaders?: boolean;
  readonly timeFormat?: string;
  readonly colorMode?: "never" | "auto" | "always";
  readonly output?: "table" | "json" | "yaml";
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

export async function listReleases(options: ListReleasesOptions = {}, storage: ReleaseStorage = new KubernetesReleaseStorage()): Promise<readonly HelmReleaseListRow[]> {
  const storedReleases = await storage.list(options);
  const selectedStates = selectedReleaseStates(options);
  const regex = options.filter === undefined || options.filter === "" ? undefined : compileReleaseFilter(options.filter);
  const labelSelector = compileLabelSelector(options.selector ?? "");
  let releases = storedReleases.filter((release) => regex === undefined || regex.matcher(release.name).find());
  if (!onlySupersededSelected(options)) releases = latestReleaseVersions(releases);
  releases = releases.filter((release) => selectedStates.has(release.status));
  releases = releases.filter((release) => labelSelector(release.labels));
  releases.sort((left, right) => compareReleases(left, right, options));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const max = Math.trunc(options.max ?? 256);
  if (offset > 0) releases = releases.slice(offset);
  if (max > 0) releases = releases.slice(0, max);
  return releases.map((release) => releaseToRow(release, options.timeFormat));
}

export function formatReleaseList(rows: readonly HelmReleaseListRow[], options: Pick<ListReleasesOptions, "short" | "noHeaders" | "output" | "colorMode"> = {}): string {
  if (options.short) {
    const names = rows.map((row) => row.name);
    if (options.output === "json") return `${JSON.stringify(names)}\n`;
    if (options.output === "yaml") return stringifyYaml(names);
    return names.map((name) => `${name}\n`).join("");
  }

  if (options.output === "json") return `${JSON.stringify(rows)}\n`;
  if (options.output === "yaml") return stringifyYaml(rows.map(yamlReleaseRow));
  return formatReleaseTable(rows, options.noHeaders ?? false, shouldColorize(options.colorMode));
}

function selectedReleaseStates(options: ListReleasesOptions): ReadonlySet<string> {
  const selected = new Set<string>();
  if (options.deployed) selected.add("deployed");
  if (options.failed) selected.add("failed");
  if (options.uninstalled) selected.add("uninstalled");
  if (options.uninstalling) selected.add("uninstalling");
  if (options.superseded) selected.add("superseded");
  if (options.pending) {
    selected.add("pending-install");
    selected.add("pending-upgrade");
    selected.add("pending-rollback");
  }
  if (selected.size === 0) {
    for (const status of ["deployed", "failed", "uninstalled", "uninstalling", "superseded", "pending-install", "pending-upgrade", "pending-rollback"]) {
      selected.add(status);
    }
  }
  return selected;
}

function onlySupersededSelected(options: ListReleasesOptions): boolean {
  return options.superseded === true && options.deployed !== true && options.failed !== true && options.uninstalled !== true && options.uninstalling !== true && options.pending !== true;
}

function latestReleaseVersions(releases: readonly HelmStoredRelease[]): HelmStoredRelease[] {
  const latest = new Map<string, HelmStoredRelease>();
  for (const release of releases) {
    const key = `${release.namespace}\u0000${release.name}`;
    const current = latest.get(key);
    if (!current || release.revision > current.revision) latest.set(key, release);
  }
  return [...latest.values()];
}

function compareReleases(left: HelmStoredRelease, right: HelmStoredRelease, options: ListReleasesOptions): number {
  if (options.byDate) {
    const leftSecond = lastDeployedUnixSeconds(left.lastDeployed);
    const rightSecond = lastDeployedUnixSeconds(right.lastDeployed);
    const dateOrder = leftSecond - rightSecond;
    const tieOrder = compareUtf8(left.name, right.name);
    const order = dateOrder || tieOrder;
    return options.reverse ? -order : order;
  }
  const order = compareUtf8(left.name, right.name) || compareUtf8(left.namespace, right.namespace);
  return options.reverse ? -order : order;
}

function lastDeployedUnixSeconds(value: string | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : Number.NEGATIVE_INFINITY;
}

function compileReleaseFilter(value: string): RE2JS {
  try {
    return RE2JS.compile(value);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

function releaseToRow(release: HelmStoredRelease, timeFormat?: string): HelmReleaseListRow {
  const chart = release.chartName === undefined ? "MISSING" : `${release.chartName}-${release.chartVersion ?? ""}`;
  return {
    name: release.name,
    namespace: release.namespace,
    revision: String(release.revision),
    updated: isZeroReleaseTime(release.lastDeployed) ? "-" : formatReleaseTime(release.lastDeployed ?? "", timeFormat),
    status: release.status,
    chart,
    app_version: release.chartName === undefined ? "MISSING" : release.appVersion ?? "",
  };
}

export function isZeroReleaseTime(value: string | undefined): boolean {
  return value === undefined || value === "" || /^0001-01-01T00:00:00(?:\.0+)?(?:Z|\+00:00)$/u.test(value);
}

export function formatReleaseTime(value: string, layout?: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  const parts = parseTimestampParts(value, date);
  if (layout) return formatGoTimeLayout(layout, parts);
  const fraction = parts.nanoseconds.replace(/0+$/u, "");
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}${fraction ? `.${fraction}` : ""} ${parts.zoneOffset} ${parts.zoneName}`;
}

interface TimestampParts {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly hour: string;
  readonly minute: string;
  readonly second: string;
  readonly nanoseconds: string;
  readonly weekday: number;
  readonly dayOfYear: number;
  readonly zoneOffset: string;
  readonly zoneOffsetSeconds: string;
  readonly zoneName: string;
  readonly hour12: string;
  readonly meridiem: string;
}

function parseTimestampParts(value: string, date: Date): TimestampParts {
  const parsed = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2}(?::?\d{2})?)$/u.exec(value);
  const year = parsed?.[1] ?? String(date.getUTCFullYear()).padStart(4, "0");
  const month = parsed?.[2] ?? String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = parsed?.[3] ?? String(date.getUTCDate()).padStart(2, "0");
  const hour = parsed?.[4] ?? String(date.getUTCHours()).padStart(2, "0");
  const minute = parsed?.[5] ?? String(date.getUTCMinutes()).padStart(2, "0");
  const second = parsed?.[6] ?? String(date.getUTCSeconds()).padStart(2, "0");
  const nanoseconds = (parsed?.[7] ?? String(date.getUTCMilliseconds()).padStart(3, "0")).padEnd(9, "0").slice(0, 9);
  const zone = parsed?.[8] ?? "Z";
  const zoneParts = /^([+-])(\d{2}):?(\d{2})(?::?(\d{2}))?$/u.exec(zone);
  const zoneOffset = zone === "Z" ? "+0000" : `${zoneParts?.[1] ?? "+"}${zoneParts?.[2] ?? "00"}${zoneParts?.[3] ?? "00"}`;
  const zoneOffsetSeconds = zone === "Z" ? "+000000" : `${zoneOffset}${zoneParts?.[4] ?? "00"}`;
  const zoneName = zone === "Z" ? "UTC" : zoneOffset;
  const hourNumber = Number(hour) % 12 || 12;
  const localDate = new Date(0);
  localDate.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  localDate.setUTCHours(0, 0, 0, 0);
  const firstDate = new Date(0);
  firstDate.setUTCFullYear(Number(year), 0, 1);
  firstDate.setUTCHours(0, 0, 0, 0);
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    nanoseconds,
    weekday: localDate.getUTCDay(),
    dayOfYear: Math.floor((localDate.getTime() - firstDate.getTime()) / 86_400_000) + 1,
    zoneOffset,
    zoneOffsetSeconds,
    zoneName,
    hour12: String(hourNumber).padStart(2, "0"),
    meridiem: Number(hour) < 12 ? "AM" : "PM",
  };
}

function formatGoTimeLayout(layout: string, parts: TimestampParts): string {
  const values: Readonly<Record<string, string>> = {
    Monday: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][parts.weekday] ?? "Sunday",
    Mon: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][parts.weekday] ?? "Sun",
    January: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][Number(parts.month) - 1] ?? "January",
    Jan: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(parts.month) - 1] ?? "Jan",
    "2006": parts.year,
    "06": parts.year.slice(-2),
    "01": parts.month,
    "02": parts.day,
    "15": parts.hour,
    "03": parts.hour12,
    "04": parts.minute,
    "05": parts.second,
    "MST": parts.zoneName,
    "Z07:00:00": parts.zoneOffset === "+0000" ? "Z" : `${parts.zoneOffset.slice(0, 3)}:${parts.zoneOffset.slice(3, 5)}:${parts.zoneOffsetSeconds.slice(5)}`,
    "Z07:00": parts.zoneOffset === "+0000" ? "Z" : `${parts.zoneOffset.slice(0, 3)}:${parts.zoneOffset.slice(3)}`,
    "Z070000": parts.zoneOffset === "+0000" ? "Z" : parts.zoneOffsetSeconds,
    "-07:00": `${parts.zoneOffset.slice(0, 3)}:${parts.zoneOffset.slice(3)}`,
    "-07:00:00": `${parts.zoneOffset.slice(0, 3)}:${parts.zoneOffset.slice(3, 5)}:${parts.zoneOffsetSeconds.slice(5)}`,
    "Z0700": parts.zoneOffset === "+0000" ? "Z" : parts.zoneOffset,
    "-0700": parts.zoneOffset,
    "Z07": parts.zoneOffset === "+0000" ? "Z" : parts.zoneOffset.slice(0, 3),
    "-07": parts.zoneOffset.slice(0, 3),
    "__2": String(parts.dayOfYear).padStart(3, " "),
    "_002": String(parts.dayOfYear).padStart(3, "0"),
    "_2": String(Number(parts.day)).padStart(2, " "),
    "1": String(Number(parts.month)),
    "2": String(Number(parts.day)),
    "3": String(Number(parts.hour12)),
    "4": String(Number(parts.minute)),
    "5": String(Number(parts.second)),
    PM: parts.meridiem,
    pm: parts.meridiem.toLowerCase(),
  };
  const tokens = Object.keys(values).sort((left, right) => right.length - left.length);
  const tokenPattern = new RegExp(`(?:[.,](?:0{1,9}|9{1,9}))|(?:${tokens.map(escapeRegExp).join("|")})`, "gu");
  return layout.replace(tokenPattern, (token) => {
    if (/^[.,]0{1,9}$/u.test(token)) return `${token[0] ?? "."}${parts.nanoseconds.slice(0, token.length - 1)}`;
    if (/^[.,]9{1,9}$/u.test(token)) {
      const fraction = parts.nanoseconds.slice(0, token.length - 1).replace(/0+$/u, "");
      return fraction ? `${token[0] ?? "."}${fraction}` : "";
    }
    return values[token] ?? token;
  });
}

function formatReleaseTable(rows: readonly HelmReleaseListRow[], noHeaders: boolean, colorize: boolean): string {
  const headers = ["NAME", "NAMESPACE", "REVISION", "UPDATED", "STATUS", "CHART", "APP VERSION"];
  const values = rows.map((row) => [
    row.name,
    colorize ? ansi(row.namespace, 36) : row.namespace,
    row.revision,
    row.updated,
    colorizeStatus(row.status, colorize),
    row.chart,
    row.app_version,
  ]);
  const displayHeaders = colorize ? headers.map((header) => ansi(header, 1)) : headers;
  const outputRows = noHeaders ? values : [displayHeaders, ...values];
  if (outputRows.length === 0) return "";
  const widths = outputRows[0]?.map((_, index) => Math.max(...outputRows.map((row) => visibleWidth(row[index] ?? "")))) ?? [];
  return outputRows.map((row) => row.map((value, index) => value + " ".repeat(Math.max(0, (widths[index] ?? 0) - visibleWidth(value)))).join("\t")).join("\n") + "\n";
}

function shouldColorize(mode?: "never" | "auto" | "always"): boolean {
  const selectedMode = mode ?? environmentColorMode();
  return selectedMode === "always" || (selectedMode === "auto" && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
}

function environmentColorMode(): "never" | "auto" | "always" {
  if (process.env.NO_COLOR) return "never";
  const value = process.env.HELM_COLOR?.toLowerCase();
  return value === "never" || value === "always" ? value : "auto";
}

function colorizeStatus(value: string, enabled: boolean): string {
  if (!enabled) return value;
  if (value === "deployed") return ansi(value, 32);
  if (value === "failed" || value === "unknown") return ansi(value, 31);
  if (["pending-install", "pending-upgrade", "pending-rollback", "uninstalling"].includes(value)) return ansi(value, 33);
  return value;
}

function ansi(value: string, code: number): string {
  return `\u001b[${code}m${value}\u001b[0m`;
}

function visibleWidth(value: string): number {
  return value.replace(/\u001b\[[0-9;]*m/gu, "").length;
}

function yamlReleaseRow(row: HelmReleaseListRow): HelmReleaseListRow {
  return {
    app_version: row.app_version,
    chart: row.chart,
    name: row.name,
    namespace: row.namespace,
    revision: row.revision,
    status: row.status,
    updated: row.updated,
  };
}

interface LabelRequirement {
  readonly key: string;
  readonly operator: "equals" | "not-equals" | "in" | "not-in" | "exists" | "not-exists" | "greater-than" | "less-than";
  readonly values: readonly string[];
}

function compileLabelSelector(selector: string): (labels: Readonly<Record<string, string>>) => boolean {
  const requirements = splitSelectorRequirements(selector).map(parseLabelRequirement);
  return (labels) => requirements.every((requirement) => matchesLabelRequirement(labels, requirement));
}

function splitSelectorRequirements(selector: string): string[] {
  if (selector.trim() === "") return [];
  const requirements: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (character === "(") {
      if (depth !== 0) throw invalidLabelSelector(selector);
      depth = 1;
    } else if (character === ")") {
      if (depth !== 1) throw invalidLabelSelector(selector);
      depth = 0;
    } else if (character === "," && depth === 0) {
      const part = selector.slice(start, index).trim();
      if (part === "") throw invalidLabelSelector(selector);
      requirements.push(part);
      start = index + 1;
    }
  }
  if (depth !== 0) throw invalidLabelSelector(selector);
  const last = selector.slice(start).trim();
  if (last === "") throw invalidLabelSelector(selector);
  requirements.push(last);
  return requirements;
}

function parseLabelRequirement(source: string): LabelRequirement {
  const setRequirement = /^([^\s()=!<>]+)\s+(in|notin)\s*\(([^()]*)\)$/u.exec(source);
  if (setRequirement) {
    const key = setRequirement[1] ?? "";
    const operator = setRequirement[2] === "in" ? "in" : "not-in";
    const rawValues = (setRequirement[3] ?? "").trim();
    const values = rawValues === "" ? [] : rawValues.split(",").map((value) => value.trim());
    if (!isValidLabelKey(key) || values.length === 0 || values.some((value) => !isValidLabelValue(value))) throw invalidLabelSelector(source);
    return { key, operator, values };
  }

  const expression = /^(.+?)\s*(==|!=|=|>|<)\s*(.*)$/u.exec(source);
  if (expression) {
    const key = expression[1]?.trim() ?? "";
    const operatorText = expression[2] ?? "";
    const value = expression[3]?.trim() ?? "";
    if (!isValidLabelKey(key) || !isValidLabelValue(value)) throw invalidLabelSelector(source);
    if (operatorText === ">" || operatorText === "<") {
      if (!/^-?\d+$/u.test(value)) throw invalidLabelSelector(source);
      return { key, operator: operatorText === ">" ? "greater-than" : "less-than", values: [value] };
    }
    return { key, operator: operatorText === "!=" ? "not-equals" : "equals", values: [value] };
  }

  const doesNotExist = source.startsWith("!");
  const key = doesNotExist ? source.slice(1).trim() : source.trim();
  if (!isValidLabelKey(key)) throw invalidLabelSelector(source);
  return { key, operator: doesNotExist ? "not-exists" : "exists", values: [] };
}

function matchesLabelRequirement(labels: Readonly<Record<string, string>>, requirement: LabelRequirement): boolean {
  const hasKey = Object.hasOwn(labels, requirement.key);
  const actualValue = labels[requirement.key];
  switch (requirement.operator) {
    case "equals": return hasKey && actualValue === requirement.values[0];
    case "not-equals": return !hasKey || actualValue !== requirement.values[0];
    case "in": return hasKey && requirement.values.includes(actualValue ?? "");
    case "not-in": return !hasKey || !requirement.values.includes(actualValue ?? "");
    case "exists": return hasKey;
    case "not-exists": return !hasKey;
    case "greater-than": return hasKey && isInteger(actualValue) && BigInt(actualValue) > BigInt(requirement.values[0] ?? "0");
    case "less-than": return hasKey && isInteger(actualValue) && BigInt(actualValue) < BigInt(requirement.values[0] ?? "0");
  }
}

function isValidLabelKey(value: string): boolean {
  const pieces = value.split("/");
  if (pieces.length > 2) return false;
  const name = pieces.at(-1) ?? "";
  if (name.length < 1 || name.length > 63 || !/^[A-Za-z0-9](?:[-A-Za-z0-9_.]*[A-Za-z0-9])?$/u.test(name)) return false;
  const prefix = pieces[0];
  return pieces.length === 1 || (prefix !== undefined && prefix.length <= 253 && prefix.split(".").every((part) => part.length > 0 && part.length <= 63 && /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u.test(part)));
}

function isValidLabelValue(value: string): boolean {
  return value.length <= 63 && (value === "" || /^[A-Za-z0-9](?:[-A-Za-z0-9_.]*[A-Za-z0-9])?$/u.test(value));
}

function isInteger(value: string | undefined): value is string {
  return value !== undefined && /^-?\d+$/u.test(value);
}

function invalidLabelSelector(selector: string): Error {
  return new Error(`invalid selector: ${JSON.stringify(selector)}`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
