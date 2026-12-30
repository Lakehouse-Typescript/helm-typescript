import { fromDayNumber, getDayOfYear, getWeekday, secondsPerDay } from "../compat/time/go-calendar.js";
import { formatGoDuration, GoTime } from "../compat/time/go-time.js";
import { getLocalZone, utc, type GoLocation } from "../compat/time/go-time-zone.js";
import {
  durationMethods, GoInteger, GoStruct, locationType, monthMethods, monthType, timeMethods, toBigInt, toDuration, toInt, weekdayMethods, weekdayType,
  type GoFunction, type GoType,
} from "../compat/go-values.js";
import { defineMethod } from "./template-function.js";

/* The methods that templates can call on times and durations, as in {{ now.Year }}. */

const second = 1_000_000_000n;
const day = BigInt(secondsPerDay) * second;
const minimum = -(1n << 63n);
const maximum = (1n << 63n) - 1n;
/** Go counts from the start of the year 1 when it rounds a time. */
const yearOne = -62_135_596_800n * second;

export function clampDuration(nanoseconds: bigint): bigint {
  return nanoseconds < minimum ? minimum : nanoseconds > maximum ? maximum : nanoseconds;
}

/** Rounds to the nearest multiple of a unit, and halves away from zero. */
export function roundDuration(duration: bigint, unit: bigint): bigint {
  if (unit <= 0n) return duration;
  const rest = duration % unit;
  if (duration < 0n) return -rest - rest < unit ? duration - rest : clampDuration(duration - rest - unit);
  return rest + rest < unit ? duration - rest : clampDuration(duration - rest + unit);
}

export function truncateDuration(duration: bigint, unit: bigint): bigint {
  return unit <= 0n ? duration : duration - duration % unit;
}

/** Go divides the whole units and the rest apart, which gives other digits than one division. */
export function countUnits(duration: bigint, unit: bigint): number {
  return Number(duration / unit) + Number(duration % unit) / Number(unit);
}

/** The time from one point to another, by the clock that never jumps if both have one. */
export function subtractTimes(left: GoTime, right: GoTime): bigint {
  if (left.monotonic !== undefined && right.monotonic !== undefined) return clampDuration(left.monotonic - right.monotonic);
  return clampDuration(left.unixNanoseconds - right.unixNanoseconds);
}

function compareTimes(left: GoTime, right: GoTime): number {
  const [first, last] = left.monotonic !== undefined && right.monotonic !== undefined
    ? [left.monotonic, right.monotonic]
    : [left.unixNanoseconds, right.unixNanoseconds];
  return first < last ? -1 : first > last ? 1 : 0;
}

function roundTime(value: GoTime, unit: bigint, isTruncated: boolean): GoTime {
  const time = value.withoutMonotonic();
  if (unit <= 0n) return time;
  const rest = ((time.unixNanoseconds - yearOne) % unit + unit) % unit;
  return time.add(isTruncated || rest + rest < unit ? -rest : unit - rest);
}

const createLocation = (location: GoLocation): GoStruct => new GoStruct(locationType, { name: location.name });
const ofType = (value: number, type: GoType): GoInteger => new GoInteger(BigInt(value), type);
const defineTimeMethod = (read: (time: GoTime) => unknown): GoFunction => defineMethod([], read);

Object.assign(timeMethods, {
  Year: defineTimeMethod((time) => toInt(fromDayNumber(time.local.days).year)),
  Month: defineTimeMethod((time) => ofType(fromDayNumber(time.local.days).month, monthType)),
  Day: defineTimeMethod((time) => toInt(fromDayNumber(time.local.days).day)),
  YearDay: defineTimeMethod((time) => toInt(getDayOfYear(time.local.days))),
  Weekday: defineTimeMethod((time) => ofType(getWeekday(time.local.days), weekdayType)),
  Hour: defineTimeMethod((time) => toInt(Math.floor(time.local.clock / 3600))),
  Minute: defineTimeMethod((time) => toInt(Math.floor(time.local.clock / 60) % 60)),
  Second: defineTimeMethod((time) => toInt(time.local.clock % 60)),
  Nanosecond: defineTimeMethod((time) => toInt(time.nanoseconds)),
  Unix: defineTimeMethod((time) => BigInt(time.seconds)),
  UnixMilli: defineTimeMethod((time) => BigInt(time.seconds) * 1000n + BigInt(time.nanoseconds) / 1_000_000n),
  UnixMicro: defineTimeMethod((time) => BigInt(time.seconds) * 1_000_000n + BigInt(time.nanoseconds) / 1000n),
  UnixNano: defineTimeMethod((time) => BigInt.asIntN(64, time.unixNanoseconds)),
  UTC: defineTimeMethod((time) => time.in(utc)),
  Local: defineTimeMethod((time) => time.in(getLocalZone())),
  Location: defineTimeMethod((time) => createLocation(time.location)),
  IsZero: defineTimeMethod((time) => time.isZero),
  String: defineTimeMethod((time) => time.toString()),
  GoString: defineTimeMethod((time) => time.toGoSyntax()),
  Format: defineMethod(["string"], (time: GoTime, layout) => time.format(layout)),
  Add: defineMethod(["duration"], (time: GoTime, duration) => time.add(duration)),
  AddDate: defineMethod(["int", "int", "int"], (time: GoTime, years, months, days) => time.addDate(years, months, days)),
  Sub: defineMethod(["time"], (time: GoTime, other) => toDuration(subtractTimes(time, other))),
  Round: defineMethod(["duration"], (time: GoTime, unit) => roundTime(time, unit, false)),
  Truncate: defineMethod(["duration"], (time: GoTime, unit) => roundTime(time, unit, true)),
  Equal: defineMethod(["time"], (time: GoTime, other) => compareTimes(time, other) === 0),
  Before: defineMethod(["time"], (time: GoTime, other) => compareTimes(time, other) < 0),
  After: defineMethod(["time"], (time: GoTime, other) => compareTimes(time, other) > 0),
  Compare: defineMethod(["time"], (time: GoTime, other) => toInt(compareTimes(time, other))),
});

const defineDurationMethod = (read: (duration: bigint) => unknown): GoFunction => defineMethod([], (duration: GoInteger) => read(toBigInt(duration)));

Object.assign(durationMethods, {
  Nanoseconds: defineDurationMethod((duration) => duration),
  Microseconds: defineDurationMethod((duration) => duration / 1000n),
  Milliseconds: defineDurationMethod((duration) => duration / 1_000_000n),
  Seconds: defineDurationMethod((duration) => countUnits(duration, second)),
  Minutes: defineDurationMethod((duration) => countUnits(duration, 60n * second)),
  Hours: defineDurationMethod((duration) => countUnits(duration, day / 24n)),
  Abs: defineDurationMethod((duration) => toDuration(clampDuration(duration < 0n ? -duration : duration))),
  String: defineDurationMethod(formatGoDuration),
  Round: defineMethod(["duration"], (duration: GoInteger, unit) => toDuration(roundDuration(duration.value, unit))),
  Truncate: defineMethod(["duration"], (duration: GoInteger, unit) => toDuration(truncateDuration(duration.value, unit))),
});

const textMethod = (type: GoType): GoFunction => defineMethod([], (value) => type.toText?.(value as never));

Object.assign(monthMethods, { String: textMethod(monthType) });
Object.assign(weekdayMethods, { String: textMethod(weekdayType) });
