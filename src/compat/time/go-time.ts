import { fromDayNumber, getDayOfYear, getDaysInMonth, getWeekday, isLeapYear, secondsPerDay, toDayNumber, type CalendarDate } from "./go-calendar.js";
import { quoteGoString, quoteGoTimeText } from "../go-quote.js";
import { createFixedZone, getLocalZone, utc, type GoLocation } from "./go-time-zone.js";

export const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const rfc3339Nano = "2006-01-02T15:04:05.999999999Z07:00";

const nanosecondsPerSecond = 1_000_000_000n;
const zeroSeconds = -62_135_596_800;

export interface ClockTime extends CalendarDate {
  readonly hour?: number;
  readonly minute?: number;
  readonly second?: number;
  readonly nanosecond?: number;
}

/** A point in time with a time zone, like Go's time.Time. */
export class GoTime {
  constructor(
    /** Seconds since 1970. */
    readonly seconds: number = zeroSeconds,
    readonly nanoseconds: number = 0,
    readonly location: GoLocation = utc,
    /** How long the program had been running, which Go keeps for the current time and also prints. */
    readonly monotonic?: bigint,
  ) {}

  static now(): GoTime {
    const milliseconds = Date.now();
    const seconds = Math.floor(milliseconds / 1000);
    const elapsed = process.hrtime.bigint() - startTime;
    return new GoTime(seconds, (milliseconds - seconds * 1000) * 1_000_000 + Number(elapsed % 1_000_000n), getLocalZone(), elapsed);
  }

  /** Reads a clock in a time zone. Values outside their range are carried over, as in the 32nd of January. */
  static from({ year, month, day, hour = 0, minute = 0, second = 0, nanosecond = 0 }: ClockTime, location: GoLocation): GoTime {
    let seconds = toDayNumber({ year, month, day }) * secondsPerDay + hour * 3600 + minute * 60 + second;
    const { offset, start, end } = location.lookup(seconds);
    if (offset !== 0) {
      const inUtc = seconds - offset;
      seconds -= inUtc < start || inUtc >= end ? location.lookup(inUtc).offset : offset;
    }
    return new GoTime(seconds, nanosecond, location);
  }

  get isZero(): boolean {
    return this.seconds === zeroSeconds && this.nanoseconds === 0;
  }

  /** The number of the day in the time zone, and the seconds since its midnight. */
  get local(): { readonly days: number; readonly clock: number; readonly offset: number; readonly zone: string } {
    const { name, offset } = this.location.lookup(this.seconds);
    const seconds = this.seconds + offset;
    const days = Math.floor(seconds / secondsPerDay);
    return { days, clock: seconds - days * secondsPerDay, offset, zone: name };
  }

  get unixNanoseconds(): bigint {
    return BigInt(this.seconds) * nanosecondsPerSecond + BigInt(this.nanoseconds);
  }

  add(duration: bigint): GoTime {
    const total = BigInt(this.nanoseconds) + duration;
    const nanoseconds = ((total % nanosecondsPerSecond) + nanosecondsPerSecond) % nanosecondsPerSecond;
    const seconds = this.seconds + Number((total - nanoseconds) / nanosecondsPerSecond);
    return new GoTime(seconds, Number(nanoseconds), this.location, this.monotonic === undefined ? undefined : this.monotonic + duration);
  }

  addDate(years: number, months: number, days: number): GoTime {
    const { days: dayNumber, clock } = this.local;
    const { year, month, day } = fromDayNumber(dayNumber);
    return GoTime.from({ year: year + years, month: month + months, day: day + days, second: clock, nanosecond: this.nanoseconds }, this.location);
  }

  in(location: GoLocation): GoTime {
    return new GoTime(this.seconds, this.nanoseconds, location, this.monotonic);
  }

  withoutMonotonic(): GoTime {
    return new GoTime(this.seconds, this.nanoseconds, this.location);
  }

  isSameInstant(other: GoTime): boolean {
    return this.seconds === other.seconds && this.nanoseconds === other.nanoseconds;
  }

  format(layout: string): string {
    const { days, clock, offset, zone } = this.local;
    const date = fromDayNumber(days);
    return parseLayout(layout).map(({ token, text }) => {
      if (!token) return text;
      switch (text) {
        case "2006": return padNumber(date.year, 4);
        case "06": return padNumber(Math.abs(date.year) % 100);
        case "January": return monthNames[date.month - 1];
        case "Jan": return monthNames[date.month - 1]?.slice(0, 3);
        case "01": return padNumber(date.month);
        case "1": return date.month;
        case "Monday": return weekdayNames[getWeekday(days)];
        case "Mon": return weekdayNames[getWeekday(days)]?.slice(0, 3);
        case "02": return padNumber(date.day);
        case "_2": return String(date.day).padStart(2);
        case "2": return date.day;
        case "002": return padNumber(getDayOfYear(days), 3);
        case "__2": return String(getDayOfYear(days)).padStart(3);
        case "15": return padNumber(Math.floor(clock / 3600));
        case "03": return padNumber(Math.floor(clock / 3600) % 12 || 12);
        case "3": return Math.floor(clock / 3600) % 12 || 12;
        case "04": return padNumber(Math.floor(clock / 60) % 60);
        case "4": return Math.floor(clock / 60) % 60;
        case "05": return padNumber(clock % 60);
        case "5": return clock % 60;
        case "PM": return clock >= 43_200 ? "PM" : "AM";
        case "pm": return clock >= 43_200 ? "pm" : "am";
        case "MST": return zone === "" ? formatOffset("-0700", offset) : zone;
        default: return /^[.,]/u.test(text) ? formatFraction(text, this.nanoseconds) : formatOffset(text, offset);
      }
    }).join("");
  }

  toString(): string {
    const text = this.format("2006-01-02 15:04:05.999999999 -0700 MST");
    if (this.monotonic === undefined) return text;
    const elapsed = this.monotonic < 0n ? -this.monotonic : this.monotonic;
    return `${text} m=${this.monotonic < 0n ? "-" : "+"}${elapsed / nanosecondsPerSecond}.${String(elapsed % nanosecondsPerSecond).padStart(9, "0")}`;
  }

  /** The text for Go's %#v. */
  toGoSyntax(): string {
    const { days, clock } = this.local;
    const { year, month, day } = fromDayNumber(days);
    const location = this.location === utc ? "time.UTC" : this.location.name === "Local" ? "time.Local" : `time.Location(${quoteGoString(this.location.name)})`;
    const time = [Math.floor(clock / 3600), Math.floor(clock / 60) % 60, clock % 60, this.nanoseconds];
    return `time.Date(${year}, time.${monthNames[month - 1]}, ${day}, ${time.join(", ")}, ${location})`;
  }
}

const startTime = process.hrtime.bigint() - BigInt(Math.round(performance.now() * 1_000_000));

interface LayoutPart {
  readonly token: boolean;
  readonly text: string;
}

const layoutToken = /January|Jan(?![a-z])|Monday|Mon(?![a-z])|MST|0[1-6]|002|15|1|2006|2|(?<=_)2006|_2(?!006)|__2|3|4|5|PM|pm|-070000|-07:00:00|-0700|-07:00|-07|Z070000|Z07:00:00|Z0700|Z07:00|Z07|[.,](?:0+|9+)(?!\d)/gu;
const layouts = new Map<string, readonly LayoutPart[]>();

function parseLayout(layout: string): readonly LayoutPart[] {
  const known = layouts.get(layout);
  if (known) return known;
  const parts: LayoutPart[] = [];
  let start = 0;
  for (const { 0: text, index } of layout.matchAll(layoutToken)) {
    if (index > start) parts.push({ token: false, text: layout.slice(start, index) });
    parts.push({ token: true, text });
    start = index + text.length;
  }
  if (start < layout.length) parts.push({ token: false, text: layout.slice(start) });
  if (layouts.size > 1000) layouts.clear();
  layouts.set(layout, parts);
  return parts;
}

function padNumber(value: number, width = 2): string {
  return `${value < 0 ? "-" : ""}${String(Math.abs(value)).padStart(width, "0")}`;
}

function formatFraction(token: string, nanoseconds: number): string {
  const digits = padNumber(nanoseconds, 9).slice(0, token.length - 1);
  if (token.startsWith("0", 1)) return token.charAt(0) + digits;
  const significant = digits.replace(/0+$/u, "");
  return significant === "" ? "" : token.charAt(0) + significant;
}

function formatOffset(token: string, offset: number): string {
  if (token.startsWith("Z") && offset === 0) return "Z";
  const separator = token.includes(":") ? ":" : "";
  const absolute = Math.abs(offset);
  const parts = [Math.floor(absolute / 3600), Math.floor(absolute / 60) % 60, absolute % 60];
  return (offset <= -60 ? "-" : "+") + parts.slice(0, token.replaceAll(/\D/gu, "").length / 2).map((part) => padNumber(part)).join(separator);
}

/** Go's time.ParseInLocation. The location counts when the text has no time zone. */
export function parseGoTime(layout: string, source: string, location: GoLocation): GoTime {
  let rest = source;
  let isAfternoon: boolean | undefined;
  let zone: GoLocation | undefined;
  let zoneOffset: number | undefined;
  let zoneName = "";
  const found: { year: number; month?: number; day?: number; dayOfYear?: number; hour: number; minute: number; second: number; nanosecond: number } =
    { year: 0, hour: 0, minute: 0, second: 0, nanosecond: 0 };

  const fail = (reason: string): never => {
    throw new Error(`parsing time ${quoteGoTimeText(source)}${reason}`);
  };
  const failAt = (text: string, element: string): never => {
    return fail(` as ${quoteGoTimeText(layout)}: cannot parse ${quoteGoTimeText(text)} as ${quoteGoTimeText(element)}`);
  };

  const parts = parseLayout(layout);
  for (const [index, { token, text }] of parts.entries()) {
    if (!token) {
      const { matches, rest: after } = skipLiteral(rest, text);
      rest = after;
      if (!matches) failAt(rest, text);
      continue;
    }
    const hold = rest;
    const take = (pattern: RegExp): string => {
      const match = pattern.exec(rest);
      if (!match) return failAt(hold, text);
      rest = rest.slice(match[0].length);
      return match[0];
    };
    const takeNumber = (pattern: RegExp, name: string, lowest: number, highest: number): number => {
      const value = Number(take(pattern));
      if (value < lowest || value > highest) fail(`: ${name} out of range`);
      return value;
    };
    const takeName = (names: readonly string[]): number => {
      const position = names.findIndex((name) => rest.slice(0, name.length).toLowerCase() === name.toLowerCase());
      if (position < 0) failAt(hold, text);
      rest = rest.slice(names[position]?.length);
      return position;
    };
    const two = text.startsWith("0") ? /^\d\d/u : /^\d\d?/u;

    switch (text) {
      case "2006": found.year = Number(take(/^\d{4}/u)); break;
      case "06": {
        // Go also reads a sign here.
        const year = Number(take(/^(?:\d\d|[+-]\d)/u));
        found.year = year + (year >= 69 ? 1900 : 2000);
        break;
      }
      case "January": found.month = takeName(monthNames) + 1; break;
      case "Jan": found.month = takeName(monthNames.map((name) => name.slice(0, 3))) + 1; break;
      case "Monday": takeName(weekdayNames); break;
      case "Mon": takeName(weekdayNames.map((name) => name.slice(0, 3))); break;
      case "01": case "1": found.month = takeNumber(two, "month", 1, 12); break;
      case "_2": rest = rest.replace(/^ /u, ""); found.day = Number(take(/^\d\d?/u)); break;
      case "02": case "2": found.day = Number(take(two)); break;
      case "__2": rest = rest.replace(/^ {1,2}/u, ""); found.dayOfYear = Number(take(/^\d{1,3}/u)); break;
      case "002": found.dayOfYear = Number(take(/^\d{3}/u)); break;
      case "15": found.hour = takeNumber(/^\d\d?/u, "hour", 0, 23); break;
      case "03": case "3": found.hour = takeNumber(two, "hour", 0, 12); break;
      case "04": case "4": found.minute = takeNumber(two, "minute", 0, 59); break;
      case "05": case "5": {
        found.second = takeNumber(two, "second", 0, 59);
        // A fraction is fine even when the layout has none.
        const next = parts.slice(index + 1).find((part) => part.token)?.text ?? "";
        if (!/^[.,]/u.test(next) && /^[.,]\d/u.test(rest)) found.nanosecond = readFraction(take(/^[.,]\d+/u));
        break;
      }
      case "PM": isAfternoon = take(/^(?:PM|AM)/u) === "PM"; break;
      case "pm": isAfternoon = take(/^(?:pm|am)/u) === "pm"; break;
      case "MST":
        if (rest.startsWith("UTC")) {
          zone = utc;
          rest = rest.slice(3);
        } else zoneName = take(/^(?=.{3})(?:ChST|MeST|GMT(?:[+-](?:0*(?:1\d|2[0-3]|\d))(?!\d))?|[+-]0*(?:1\d|2[0-3]|\d)(?!\d)|(?:[A-Z]{4}T|[A-Z]{3}T|WITA|[A-Z]{3})(?![A-Z]))/u);
        break;
      default:
        if (/^[.,]/u.test(text)) {
          // Only nine digits count, and what stands in place of further ones doesn't matter.
          if (text.startsWith("0", 1)) found.nanosecond = readFraction(take(new RegExp(`^[.,]\\d{${Math.min(text.length - 1, 9)}}.{${Math.max(text.length - 10, 0)}}`, "su")));
          else if (/^[.,]\d/u.test(rest)) found.nanosecond = readFraction(take(/^[.,]\d+/u));
        } else if (text.startsWith("Z") && rest.startsWith("Z")) {
          rest = rest.slice(1);
          zone = utc;
        } else {
          const separator = text.includes(":") ? ":" : "";
          const count = text.replaceAll(/\D/gu, "").length / 2;
          const offset = take(new RegExp(`^.${Array.from({ length: count }, () => "..").join(separator)}`, "su"));
          const parts = offset.slice(1).match(separator === "" ? /../gsu : /..(?=:|$)/gsu) ?? [];
          const isNumber = parts.map((part) => /^\d\d$/u.test(part));
          const [hours = 0, minutes = 0, seconds = 0] = parts.map((part, position) => isNumber.slice(0, position + 1).every(Boolean) ? Number(part) : 0);
          if (seconds > 60) fail(": time zone offset second out of range");
          if (minutes > 60) fail(": time zone offset minute out of range");
          if (hours > 24) fail(": time zone offset hour out of range");
          if (!isNumber.every(Boolean) || !/^[+-]/u.test(offset)) failAt(hold, text);
          zoneOffset = ((hours * 60 + minutes) * 60 + seconds) * (offset.startsWith("-") ? -1 : 1);
        }
    }
  }
  if (rest !== "") fail(`: extra text: ${quoteGoTimeText(rest)}`);

  if (isAfternoon === true && found.hour < 12) found.hour += 12;
  else if (isAfternoon === false && found.hour === 12) found.hour = 0;
  if (found.dayOfYear !== undefined) {
    if (found.dayOfYear < 1 || found.dayOfYear > (isLeapYear(found.year) ? 366 : 365)) fail(": day-of-year out of range");
    const { month, day } = fromDayNumber(toDayNumber({ year: found.year, month: 1, day: found.dayOfYear }));
    if (found.month !== undefined && found.month !== month) fail(": day-of-year does not match month");
    if (found.day !== undefined && found.day !== day) fail(": day-of-year does not match day");
    Object.assign(found, { month, day });
  }
  const { month = 1, day = 1 } = found;
  if (day < 1 || day > getDaysInMonth(found.year, month)) fail(": day out of range");

  const clock = { ...found, month, day };
  if (zone) return GoTime.from(clock, zone);
  if (zoneOffset === undefined && zoneName === "") return GoTime.from(clock, location);
  const { seconds, nanoseconds } = GoTime.from(clock, utc);
  if (zoneOffset !== undefined) {
    const period = location.lookup(seconds - zoneOffset);
    const isLocal = period.offset === zoneOffset && (zoneName === "" || period.name === zoneName);
    return new GoTime(seconds - zoneOffset, nanoseconds, isLocal ? location : createFixedZone(zoneName, zoneOffset));
  }
  const offset = location.lookupName(zoneName, seconds);
  if (offset !== undefined) return new GoTime(seconds - offset, nanoseconds, location);
  // An unknown abbreviation counts as UTC, except for names such as "GMT+3".
  return new GoTime(seconds, nanoseconds, createFixedZone(zoneName, /^GMT./u.test(zoneName) ? Number(zoneName.slice(3)) * 3600 : 0));
}

/** Compares text with the fixed part of a layout. Any number of spaces matches any other. */
function skipLiteral(source: string, literal: string): { readonly matches: boolean; readonly rest: string } {
  let rest = source;
  for (let index = 0; index < literal.length;) {
    if (literal[index] === " ") {
      if (rest !== "" && !rest.startsWith(" ")) return { matches: false, rest };
      while (literal[index] === " ") index += 1;
      rest = rest.replace(/^ +/u, "");
    } else if (rest.charAt(0) === literal[index]) {
      rest = rest.slice(1);
      index += 1;
    } else return { matches: false, rest };
  }
  return { matches: true, rest };
}

function readFraction(text: string): number {
  return Number(text.slice(1, 10).padEnd(9, "0"));
}

/** Go's text for a time.Duration, such as "1h30m0s". */
export function formatGoDuration(nanoseconds: bigint): string {
  const sign = nanoseconds < 0n ? "-" : "";
  const value = nanoseconds < 0n ? -nanoseconds : nanoseconds;
  const divide = (divisor: bigint, digits: number): string => {
    const fraction = String(value % divisor).padStart(digits, "0").replace(/0+$/u, "");
    return fraction === "" ? "" : `.${fraction}`;
  };
  if (value === 0n) return "0s";
  if (value < 1_000n) return `${sign}${value}ns`;
  if (value < 1_000_000n) return `${sign}${value / 1_000n}${divide(1_000n, 3)}µs`;
  if (value < nanosecondsPerSecond) return `${sign}${value / 1_000_000n}${divide(1_000_000n, 6)}ms`;
  const seconds = value / nanosecondsPerSecond;
  const minutes = seconds / 60n;
  const hours = minutes / 60n;
  return `${sign}${hours > 0n ? `${hours}h` : ""}${minutes > 0n ? `${minutes % 60n}m` : ""}${seconds % 60n}${divide(nanosecondsPerSecond, 9)}s`;
}
