/**
 * Checks wall-clock times across daylight saving changes and unusual offsets,
 * and when the app shows a reminder as next due.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { nextDue } from "../../src/components/reminder-rules";
import { instant, utcOffset, wallTime } from "../../src/lib/time-zone";
import { timeZone } from "../../src/lib/validation";

let checks = 0;
const equal = (actual: unknown, expected: unknown, label: string) => {
  assert.deepEqual(actual, expected, label);
  checks++;
};
const at = (text: string, zone: string) => {
  const [y, m, d, h, min] = text.split(/\D/).map(Number);
  return new Date(instant({ y, m, d, h, min }, zone)).toISOString().slice(0, 16);
};
const newYork = "America/New_York";
equal(at("2027-03-13 09:00", newYork), "2027-03-13T14:00", "winter");
equal(at("2027-03-14 01:59", newYork), "2027-03-14T06:59", "just before clocks go forward");
equal(
  at("2027-03-14 02:30", newYork),
  "2027-03-14T07:30",
  "a skipped time moves on by the hour (03:30)",
);
equal(at("2027-03-14 03:00", newYork), "2027-03-14T07:00", "just after");
equal(
  at("2027-11-07 01:30", newYork),
  "2027-11-07T05:30",
  "a repeated time is its first occurrence",
);
equal(at("2027-11-07 02:00", newYork), "2027-11-07T07:00", "after both");
equal(at("2027-03-14 00:30", "Asia/Kolkata"), "2027-03-13T19:00", "UTC+05:30");
equal(at("2027-04-04 01:45", "Australia/Lord_Howe"), "2027-04-03T14:45", "a half-hour change");
equal(at("2027-01-01 00:00", "Pacific/Kiritimati"), "2026-12-31T10:00", "UTC+14");
// Every hour of a year comes back from its wall-clock time, except the second of two equal ones.
for (const zone of [
  newYork,
  "Europe/London",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
  "America/St_Johns",
]) {
  let repeated = 0;
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2028, 0, 1); t += 3_600_000)
    if (instant(wallTime(t, zone), zone) !== t) repeated++;
  equal(repeated, zone === "Asia/Kolkata" ? 0 : 1, zone);
}
equal(
  [
    utcOffset("Asia/Kolkata"),
    utcOffset(newYork, Date.UTC(2027, 0, 1)),
    utcOffset(newYork, Date.UTC(2027, 6, 1)),
    utcOffset("UTC"),
  ],
  ["UTC+05:30", "UTC−05:00", "UTC−04:00", "UTC+00:00"],
  "offsets",
);

const next = (due: string, repeat: Parameters<typeof nextDue>[1], zone: string, now: string) => {
  const t = nextDue(due, repeat, zone, Date.parse(now));
  return t === null ? null : new Date(t).toISOString().slice(0, 16);
};
const daily = { every: "day", at: "09:00" };
equal(
  next("2027-03-12T14:00Z", daily, newYork, "2027-03-13T15:00Z"),
  "2027-03-14T13:00",
  "daily keeps 09:00 across the change",
);
equal(
  next("2027-03-12T14:00Z", daily, "Asia/Seoul", "2027-03-13T15:00Z"),
  "2027-03-14T00:00",
  "the same rule in another zone",
);
equal(
  next("2027-11-01T13:00Z", { every: "2d" }, newYork, "2027-11-06T00:00Z"),
  "2027-11-07T14:00",
  "every 2 days keeps its time of day",
);
equal(
  next(
    "2027-03-15T03:30Z",
    { every: "week", on: ["sun"], at: "23:30" },
    newYork,
    "2027-03-16T00:00Z",
  ),
  "2027-03-22T03:30",
  "weekdays are the zone's",
);
equal(
  next(
    "2027-03-13T19:00Z",
    { every: "day", at: "00:30", then: { every: "2h", until: "05:00" } },
    "Asia/Kolkata",
    "2027-03-14T22:00Z",
  ),
  "2027-03-14T23:00",
  "within the day at UTC+05:30",
);
equal(
  next("2027-03-12T14:00Z", { ...daily, until: "2027-03-13T00:00Z" }, newYork, "2027-03-13T15:00Z"),
  null,
  "ended",
);

const valid = (name: string) => timeZone.safeParse(name).success;
equal(
  [
    "Asia/Seoul",
    "America/New_York",
    "UTC",
    "Asia/Kolkata",
    "Asia/Calcutta",
    "Europe/Kyiv",
    "America/Argentina/Buenos_Aires",
  ].filter((name) => !valid(name)),
  [],
  "zone names",
);
equal(
  ["", "Asia/Hanoi", "asia/seoul", "ASIA/SEOUL", "+09:00", "UTC+9", " Asia/Seoul", "Seoul"].filter(
    valid,
  ),
  [],
  "other text",
);
console.log(`Time zone checks: ${checks} passed, 0 failed`);
