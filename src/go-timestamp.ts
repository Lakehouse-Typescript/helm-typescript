/** Formats a time like Go's time.Now(): local time, up to nine decimals without trailing zeros. */
export function formatGoLocalTime(date: Date, subMillisecondNanoseconds = 0): string {
  const offset = -date.getTimezoneOffset();
  const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
  const zone = offset === 0 ? "Z" : `${offset > 0 ? "+" : "-"}${pad(Math.trunc(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  const fraction = pad(date.getMilliseconds() * 1_000_000 + subMillisecondNanoseconds, 9).replace(/0+$/u, "");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${fraction === "" ? "" : `.${fraction}`}${zone}`;
}

export function formatGoUtcTime(date: Date): string {
  return date.toISOString().replace(/\.(\d*?)0*Z$/u, (_match, digits: string) => digits === "" ? "Z" : `.${digits}Z`);
}

/** Writes an RFC 3339 time as Go does after reading it: without trailing zeros, and with "Z" for UTC. */
export function formatGoTime(text: string): string {
  const match = /^([^.,]*?)(?:[.,](\d+))?(Z|[+-]\d{2}:\d{2})$/u.exec(text);
  if (!match) return text;
  const [, time = "", fraction = "", zone = "Z"] = match;
  const digits = fraction.slice(0, 9).replace(/0+$/u, "");
  return `${time}${digits === "" ? "" : `.${digits}`}${/^[+-]00:00$/u.test(zone) ? "Z" : zone}`;
}
