type LayoutPart = { kind: "literal"; text: string } | { kind: "token"; text: string };

type TimeFields = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  nanosecond: number;
  offsetMinutes: number;
  weekday: number;
  zoneName: string;
};

const layoutTokens = [
  "January", "Monday", "2006", "Z07:00:00", "-07:00:00", "Z070000", "-070000", "Z07:00", "-07:00", "Z0700", "-0700",
  "002", "__2", "MST", "Jan", "Mon", "Z07", "-07", "PM", "pm", "06", "01", "02", "03", "04", "05", "15", "_2", "1", "2", "3", "4", "5",
].sort((left, right) => right.length - left.length);

const monthsShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthsLong = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const weekdaysShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const weekdaysLong = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const parsedSubmillisecondNanoseconds = new WeakMap<Date, number>();
const parsedTimeOffsets = new WeakMap<Date, number>();

export function getGoTimeFields(date: Date): TimeFields {
  const offset = parsedTimeOffsets.get(date);
  if (offset === undefined) return getTimeFields(date);
  const fields = getTimeFields(new Date(date.getTime() + offset * 60_000), "UTC");
  return { ...fields, nanosecond: fields.nanosecond + (parsedSubmillisecondNanoseconds.get(date) ?? 0), offsetMinutes: offset, zoneName: offset === 0 ? "UTC" : "" };
}

export function goDateUTC(date: Date): Date {
  const result = new Date(date.getTime());
  parsedTimeOffsets.set(result, 0);
  parsedSubmillisecondNanoseconds.set(result, parsedSubmillisecondNanoseconds.get(date) ?? 0);
  return result;
}

function tokenizeLayout(layout: string): LayoutPart[] {
  const parts: LayoutPart[] = [];
  let literal = "";
  let index = 0;
  while (index < layout.length) {
    const character = layout[index] ?? "";
    if (character === "." || character === ",") {
      const fraction = /^(?:\.0{1,9}|\.9{1,9}|,0{1,9}|,9{1,9})/u.exec(layout.slice(index))?.[0];
      if (fraction) {
        if (literal) parts.push({ kind: "literal", text: literal });
        literal = "";
        parts.push({ kind: "token", text: fraction });
        index += fraction.length;
        continue;
      }
    }
    const token = layoutTokens.find((candidate) => layout.startsWith(candidate, index));
    if (token) {
      if (literal) parts.push({ kind: "literal", text: literal });
      literal = "";
      parts.push({ kind: "token", text: token });
      index += token.length;
      continue;
    }
    literal += character;
    index += character.length || 1;
  }
  if (literal) parts.push({ kind: "literal", text: literal });
  return parts;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function tokenPattern(token: string): string {
  if (token.startsWith(".") || token.startsWith(",")) return escapeRegex(token[0] ?? ".") + "(\\d{1,9})";
  if (token === "2006") return "(\\d{4})";
  if (token === "06") return "(\\d{2})";
  if (token === "January") return "([A-Za-z]+)";
  if (token === "Jan") return "([A-Za-z]{3})";
  if (token === "Monday") return "([A-Za-z]+)";
  if (token === "Mon") return "([A-Za-z]{3})";
  if (token === "PM" || token === "pm") return "([AaPp][Mm])";
  if (token === "MST") return "([A-Za-z]{1,5}|GMT[+-]\\d{1,2}(?::?\\d{2})?)";
  if (token === "_2") return "( ?\\d{1,2})";
  if (token === "__2") return "( {0,2}\\d{1,3})";
  if (token === "002") return "(\\d{3})";
  if (token.startsWith("Z") || token.startsWith("-")) {
    const components = token.slice(1).split(":");
    const offset = "[+-]" + components.map((component) => `\\d{${component.length}}`).join(escapeRegex(components.length > 1 ? ":" : ""));
    return "(" + (token.startsWith("Z") ? "Z|" : "") + offset + ")";
  }
  if (["01", "02", "03", "04", "05"].includes(token)) return "(\\d{2})";
  if (["1", "2", "3", "4", "5", "15"].includes(token)) return "(\\d{1,2})";
  return "()";
}

function formatToken(token: string, fields: TimeFields, fractionDigits: number): string {
  const year = fields.year < 0 ? "-" + String(Math.abs(fields.year)).padStart(4, "0") : String(fields.year).padStart(4, "0");
  const hour12 = fields.hour % 12 || 12;
  if (token === "2006") return year;
  if (token === "06") return String(Math.abs(fields.year) % 100).padStart(2, "0");
  if (token === "January") return monthsLong[fields.month - 1] ?? "";
  if (token === "Jan") return monthsShort[fields.month - 1] ?? "";
  if (token === "Monday") return weekdaysLong[fields.weekday] ?? "";
  if (token === "Mon") return weekdaysShort[fields.weekday] ?? "";
  if (token === "01") return String(fields.month).padStart(2, "0");
  if (token === "1") return String(fields.month);
  if (token === "02") return String(fields.day).padStart(2, "0");
  if (token === "2") return String(fields.day);
  if (token === "_2") return String(fields.day).padStart(2, " ");
  if (token === "002" || token === "__2") {
    const dayOfYear = Math.floor((createUtcDate(fields.year, fields.month, fields.day, 0, 0, 0, 0).getTime() - createUtcDate(fields.year, 1, 1, 0, 0, 0, 0).getTime()) / 86_400_000) + 1;
    return String(dayOfYear).padStart(3, token === "__2" ? " " : "0");
  }
  if (token === "15") return String(fields.hour).padStart(2, "0");
  if (token === "3") return String(hour12);
  if (token === "03") return String(hour12).padStart(2, "0");
  if (token === "04") return String(fields.minute).padStart(2, "0");
  if (token === "4") return String(fields.minute);
  if (token === "05") return String(fields.second).padStart(2, "0");
  if (token === "5") return String(fields.second);
  if (token === "PM") return fields.hour >= 12 ? "PM" : "AM";
  if (token === "pm") return fields.hour >= 12 ? "pm" : "am";
  if (token === "MST") return fields.zoneName;
  if (token.startsWith(".") || token.startsWith(",")) {
    const zeroPadded = String(fields.nanosecond).padStart(9, "0");
    let fraction = zeroPadded.slice(0, fractionDigits);
    if (token.includes("9")) fraction = fraction.replace(/0+$/u, "");
    return fraction ? (token[0] ?? ".") + fraction : "";
  }
  if (token.startsWith("Z") || token.startsWith("-")) return formatOffset(token, fields.offsetMinutes);
  return token;
}

function formatOffset(token: string, offsetMinutes: number): string {
  const isZulu = token.startsWith("Z");
  if (isZulu && offsetMinutes === 0) return "Z";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(offsetMinutes);
  const hours = String(Math.trunc(absolute / 60)).padStart(2, "0");
  const minutes = String(absolute % 60).padStart(2, "0");
  const seconds = "00";
  const colonized = token.includes(":");
  const components = token.slice(1).split(":");
  const hasSeconds = components.length === 3 || components.length === 1 && (components[0]?.length ?? 0) === 6;
  if (hasSeconds) return sign + hours + (colonized ? ":" : "") + minutes + (colonized ? ":" : "") + seconds;
  const hasMinutes = components.length > 1 || (components[0]?.length ?? 0) >= 4;
  return sign + hours + (hasMinutes ? (colonized ? ":" : "") + minutes : "");
}

function getTimeFields(date: Date, timeZone?: string): TimeFields {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric", month: "2-digit", day: "2-digit", weekday: "long", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  };
  if (timeZone !== undefined) options.timeZone = timeZone;
  const parts = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", options).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === type)?.value ?? "0";
  let year = Number(part("year"));
  if (parts.find((item) => item.type === "era")?.value === "BC") year = 1 - year;
  const month = Number(part("month"));
  const day = Number(part("day"));
  const hour = Number(part("hour")) % 24;
  const minute = Number(part("minute"));
  const second = Number(part("second"));
  const wallClock = createUtcDate(year, month, day, hour, minute, second, 0).getTime();
  const instant = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((wallClock - instant) / 60_000);
  const weekday = weekdaysLong.indexOf(part("weekday"));
  return {
    year, month, day, hour, minute, second,
    nanosecond: date.getUTCMilliseconds() * 1_000_000 + (parsedSubmillisecondNanoseconds.get(date) ?? 0),
    offsetMinutes,
    weekday: weekday < 0 ? 0 : weekday,
    zoneName: timeZoneName(date, timeZone, offsetMinutes),
  };
}

function timeZoneName(date: Date, timeZone: string | undefined, offsetMinutes: number): string {
  for (const locale of ["en-US", "en-GB"]) {
    const options: Intl.DateTimeFormatOptions = { hour: "numeric", timeZoneName: "short" };
    if (timeZone !== undefined) options.timeZone = timeZone;
    const value = new Intl.DateTimeFormat(locale, options).formatToParts(date).find((item) => item.type === "timeZoneName")?.value;
    if (value && /^[A-Z]{2,5}$/u.test(value)) return value;
    const longOptions: Intl.DateTimeFormatOptions = { hour: "numeric", timeZoneName: "long" };
    if (timeZone !== undefined) longOptions.timeZone = timeZone;
    const longValue = new Intl.DateTimeFormat(locale, longOptions).formatToParts(date).find((item) => item.type === "timeZoneName")?.value;
    if (longValue) {
      const knownNames: Readonly<Record<string, string>> = {
        "Central European Standard Time": "CET", "Central European Summer Time": "CEST",
        "Eastern Standard Time": "EST", "Eastern Daylight Time": "EDT",
        "Central Standard Time": "CST", "Central Daylight Time": "CDT",
        "Mountain Standard Time": "MST", "Mountain Daylight Time": "MDT",
        "Pacific Standard Time": "PST", "Pacific Daylight Time": "PDT",
      };
      const known = knownNames[longValue];
      if (known) return known;
      const words = longValue.replace(/\s+Time$/u, "").split(/\s+/u).filter(Boolean);
      const abbreviation = words.map((word) => word[0] ?? "").join("") + (longValue.endsWith(" Time") ? "T" : "");
      if (/^[A-Z]{2,6}$/u.test(abbreviation)) return abbreviation;
    }
  }
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(offsetMinutes);
  return "GMT" + sign + String(Math.trunc(absolute / 60)).padStart(2, "0") + String(absolute % 60).padStart(2, "0");
}

function resolveTimeZone(zone: string | undefined): string | undefined {
  if (zone === undefined || zone === "Local") return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

function makeDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === "number") return new Date(value * 1000);
  return new Date(String(value ?? ""));
}

export function formatGoDate(layout: string, value: unknown, zone?: string): string {
  const date = makeDate(value);
  if (!Number.isFinite(date.getTime())) return "";
  const fields = zone === undefined ? getGoTimeFields(date) : getTimeFields(date, resolveTimeZone(zone));
  return tokenizeLayout(layout).map((part) => {
    if (part.kind === "literal") return part.text;
    const fractionLength = part.text.match(/[09]+$/u)?.[0]?.length ?? 0;
    return formatToken(part.text, fields, fractionLength);
  }).join("");
}

export function addGoDateDuration(date: Date, durationMilliseconds: number): Date {
  const wholeMilliseconds = Math.trunc(durationMilliseconds);
  const fractionalNanoseconds = Math.round((durationMilliseconds - wholeMilliseconds) * 1_000_000);
  const combinedNanoseconds = (parsedSubmillisecondNanoseconds.get(date) ?? 0) + fractionalNanoseconds;
  const millisecondCarry = Math.floor(combinedNanoseconds / 1_000_000);
  const remainderNanoseconds = combinedNanoseconds - millisecondCarry * 1_000_000;
  const result = new Date(date.getTime() + wholeMilliseconds + millisecondCarry);
  parsedSubmillisecondNanoseconds.set(result, remainderNanoseconds);
  const offset = parsedTimeOffsets.get(date);
  if (offset !== undefined) parsedTimeOffsets.set(result, offset);
  return result;
}

export function parseGoDate(layout: string, value: string, must: boolean): Date {
  const parts = tokenizeLayout(layout);
  const groups: string[] = [];
  let pattern = "^";
  for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
    const part = parts[partIndex];
    if (!part) continue;
    if (part.kind === "literal") pattern += escapeRegex(part.text);
    else {
      pattern += tokenPattern(part.text);
      groups.push(part.text);
      const next = parts[partIndex + 1];
      const nextIsFraction = next?.kind === "token" && (next.text.startsWith(".") || next.text.startsWith(","));
      if ((part.text === "05" || part.text === "5") && !nextIsFraction) {
        pattern += "(?:[.,](\\d{1,9}))?";
        groups.push("implicitFraction");
      }
    }
  }
  pattern += "$";
  const match = new RegExp(pattern, "iu").exec(value);
  const fail = (): Date => {
    if (must) throw new Error(`cannot parse date ${JSON.stringify(value)} with layout ${JSON.stringify(layout)}`);
    return zeroDate();
  };
  if (!match) return fail();

  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let nanosecond = 0;
  let hourIs12 = false;
  let meridiem = "";
  let dayOfYear: number | undefined;
  let numericOffset: number | undefined;
  let abbreviationOffset: number | undefined;
  let zoneAbbreviation: string | undefined;
  let monthWasSet = false;
  let dayWasSet = false;
  let groupIndex = 0;

  for (const token of groups) {
    const captured = match[++groupIndex] ?? "";
    const number = Number(captured.trim());
    if (token === "2006") year = number;
    else if (token === "06") year = number >= 69 ? 1900 + number : 2000 + number;
    else if (token === "January" || token === "Jan") {
      const matchIndex = (token === "January" ? monthsLong : monthsShort).findIndex((name) => name.toLowerCase() === captured.toLowerCase());
      if (matchIndex < 0) return fail();
      month = matchIndex + 1;
      monthWasSet = true;
    } else if (token === "01" || token === "1") {
      month = number;
      monthWasSet = true;
    } else if (token === "002" || token === "__2") dayOfYear = number;
    else if (token === "02" || token === "2" || token === "_2") {
      day = number;
      dayWasSet = true;
    } else if (token === "15") hour = number;
    else if (token === "03" || token === "3") {
      hour = number;
      hourIs12 = true;
    } else if (token === "04" || token === "4") minute = number;
    else if (token === "05" || token === "5") second = number;
    else if (token === "PM" || token === "pm") meridiem = captured.toLowerCase();
    else if (token === "MST") {
      zoneAbbreviation = captured;
      abbreviationOffset = parseZoneOffset(captured);
    }
    else if (token.startsWith(".") || token.startsWith(",") || token === "implicitFraction") {
      nanosecond = captured ? Number((captured + "000000000").slice(0, 9)) : 0;
    }
    else if (token.startsWith("Z") || token.startsWith("-")) {
      numericOffset = parseNumericOffset(captured);
      if (numericOffset === undefined) return fail();
    }
  }

  if (dayOfYear !== undefined && !monthWasSet && !dayWasSet) {
    const maxDay = isLeapYear(year) ? 366 : 365;
    if (dayOfYear < 1 || dayOfYear > maxDay) return fail();
    const date = createUtcDate(year, 1, dayOfYear, 0, 0, 0, 0);
    month = date.getUTCMonth() + 1;
    day = date.getUTCDate();
  }
  if (hourIs12) {
    if (hour < 1 || hour > 12) return fail();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
  }
  const millisecond = Math.trunc(nanosecond / 1_000_000);
  if (!validDateFields(year, month, day, hour, minute, second, millisecond)) return fail();
  let date: Date;
  if (numericOffset !== undefined) {
    date = createUtcDate(year, month, day, hour, minute, second, millisecond - numericOffset * 60_000);
  } else if (zoneAbbreviation !== undefined) {
    const localDate = createLocalDate(year, month, day, hour, minute, second, millisecond);
    const abbreviation = zoneAbbreviation.toUpperCase();
    const localZoneNames = [
      getTimeFields(localDate).zoneName,
      getTimeFields(createLocalDate(year, 1, 15, 12, 0, 0, 0)).zoneName,
      getTimeFields(createLocalDate(year, 7, 15, 12, 0, 0, 0)).zoneName,
    ].map((name) => name.toUpperCase());
    if (localZoneNames.includes(abbreviation)) date = localDate;
    else if (abbreviationOffset !== undefined) date = createUtcDate(year, month, day, hour, minute, second, millisecond - abbreviationOffset * 60_000);
    else date = createUtcDate(year, month, day, hour, minute, second, millisecond);
  } else {
    date = createLocalDate(year, month, day, hour, minute, second, millisecond);
  }
  parsedSubmillisecondNanoseconds.set(date, nanosecond % 1_000_000);
  if (numericOffset !== undefined) parsedTimeOffsets.set(date, numericOffset);
  else if (zoneAbbreviation !== undefined && abbreviationOffset !== undefined) parsedTimeOffsets.set(date, abbreviationOffset);
  return date;
}

function parseNumericOffset(value: string): number | undefined {
  if (value === "Z") return 0;
  const match = /^([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$/u.exec(value);
  if (!match) return undefined;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return undefined;
  return sign * (hours * 60 + minutes + seconds / 60);
}

function parseZoneOffset(value: string): number | undefined {
  const numeric = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/iu.exec(value);
  if (numeric) {
    const sign = numeric[1] === "-" ? -1 : 1;
    return sign * (Number(numeric[2]) * 60 + Number(numeric[3] ?? 0));
  }
  return undefined;
}

function validDateFields(year: number, month: number, day: number, hour: number, minute: number, second: number, millisecond: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false;
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59 && millisecond >= 0 && millisecond <= 999;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function createUtcDate(year: number, month: number, day: number, hour: number, minute: number, second: number, millisecond: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date;
}

function createLocalDate(year: number, month: number, day: number, hour: number, minute: number, second: number, millisecond: number): Date {
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, millisecond);
  return date;
}

function zeroDate(): Date {
  return createUtcDate(1, 1, 1, 0, 0, 0, 0);
}
