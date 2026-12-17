/** Daily wall-clock schedules ("03:00 in Europe/Rome") without a date library: Intl does the zone math. */

export const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The wall-clock date and time in `timeZone` at instant `ms`. */
function wallClock(ms: number, timeZone: string) {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { year: +parts.year!, month: +parts.month!, day: +parts.day!, hour: +parts.hour!, minute: +parts.minute!, second: +parts.second! };
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (e.g. +3.5h for Asia/Tehran). */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallClock(ms, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant at which the clock in `timeZone` shows the given wall time (DST gaps move it forward). */
function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const first = asUtc - offsetAt(asUtc, timeZone);
  // Re-check with the offset at the candidate itself, in case a DST change lies in between.
  return asUtc - offsetAt(first, timeZone);
}

/** First instant strictly after `afterMs` at which it is `time` ("HH:MM") in `timeZone`. */
export function nextDailyRun(afterMs: number, time: string, timeZone: string): number {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const today = wallClock(afterMs, timeZone);
  for (let addDays = 0; addDays < 3; addDays++) {
    // Date.UTC normalises day overflow (Jan 32 → Feb 1).
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + addDays));
    const candidate = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, timeZone);
    if (candidate > afterMs) return candidate;
  }
  throw new Error(`Cannot compute the next ${time} in ${timeZone}`);
}
