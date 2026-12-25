/** Wall-clock times in an IANA time zone, for the server and the browser app alike. Without a zone, the reader's own. */
const DAY_MS = 86_400_000;
const formats = new Map<string | undefined, Intl.DateTimeFormat>();
export type WallTime = { y: number; m: number; d: number; h: number; min: number };
export const pad = (n: number) => String(n).padStart(2, "0");

/** The calendar date, time of day and weekday (mon–sun) of an instant. */
export function wallTime(at: number | string, timeZone?: string): WallTime & { day: string } {
  let format = formats.get(timeZone);
  if (!format)
    formats.set(
      timeZone,
      (format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
        hourCycle: "h23",
      })),
    );
  const p = Object.fromEntries(
    format
      .formatToParts(typeof at === "string" ? Date.parse(at) : at)
      .map((x) => [x.type, x.value]),
  );
  return {
    y: +p.year,
    m: +p.month,
    d: +p.day,
    h: +p.hour,
    min: +p.minute,
    day: p.weekday.toLowerCase(),
  };
}
const asUtc = (t: WallTime) => Date.UTC(t.y, t.m - 1, t.d, t.h, t.min);
/** How far the zone is ahead of UTC at an instant, in ms. */
const offset = (at: number, timeZone?: string) =>
  asUtc(wallTime(at, timeZone)) - Math.floor(at / 60_000) * 60_000;

/**
 * The instant of a wall-clock time. When clocks go back and it happens twice,
 * the first; when they go forward and it is skipped, as much later as they moved.
 */
export function instant(t: WallTime, timeZone?: string) {
  const utc = asUtc(t);
  const [before, after] = [
    utc - offset(utc - DAY_MS, timeZone),
    utc - offset(utc + DAY_MS, timeZone),
  ];
  const exact = (at: number) => asUtc(wallTime(at, timeZone)) === utc;
  return !exact(before) && exact(after) ? after : before;
}

/** Days since the epoch of a calendar date. */
export const dayNumber = (t: { y: number; m: number; d: number }) =>
  Date.UTC(t.y, t.m - 1, t.d) / DAY_MS;
/** YYYY-MM-DD */
export const dateText = (t: WallTime) => `${String(t.y).padStart(4, "0")}-${pad(t.m)}-${pad(t.d)}`;
/** HH:MM */
export const clockText = (t: WallTime) => `${pad(t.h)}:${pad(t.min)}`;
/** The zone's offset at an instant, e.g. "UTC+05:30". */
export function utcOffset(timeZone: string, at = Date.now()) {
  const minutes = Math.round(offset(at, timeZone) / 60_000),
    size = Math.abs(minutes);
  return `UTC${minutes < 0 ? "−" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}
