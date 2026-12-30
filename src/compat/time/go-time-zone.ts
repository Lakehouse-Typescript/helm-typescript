import { readFileSync } from "node:fs";
import { fromDayNumber, getDaysInMonth, getWeekday, isLeapYear, secondsPerDay, toDayNumber } from "./go-calendar.js";

/** The clock that a time zone uses from `start` up to `end`, in seconds since 1970. */
export interface ZonePeriod {
  readonly name: string;
  /** Seconds to the east of UTC. */
  readonly offset: number;
  readonly start: number;
  readonly end: number;
}

export interface GoLocation {
  readonly name: string;
  readonly lookup: (seconds: number) => ZonePeriod;
  /** Finds the offset that an abbreviation such as "CEST" stands for, preferably at a given time. */
  readonly lookupName: (name: string, seconds: number) => number | undefined;
}

interface Zone {
  readonly name: string;
  readonly offset: number;
  readonly isDaylight: boolean;
}

interface Transition {
  readonly when: number;
  readonly zone: Zone;
}

const zoneFolders = ["/usr/share/zoneinfo/", "/usr/share/lib/zoneinfo/", "/usr/lib/locale/TZ/", "/etc/zoneinfo/"];
const locations = new Map<string, GoLocation | undefined>();

export const utc: GoLocation = createFixedZone("UTC", 0);

export function createFixedZone(name: string, offset: number): GoLocation {
  return {
    name,
    lookup: () => ({ name, offset, start: -Infinity, end: Infinity }),
    lookupName: (other) => other === name ? offset : undefined,
  };
}

/** Go's time.LoadLocation. Returns undefined for a zone that doesn't exist. */
export function loadLocation(name: string): GoLocation | undefined {
  if (name === "" || name === "UTC") return utc;
  if (name === "Local") return getLocalZone();
  if (name.includes("..") || /^[/\\]/u.test(name)) return undefined;
  if (!locations.has(name)) locations.set(name, loadZone(name));
  return locations.get(name);
}

let localZone: { readonly setting: string | undefined; readonly location: GoLocation } | undefined;

/** The time zone of this computer. The environment variable TZ comes first. */
export function getLocalZone(): GoLocation {
  const setting = process.env.TZ;
  if (!localZone || localZone.setting !== setting) localZone = { setting, location: loadLocalZone(setting) };
  return localZone.location;
}

function loadLocalZone(setting: string | undefined): GoLocation {
  if (setting === undefined) {
    const file = readZoneFile("/etc/localtime", "Local");
    if (file) return file;
    const name = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const zone = loadZone(name);
    return zone && zone.name !== "UTC" ? { ...zone, name: "Local" } : utc;
  }
  const name = setting.replace(/^:/u, "");
  if (name === "" || name === "UTC") return utc;
  if (name.startsWith("/")) return readZoneFile(name, name === "/etc/localtime" ? "Local" : name) ?? utc;
  return loadZone(name) ?? utc;
}

function loadZone(name: string): GoLocation | undefined {
  const folders = process.env.ZONEINFO === undefined ? zoneFolders : [`${process.env.ZONEINFO}/`, ...zoneFolders];
  for (const folder of folders) {
    const location = readZoneFile(folder + name, name);
    if (location) return location;
  }
  // Windows and small container images have no such files, but Node.js brings the same data.
  return createIntlZone(name);
}

function readZoneFile(path: string, name: string): GoLocation | undefined {
  try {
    return parseZoneFile(readFileSync(path), name);
  } catch {
    return undefined;
  }
}

/** Reads the format of tzfile(5). */
function parseZoneFile(data: Buffer, name: string): GoLocation | undefined {
  if (data.toString("latin1", 0, 4) !== "TZif") return undefined;
  const readCounts = (start: number): [number, number, number, number, number, number] =>
    [20, 24, 28, 32, 36, 40].map((offset) => data.readUInt32BE(start + offset)) as [number, number, number, number, number, number];

  let offset = 0;
  let timeSize = 4;
  if (data[4] !== 0) {
    // Newer files repeat everything with 64-bit times after the block for old readers.
    const [utcCount, standardCount, leapCount, timeCount, zoneCount, characterCount] = readCounts(0);
    offset = 44 + timeCount * 5 + zoneCount * 6 + characterCount + leapCount * 8 + standardCount + utcCount;
    timeSize = 8;
  }
  const [utcCount, standardCount, leapCount, timeCount, zoneCount, characterCount] = readCounts(offset);
  const times = offset + 44;
  const zoneIndexes = times + timeCount * timeSize;
  const zoneRecords = zoneIndexes + timeCount;
  const names = zoneRecords + zoneCount * 6;
  const end = names + characterCount + leapCount * (timeSize + 4) + standardCount + utcCount;

  const zones = Array.from({ length: zoneCount }, (_, index): Zone => {
    const start = zoneRecords + index * 6;
    const nameStart = names + data.readUInt8(start + 5);
    return { offset: data.readInt32BE(start), isDaylight: data.readUInt8(start + 4) !== 0, name: data.toString("latin1", nameStart, data.indexOf(0, nameStart)) };
  });
  const [firstZone] = zones;
  if (!firstZone) return undefined;
  const transitions = Array.from({ length: timeCount }, (_, index): Transition => ({
    when: timeSize === 8 ? Number(data.readBigInt64BE(times + index * 8)) : data.readInt32BE(times + index * 4),
    zone: zones[data.readUInt8(zoneIndexes + index)] ?? firstZone,
  }));
  if (transitions.length === 0) transitions.push({ when: -Infinity, zone: firstZone });
  const rule = parseZoneRule(data.toString("latin1", end).trim());
  return createZone(name, zones, transitions, findInitialZone(zones, transitions) ?? firstZone, rule);
}

/** Finds the zone for times before the first transition. */
function findInitialZone(zones: readonly Zone[], transitions: readonly Transition[]): Zone | undefined {
  if (!transitions.some(({ zone }) => zone === zones[0])) return zones[0];
  const next = transitions[0]?.zone;
  const earlier = next?.isDaylight === true ? zones.slice(0, zones.indexOf(next)).reverse() : [];
  return [...earlier, ...zones].find(({ isDaylight }) => !isDaylight);
}

function createZone(name: string, zones: readonly Zone[], transitions: readonly Transition[], initialZone: Zone, rule: ZoneRule | undefined): GoLocation {
  const lookup = (seconds: number): ZonePeriod => {
    const [first] = transitions;
    if (!first || seconds < first.when) return { name: initialZone.name, offset: initialZone.offset, start: -Infinity, end: first?.when ?? Infinity };
    let low = 0;
    let high = transitions.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (seconds < (transitions[middle]?.when ?? Infinity)) high = middle;
      else low = middle;
    }
    const { when, zone } = transitions[low] ?? first;
    if (low === transitions.length - 1 && rule) return applyZoneRule(rule, when, seconds);
    return { name: zone.name, offset: zone.offset, start: when, end: transitions[high]?.when ?? Infinity };
  };
  return {
    name,
    lookup,
    lookupName: (other, seconds) => {
      const candidates = zones.filter((zone) => zone.name === other);
      for (const zone of candidates) {
        const period = lookup(seconds - zone.offset);
        if (period.name === other) return period.offset;
      }
      return candidates[0]?.offset;
    },
  };
}

/** The rule for the time after the last transition, such as "CET-1CEST,M3.5.0,M10.5.0/3". */
interface ZoneRule {
  readonly standard: Zone;
  readonly daylight?: { readonly zone: Zone; readonly start: DayRule; readonly end: DayRule };
}

interface DayRule {
  readonly kind: "julian" | "day" | "weekday";
  readonly month: number;
  readonly week: number;
  readonly day: number;
  /** Seconds after midnight. */
  readonly time: number;
}

const zoneName = String.raw`(<[^>]+>|[^\d,+-]{3,})`;
const zoneOffset = String.raw`([+-]?\d+(?::\d+(?::\d+)?)?)`;
const rulePattern = new RegExp(`^${zoneName}${zoneOffset}(?:${zoneName}${zoneOffset}?(?:[,;]([^,]+),([^,]+))?)?$`, "u");
const dayRulePattern = new RegExp(String.raw`^(?:J(\d+)|M(\d+)\.(\d)\.(\d)|(\d+))(?:/${zoneOffset})?$`, "u");

function parseZoneRule(text: string): ZoneRule | undefined {
  const match = rulePattern.exec(text);
  if (!match) return undefined;
  const [, standardName = "", standardOffset = "", daylightName, daylightOffset, start = "M3.2.0", end = "M11.1.0"] = match;
  const standard: Zone = { name: standardName.replace(/[<>]/gu, ""), offset: -parseClock(standardOffset), isDaylight: false };
  if (daylightName === undefined) return { standard };
  const zone: Zone = {
    name: daylightName.replace(/[<>]/gu, ""),
    offset: daylightOffset === undefined ? standard.offset + 3600 : -parseClock(daylightOffset),
    isDaylight: true,
  };
  const startRule = parseDayRule(start);
  const endRule = parseDayRule(end);
  return startRule && endRule ? { standard, daylight: { zone, start: startRule, end: endRule } } : undefined;
}

function parseDayRule(text: string): DayRule | undefined {
  const match = dayRulePattern.exec(text);
  if (!match) return undefined;
  const [, julian, month, week, weekday, day, time] = match;
  return {
    kind: julian !== undefined ? "julian" : month !== undefined ? "weekday" : "day",
    month: Number(month ?? 0),
    week: Number(week ?? 0),
    day: Number(julian ?? weekday ?? day),
    time: time === undefined ? 7200 : parseClock(time),
  };
}

function parseClock(text: string): number {
  const [hours = 0, minutes = 0, seconds = 0] = text.replace(/^[+-]/u, "").split(":").map(Number);
  const total = hours * 3600 + minutes * 60 + seconds;
  return text.startsWith("-") ? -total : total;
}

function applyZoneRule({ standard, daylight }: ZoneRule, lastTransition: number, seconds: number): ZonePeriod {
  if (!daylight) return { name: standard.name, offset: standard.offset, start: lastTransition, end: Infinity };
  const { year } = fromDayNumber(Math.floor(seconds / secondsPerDay));
  const yearStart = toDayNumber({ year, month: 1, day: 1 }) * secondsPerDay;
  let first = yearStart + getRuleTime(year, daylight.start, standard.offset);
  let second = yearStart + getRuleTime(year, daylight.end, daylight.zone.offset);
  let [outer, inner] = [standard, daylight.zone];
  if (second < first) {
    [first, second] = [second, first];
    [outer, inner] = [inner, outer];
  }
  if (seconds < first) return { name: outer.name, offset: outer.offset, start: yearStart, end: first };
  if (seconds >= second) return { name: outer.name, offset: outer.offset, start: second, end: yearStart + 365 * secondsPerDay };
  return { name: inner.name, offset: inner.offset, start: first, end: second };
}

/** Returns the seconds from the start of the year in UTC until a rule applies. */
function getRuleTime(year: number, { kind, month, week, day, time }: DayRule, offset: number): number {
  let days = day;
  if (kind === "julian") days = day - 1 + (isLeapYear(year) && day >= 60 ? 1 : 0);
  else if (kind === "weekday") {
    const firstDay = toDayNumber({ year, month, day: 1 });
    let dayOfMonth = (day - getWeekday(firstDay) + 7) % 7;
    for (let count = 1; count < week && dayOfMonth + 7 < getDaysInMonth(year, month); count += 1) dayOfMonth += 7;
    days = firstDay + dayOfMonth - toDayNumber({ year, month: 1, day: 1 });
  }
  return days * secondsPerDay + time - offset;
}

function createIntlZone(name: string): GoLocation | undefined {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: name, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", timeZoneName: "short",
    });
  } catch {
    return undefined;
  }
  const lookup = (seconds: number): ZonePeriod => {
    const parts = new Map(formatter.formatToParts(seconds * 1000).map(({ type, value }) => [type, value]));
    const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.get(type));
    const days = toDayNumber({ year: read("year"), month: read("month"), day: read("day") });
    const offset = days * secondsPerDay + read("hour") * 3600 + read("minute") * 60 + read("second") - seconds;
    const abbreviation = parts.get("timeZoneName") ?? "";
    // Zones without an abbreviation in English have their offset as a name in the time zone database.
    const [, sign = "", hours = "", minutes = ""] = /^GMT([+-])(\d+)(?::(\d+))?$/u.exec(abbreviation) ?? [];
    return { name: sign === "" ? abbreviation : `${sign}${hours.padStart(2, "0")}${minutes}`, offset, start: seconds, end: seconds + 1 };
  };
  return { name, lookup, lookupName: (other, seconds) => lookup(seconds).name === other ? lookup(seconds).offset : undefined };
}
