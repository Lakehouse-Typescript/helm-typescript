import { GoTime, parseGoTime, rfc3339Nano } from "../compat/time/go-time.js";
import { getLocalZone } from "../compat/time/go-time-zone.js";

/** The way in which most of Helm's tables show a time. */
export const ansiTime = "Mon Jan _2 15:04:05 2006";

export function isZeroReleaseTime(value: string | undefined): boolean {
  return value === undefined || value === "" || /^0001-01-01T00:00:00(?:\.0+)?(?:Z|\+00:00)$/u.test(value);
}

/** Writes the time of a release in a layout of Go, or with all its details. A missing time is that of Go's empty time. */
export function formatReleaseTime(value: string | undefined, layout?: string): string {
  let time = new GoTime();
  if (value !== undefined && value !== "") {
    try {
      time = parseGoTime(rfc3339Nano, value, getLocalZone());
    } catch {
      return value;
    }
  }
  return layout ? time.format(layout) : time.toString();
}
