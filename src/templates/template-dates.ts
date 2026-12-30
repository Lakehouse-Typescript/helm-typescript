import { formatGoValue } from "../compat/go-format.js";
import { parseGoFloat } from "../compat/go-float.js";
import { parseGoDecimalInteger, parseGoDuration } from "../compat/go-parse.js";
import { quoteGoString } from "../compat/go-quote.js";
import { trimGoSpace } from "../compat/go-string.js";
import { formatGoDuration, GoTime, parseGoTime } from "../compat/time/go-time.js";
import { getLocalZone, loadLocation, utc, type GoLocation } from "../compat/time/go-time-zone.js";
import { durationType, int32Type, intType, isInteger, toBigInt, toDuration, typeOf, type GoInteger } from "../compat/go-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { define } from "./template-function.js";
import { countUnits, roundDuration, subtractTimes, truncateDuration } from "./template-methods.js";

/* The date and duration functions of sprig and Helm. */

const second = 1_000_000_000n;
const minimum = -(1n << 63n);
const maximum = (1n << 63n) - 1n;

/** Finds the time that a value stands for: a time, or seconds since 1970. Anything else means now. */
function toTime(value: unknown, acceptsInt32: boolean): GoTime {
  if (value instanceof GoTime) return value;
  const type = typeOf(value);
  if (typeof value === "bigint" || type === intType || acceptsInt32 && type === int32Type) return new GoTime(Number(toBigInt(value as GoInteger)), 0, getLocalZone());
  return GoTime.now();
}

function formatInZone(layout: string, value: unknown, zone: string): string {
  let location: GoLocation = utc;
  try {
    location = loadLocation(zone) ?? utc;
  } catch {
    // Go also uses UTC for a zone that it doesn't know.
  }
  return toTime(value, true).in(location).format(layout);
}

function modifyDate(change: string, time: GoTime): GoTime {
  return time.add(parseGoDuration(change));
}

function parseIgnoringErrors(text: string): bigint {
  try {
    return parseGoDuration(text);
  } catch {
    return 0n;
  }
}

/** Sprig's "duration" knows only text and int64. It counts seconds. */
function toSeconds(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string") return 0n;
  try {
    return parseGoDecimalInteger(value, "ParseInt");
  } catch {
    if (!/^[+-]?\d+$/u.test(value)) return 0n;
    return value.startsWith("-") ? minimum : maximum;
  }
}

const roundUnits: readonly (readonly [bigint, string])[] = [
  [second * 86_400n * 365n, "y"], [second * 86_400n * 30n, "mo"], [second * 86_400n, "d"], [second * 3600n, "h"], [second * 60n, "m"], [second, "s"],
];

function shortenDuration(value: unknown): string {
  let duration = 0n;
  if (typeof value === "string") duration = parseIgnoringErrors(value);
  else if (typeof value === "bigint") duration = value;
  else if (value instanceof GoTime) duration = subtractTimes(GoTime.now(), value);
  const size = duration < 0n ? -duration : duration;
  const unit = roundUnits.find(([length]) => size > length);
  return unit ? `${size / unit[0]}${unit[1]}` : "0s";
}

function fromSeconds(seconds: number): bigint {
  if (!Number.isFinite(seconds)) throw new Error(`invalid duration seconds: ${formatGoValue(seconds)}`);
  const limit = 2 ** 63 / 1e9;
  if (seconds > limit || seconds < -limit) throw new Error(`duration seconds overflow: ${formatGoValue(seconds)}`);
  const nanoseconds = seconds * 1e9;
  return nanoseconds >= 2 ** 63 ? minimum : BigInt(Math.trunc(nanoseconds));
}

/** Reads a duration from text such as "1h30m", or from a number of seconds. */
function readDuration(value: unknown): bigint {
  if (value === null || value === undefined) throw new Error("invalid duration");
  const type = typeOf(value);
  if (type === durationType) return toBigInt(value as GoInteger);
  if (typeof value === "string") {
    const text = trimGoSpace(value);
    if (text === "") throw new Error("empty duration");
    try {
      return parseGoDuration(text);
    } catch {
      let seconds: number;
      try {
        seconds = parseGoFloat(text);
      } catch {
        throw new Error(`could not parse duration ${quoteGoString(value)}`);
      }
      return fromSeconds(seconds);
    }
  }
  if (typeof value === "number") return fromSeconds(value);
  if (!isInteger(value)) throw new Error(`unsupported duration type ${type?.name}`);
  const seconds = toBigInt(value);
  if (seconds > maximum / second || seconds < minimum / second) throw new Error(`duration seconds overflow: ${seconds}`);
  return seconds * second;
}

/** Most of Helm's duration functions count a value that they can't read as 0. */
function defineDuration<T>(convert: (duration: bigint) => T, zero: T): TemplateFunction {
  return define(["any"], (value) => {
    let duration: bigint;
    try {
      duration = readDuration(value);
    } catch {
      return zero;
    }
    return convert(duration);
  });
}

function defineRounding(round: (duration: bigint, unit: bigint) => bigint): TemplateFunction {
  return define(["any", "any"], (value, unit) => {
    let duration = 0n;
    try {
      duration = readDuration(value);
      return toDuration(round(duration, readDuration(unit)));
    } catch {
      return toDuration(duration);
    }
  });
}

const countHours = (duration: bigint): number => countUnits(duration, 3600n * second);
const dateInZone = define(["string", "any", "string"], formatInZone);
const mustDateModify = define(["string", "time"], modifyDate);
const dateModify = define(["string", "time"], (change, time) => {
  try {
    return modifyDate(change, time);
  } catch {
    return time;
  }
});

export const dateFunctions: Readonly<Record<string, TemplateFunction>> = {
  now: define([], () => GoTime.now()),
  ago: define(["any"], (value) => formatGoDuration(roundDuration(subtractTimes(GoTime.now(), toTime(value, false)), second))),
  date: define(["string", "any"], (layout, value) => formatInZone(layout, value, "Local")),
  date_in_zone: dateInZone,
  dateInZone,
  date_modify: dateModify,
  dateModify,
  must_date_modify: mustDateModify,
  mustDateModify,
  htmlDate: define(["any"], (value) => formatInZone("2006-01-02", value, "Local")),
  htmlDateInZone: define(["any", "string"], (value, zone) => formatInZone("2006-01-02", value, zone)),
  toDate: define(["string", "string"], (layout, text) => {
    try {
      return parseGoTime(layout, text, getLocalZone());
    } catch {
      return new GoTime();
    }
  }),
  mustToDate: define(["string", "string"], (layout, text) => parseGoTime(layout, text, getLocalZone())),
  unixEpoch: define(["time"], (time) => String(time.seconds)),
  duration: define(["any"], (value) => formatGoDuration(BigInt.asIntN(64, toSeconds(value) * second))),
  durationRound: define(["any"], shortenDuration),
};

/** Helm's own functions for durations. */
export const helmDurationFunctions: Readonly<Record<string, TemplateFunction>> = {
  mustToDuration: define(["any"], (value) => toDuration(readDuration(value))),
  durationSeconds: defineDuration((duration) => countUnits(duration, second), 0),
  durationMilliseconds: defineDuration((duration) => duration / 1_000_000n, 0n),
  durationMicroseconds: defineDuration((duration) => duration / 1000n, 0n),
  durationNanoseconds: defineDuration((duration) => duration, 0n),
  durationMinutes: defineDuration((duration) => countUnits(duration, 60n * second), 0),
  durationHours: defineDuration(countHours, 0),
  durationDays: defineDuration((duration) => countHours(duration) / 24, 0),
  durationWeeks: defineDuration((duration) => countHours(duration) / 24 / 7, 0),
  durationRoundTo: defineRounding(roundDuration),
  durationTruncateTo: defineRounding(truncateDuration),
};

