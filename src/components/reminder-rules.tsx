"use client";
import { Icon } from "./icon";
import { Select } from "./select";
import {
  clockText as clockOfWall,
  dateText,
  dayNumber,
  instant,
  pad,
  wallTime,
} from "@/lib/time-zone";

/**
 * Reminder repeat rules and before-due steps, as stored by the API.
 * due_at is the first occurrence; times of day are read in the
 * account's time zone. Relay only stores these; agents decide when to alert.
 */
export type Repeat = {
  every: string;
  on?: string[];
  at?: string;
  then?: { every: string; until?: string };
  time_zone?: string;
  until?: string | null;
};
export type Stage = { starting: string; every: string };
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const DAY_LABEL: Record<string, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};
const UNIT_MINUTES: Record<string, number> = { m: 1, h: 60, d: 1440 };
/** Minutes in a span like "30m", "2h" or "1d"; NaN when the number is missing. */
const minutes = (s: string) =>
  /^[1-9][0-9]{0,3}[mhd]$/.test(s) ? Number(s.slice(0, -1)) * UNIT_MINUTES[s.slice(-1)] : NaN;

const DAY_MS = 86_400_000;
/** "HH:MM" of an instant. */
const clockOf = (at: number | string, timeZone: string) => clockOfWall(wallTime(at, timeZone));

/**
 * The next time this reminder comes due at or after now, or null when its
 * repeat has ended. Daily and weekly rules ring at "at" from due_at's day;
 * day intervals ring at due_at's time every N days; then rings again within
 * each of those days. Minute and hour intervals count from due_at. For
 * display only; agents decide alerts.
 */
export function nextDue(
  dueAt: string,
  repeat: Repeat | null,
  timeZone: string,
  now = Date.now(),
): number | null {
  const first = Date.parse(dueAt);
  const until = repeat?.until ? Date.parse(repeat.until) : Infinity;
  if (!repeat) return first <= until ? first : null;
  let next: number | null = null;
  const daily = repeat.every === "day" || repeat.every === "week";
  if (daily || repeat.every.endsWith("d")) {
    const f = wallTime(first, timeZone);
    const [h, min] = daily && repeat.at ? repeat.at.split(":").map(Number) : [f.h, f.min];
    const [lastH, lastMin] = (repeat.then?.until ?? "23:59").split(":").map(Number);
    const step = repeat.then ? minutes(repeat.then.every) * 60_000 : 0;
    const everyDays = daily ? 1 : Number(repeat.every.slice(0, -1));
    const earliest = Math.max(now, first - 60_000);
    // The first day that can still ring, moved forward onto the rule's day grid.
    let day = Math.max(dayNumber(wallTime(earliest, timeZone)), dayNumber(f));
    day += (everyDays - ((day - dayNumber(f)) % everyDays)) % everyDays;
    for (let i = 0; i < 15 && next === null; i++, day += everyDays) {
      const date = new Date(day * DAY_MS),
        y = date.getUTCFullYear(),
        m = date.getUTCMonth() + 1,
        d = date.getUTCDate();
      const start = instant({ y, m, d, h, min }, timeZone);
      if (
        repeat.every === "week" &&
        !(repeat.on ?? [f.day]).includes(DAYS[(date.getUTCDay() + 6) % 7])
      )
        continue;
      if (start >= earliest) next = start;
      else if (step) {
        const t = start + Math.ceil((earliest - start) / step) * step;
        if (t <= instant({ y, m, d, h: lastH, min: lastMin }, timeZone)) next = t;
      }
    }
  } else {
    const step = minutes(repeat.every) * 60_000;
    next = first >= now ? first : first + Math.ceil((now - first) / step) * step;
  }
  return next !== null && next <= until ? next : null;
}

const span = (s: string) => {
  const n = Number(s.slice(0, -1)),
    u = s.slice(-1);
  return u === "m" ? `${n} min` : u === "h" ? `${n} h` : `${n} ${n === 1 ? "day" : "days"}`;
};
/** MM-DD, with the year when it is not this year, and the time unless it is 23:59. */
function shortDay(t: number, timeZone: string) {
  const p = wallTime(t, timeZone),
    year = wallTime(Date.now(), timeZone).y;
  const day = p.y === year ? dateText(p).slice(5) : dateText(p);
  const time = clockOfWall(p);
  return time === "23:59" ? day : `${day} ${time}`;
}
/**
 * A short line for the list, e.g. "Mon, Thu · 09:00–18:00 every 1 h · until
 * 12-06". The list's Next tag already shows when it rings next, so the start
 * and time zone (always the account's) are left out; the full server
 * summary is the line's tooltip.
 */
export function ruleLine(
  dueAt: string | null,
  repeat: Repeat | null | undefined,
  stages: Stage[] | null | undefined,
  timeZone: string,
): string | null {
  const bits: string[] = [];
  if (repeat) {
    const daily = repeat.every === "day" || repeat.every === "week";
    const start = daily && repeat.at ? repeat.at : dueAt ? clockOf(dueAt, timeZone) : "";
    const days =
      repeat.every === "day"
        ? "Every day"
        : repeat.every === "week"
          ? (repeat.on ?? []).map((d) => DAY_LABEL[d]).join(", ")
          : `Every ${span(repeat.every)}`;
    if (repeat.then)
      bits.push(
        `${days} · ${start}–${repeat.then.until ?? "23:59"} every ${span(repeat.then.every)}`,
      );
    else bits.push(daily || repeat.every.endsWith("d") ? `${days} · ${start}` : days);
    if (repeat.until) bits.push(`until ${shortDay(Date.parse(repeat.until), timeZone)}`);
  }
  if (stages?.length)
    bits.push(
      [...stages]
        .sort((a, b) => minutes(b.starting) - minutes(a.starting))
        .map((s) => `from ${span(s.starting)} before every ${span(s.every)}`)
        .join(", "),
    );
  return bits.length ? bits.join(" · ") : null;
}

// ---- The form's view of a repeat rule --------------------------------------
type Kind = "none" | "day" | "week" | "m" | "h" | "d";
type Clock = { h: string; min: string };
/**
 * Everything the repeat fields can show, kept as typed so a half-entered
 * time stays on screen. ownTime: daily/weekly reminders ring at "at" instead
 * of the When time. within: rules on whole days ring again every
 * withinAmount withinUnit up to withinUntil (blank: the end of the day).
 * ends: the rule stops at endDay endAt.
 */
export type RepeatDraft = {
  kind: Kind;
  amount: string;
  on: string[];
  ownTime: boolean;
  at: Clock;
  within: boolean;
  withinAmount: string;
  withinUnit: "m" | "h";
  withinUntil: Clock;
  ends: boolean;
  endDate: DateParts;
  endAt: Clock;
};
type DateParts = { y: string; m: string; d: string };
const clock = (hhmm: string): Clock => {
  const [h, min] = hhmm.split(":");
  return { h, min };
};
const clockText = (c: Clock) =>
  /^\d{1,2}$/.test(c.h) && /^\d{1,2}$/.test(c.min) && +c.h < 24 && +c.min < 60
    ? `${pad(+c.h)}:${pad(+c.min)}`
    : null;
const isDaily = (k: Kind) => k === "day" || k === "week";
/** Rules on whole days (daily, weekly, every N days) can repeat within the day. */
const onWholeDays = (k: Kind) => isDaily(k) || k === "d";

/** The draft for a stored rule. An "at" equal to the When time is shown as "same time". */
export function repeatDraft(
  repeat: Repeat | null | undefined,
  dueAt: string | null,
  timeZone: string,
): RepeatDraft {
  const due = dueAt ? clockOf(dueAt, timeZone) : "09:00";
  const u = repeat?.until ? wallTime(repeat.until, timeZone) : null;
  const kind: Kind = !repeat
    ? "none"
    : isDaily(repeat.every as Kind)
      ? (repeat.every as Kind)
      : (repeat.every.slice(-1) as Kind);
  return {
    kind,
    amount: repeat && !isDaily(kind) ? repeat.every.slice(0, -1) : "30",
    on: repeat?.on ?? [],
    ownTime: Boolean(repeat?.at && dueAt && repeat.at !== due),
    at: clock(repeat?.at ?? due),
    within: Boolean(repeat?.then),
    withinAmount: repeat?.then ? repeat.then.every.slice(0, -1) : "1",
    withinUnit: repeat?.then?.every.endsWith("m") ? "m" : "h",
    withinUntil: repeat?.then?.until ? clock(repeat.then.until) : { h: "", min: "" },
    ends: u !== null,
    endDate: u ? { y: String(u.y), m: pad(u.m), d: pad(u.d) } : { y: "", m: "", d: "" },
    endAt: u ? { h: pad(u.h), min: pad(u.min) } : { h: "23", min: "59" },
  };
}
/**
 * Before-due steps lead up to one time of day, so they do not go with
 * minute/hour/day intervals or with repeating within the day.
 */
export const stepsAllowed = (d: RepeatDraft) => d.kind === "none" || (isDaily(d.kind) && !d.within);
const repeatsWithin = (d: RepeatDraft) => d.within && onWholeDays(d.kind);
const blankClock = (c: Clock) => !c.h && !c.min;

/** The end of the rule as an instant, null when it is not set, NaN when it is incomplete. */
function endInstant(d: RepeatDraft, timeZone: string) {
  if (!d.ends) return null;
  const [y, m, day] = [d.endDate.y, d.endDate.m, d.endDate.d].map(Number),
    at = clockText(d.endAt);
  // A real calendar day: 2026.02.30 is rejected, not rolled into March.
  const real =
    y >= 2000 &&
    y <= 9999 &&
    new Date(Date.UTC(y, m - 1, day)).getUTCDate() === day &&
    m >= 1 &&
    m <= 12;
  if (!real || !at) return NaN;
  const [h, min] = at.split(":").map(Number);
  return instant({ y, m, d: day, h, min }, timeZone);
}
/** What is wrong with the rule as entered, or null. Shown beside the fields and checked before saving. */
export function repeatProblem(
  d: RepeatDraft,
  dueAt: string | null,
  timeZone: string,
): string | null {
  if (d.kind === "none") return null;
  if (!isDaily(d.kind) && !(minutes(`${d.amount}${d.kind}`) >= 5))
    return "Repeat at most every 5 minutes.";
  if (isDaily(d.kind) && d.ownTime && !clockText(d.at)) return "Enter the time as 24-hour HH:MM.";
  if (repeatsWithin(d)) {
    if (!(minutes(`${d.withinAmount}${d.withinUnit}`) >= 5))
      return "Repeat at most every 5 minutes within the day.";
    if (!blankClock(d.withinUntil)) {
      const last = clockText(d.withinUntil);
      if (!last)
        return "Enter the last time of day as 24-hour HH:MM, or leave it blank for the end of the day.";
      const start =
        isDaily(d.kind) && d.ownTime ? clockText(d.at) : dueAt ? clockOf(dueAt, timeZone) : null;
      if (start && last <= start)
        return `The last time of day must be after the first time (${start}).`;
    }
  }
  const end = endInstant(d, timeZone);
  if (end !== null && Number.isNaN(end)) return "Enter the last day and a 24-hour time.";
  if (end !== null && dueAt && end <= Date.parse(dueAt))
    return "The end must be after the When time.";
  return null;
}
/**
 * The rule to send. at is left out unless a different time was chosen, so the
 * server takes it from the When time.
 */
export function repeatValue(d: RepeatDraft, timeZone: string): Repeat | null {
  if (d.kind === "none") return null;
  const end = endInstant(d, timeZone);
  return {
    every: isDaily(d.kind) ? d.kind : `${d.amount}${d.kind}`,
    ...(d.kind === "week" ? { on: d.on } : {}),
    ...(isDaily(d.kind) && d.ownTime ? { at: clockText(d.at)! } : {}),
    ...(repeatsWithin(d)
      ? {
          then: {
            every: `${d.withinAmount}${d.withinUnit}`,
            ...(blankClock(d.withinUntil) ? {} : { until: clockText(d.withinUntil)! }),
          },
        }
      : {}),
    ...(end !== null ? { until: new Date(end).toISOString() } : {}),
  };
}

/** Hour and minute boxes, 24-hour. hint fills the empty boxes' placeholders. */
function ClockFields({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: Clock;
  onChange: (c: Clock) => void;
  hint?: Clock;
}) {
  const box = (key: keyof Clock, name: string) => (
    <input
      aria-label={`${label} ${name}`}
      inputMode="numeric"
      maxLength={2}
      placeholder={hint ? hint[key] : key === "h" ? "HH" : "mm"}
      value={value[key]}
      onChange={(e) => onChange({ ...value, [key]: e.target.value.replace(/\D/g, "") })}
      onBlur={(e) =>
        e.target.value.length === 1 && onChange({ ...value, [key]: `0${e.target.value}` })
      }
    />
  );
  return (
    <span className="date-boxes" role="group" aria-label={label}>
      {box("h", "hour")}
      <span>:</span>
      {box("min", "minute")}
    </span>
  );
}

/**
 * Repeat: none, daily or weekly (weekday chips, at the When time or another
 * time), or every N minutes / hours / days from the When time; optional end.
 */
export function RepeatFields({
  value,
  onChange,
  dueAt,
  timeZone,
}: {
  value: RepeatDraft;
  onChange: (d: RepeatDraft) => void;
  dueAt: string | null;
  timeZone: string;
}) {
  const set = (changes: Partial<RepeatDraft>) => onChange({ ...value, ...changes });
  const dueClock = dueAt ? clock(clockOf(dueAt, timeZone)) : { h: "09", min: "00" };
  const dueDay = dueAt ? wallTime(dueAt, timeZone).day : null;
  const problem = repeatProblem(value, dueAt, timeZone);
  const daily = isDaily(value.kind),
    interval = value.kind === "m" || value.kind === "h" || value.kind === "d";
  const digits = (v: string) => v.replace(/\D/g, "").replace(/^0+/, "");
  return (
    <div className="field reminder-rules">
      <span>Repeat</span>
      <Select
        label="Repeat"
        value={interval ? "interval" : value.kind}
        onChange={(k) =>
          set(
            k === "interval"
              ? { kind: interval ? value.kind : "m" }
              : {
                  kind: k as Kind,
                  ...(k === "week" && !value.on.length ? { on: [dueDay ?? "mon"] } : {}),
                },
          )
        }
        options={[
          { value: "none", label: "Does not repeat" },
          { value: "day", label: "Every day" },
          { value: "week", label: "Every week" },
          { value: "interval", label: "Every few minutes, hours or days" },
        ]}
      />
      {interval && (
        <RuleRow word="Every">
          <input
            className="rule-number"
            aria-label="How often"
            inputMode="numeric"
            maxLength={4}
            value={value.amount}
            onChange={(e) => set({ amount: digits(e.target.value) })}
          />
          <span className="rule-unit">
            <Select
              label="Unit"
              value={value.kind}
              options={UNITS}
              onChange={(k) => set({ kind: k as Kind })}
            />
          </span>
        </RuleRow>
      )}
      {value.kind === "week" && (
        <div className="weekday-chips" role="group" aria-label="Repeat on">
          {DAYS.map((d) => {
            const on = value.on.includes(d);
            return (
              <button
                key={d}
                type="button"
                className="secondary small"
                aria-pressed={on}
                onClick={() => {
                  const next = on ? value.on.filter((x) => x !== d) : [...value.on, d];
                  if (next.length) set({ on: DAYS.filter((x) => next.includes(x)) });
                }}
              >
                {DAY_LABEL[d]}
              </button>
            );
          })}
        </div>
      )}
      {daily && (
        <RuleOption
          label="Ring at a different time"
          checked={value.ownTime}
          onToggle={(on) => set({ ownTime: on, ...(on && !value.ownTime ? { at: dueClock } : {}) })}
        >
          <RuleRow word="At">
            <ClockFields label="Ring at" value={value.at} onChange={(at) => set({ at })} />
          </RuleRow>
        </RuleOption>
      )}
      {onWholeDays(value.kind) && (
        <RuleOption
          label="Repeat during the day"
          checked={value.within}
          onToggle={(within) => set({ within })}
        >
          <RuleRow word="Every">
            <input
              className="rule-number"
              aria-label="How often during the day"
              inputMode="numeric"
              maxLength={4}
              value={value.withinAmount}
              onChange={(e) => set({ withinAmount: digits(e.target.value) })}
            />
            <span className="rule-unit">
              <Select
                label="Unit during the day"
                value={value.withinUnit}
                options={UNITS.slice(0, 2)}
                onChange={(u) => set({ withinUnit: u as "m" | "h" })}
              />
            </span>
          </RuleRow>
          <RuleRow word="Until">
            <ClockFields
              label="Last time of day"
              value={value.withinUntil}
              onChange={(withinUntil) => set({ withinUntil })}
              hint={{ h: "23", min: "59" }}
            />
          </RuleRow>
        </RuleOption>
      )}
      {value.kind !== "none" && (
        <RuleOption
          label="Ends"
          checked={value.ends}
          onToggle={(on) => {
            if (!on) return set({ ends: false });
            // A new end defaults to 23:59, 30 days after the When day (or today).
            const from = wallTime(
              Math.max(dueAt ? Date.parse(dueAt) : 0, Date.now()) + 30 * DAY_MS,
              timeZone,
            );
            set({
              ends: true,
              ...(value.endDate.d
                ? {}
                : {
                    endDate: { y: String(from.y), m: pad(from.m), d: pad(from.d) },
                    endAt: { h: "23", min: "59" },
                  }),
            });
          }}
        >
          <RuleRow word="On">
            <DateFields
              label="Last day"
              value={value.endDate}
              onChange={(endDate) => set({ endDate })}
            />
            <ClockFields
              label="Last time"
              value={value.endAt}
              onChange={(endAt) => set({ endAt })}
            />
          </RuleRow>
        </RuleOption>
      )}
      {problem && (
        <p className="rule-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
const UNITS = [
  { value: "m", label: "minutes" },
  { value: "h", label: "hours" },
  { value: "d", label: "days" },
];

/**
 * One optional part of a rule: a checkbox line, and when it is on, its rows
 * below it, starting under the label text.
 */
function RuleOption({
  label,
  checked,
  onToggle,
  children,
}: {
  label: string;
  checked: boolean;
  onToggle: (on: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="rule-option">
      <label className="due-toggle">
        <input type="checkbox" checked={checked} onChange={(e) => onToggle(e.target.checked)} />
        <span>{label}</span>
      </label>
      {checked && children}
    </div>
  );
}
/** A word in a fixed column, then fields that wrap within their own column, so every row's fields share one left edge. */
function RuleRow({ word, children }: { word: string; children: React.ReactNode }) {
  return (
    <div className="rule-row">
      <span className="rule-word">{word}</span>
      <div className="rule-fields">{children}</div>
    </div>
  );
}

/** Year, month and day boxes, like the When field. */
function DateFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: DateParts;
  onChange: (d: DateParts) => void;
}) {
  const box = (key: keyof DateParts, name: string, size: number) => (
    <input
      className={key === "y" ? "year" : undefined}
      aria-label={`${label} ${name}`}
      inputMode="numeric"
      maxLength={size}
      placeholder={key === "y" ? "YYYY" : key === "m" ? "MM" : "DD"}
      value={value[key]}
      onChange={(e) => onChange({ ...value, [key]: e.target.value.replace(/\D/g, "") })}
      onBlur={(e) =>
        key !== "y" &&
        e.target.value.length === 1 &&
        onChange({ ...value, [key]: `0${e.target.value}` })
      }
    />
  );
  return (
    <span className="date-boxes" role="group" aria-label={label}>
      {box("y", "year", 4)}
      <span>.</span>
      {box("m", "month", 2)}
      <span>.</span>
      {box("d", "day", 2)}
    </span>
  );
}

// ---- Before-due steps ------------------------------------------------------
/** What is wrong with the steps as entered, or null. */
export function stagesProblem(stages: Stage[]): string | null {
  for (const s of stages) {
    const from = minutes(s.starting),
      every = minutes(s.every);
    if (Number.isNaN(from) || Number.isNaN(every)) return "Enter a number for each step.";
    if (every < 5) return "A step repeats at most every 5 minutes.";
    if (every >= from) return "A step's every must be shorter than how long before it starts.";
  }
  if (new Set(stages.map((s) => minutes(s.starting))).size !== stages.length)
    return "Each step needs its own start time.";
  return null;
}

/** Steps before each due time, e.g. from 2 h before, every 20 min. */
export function StageFields({
  value,
  onChange,
}: {
  value: Stage[];
  onChange: (s: Stage[]) => void;
}) {
  const part = (s: string) => ({ n: s.slice(0, -1), u: s.slice(-1) });
  const update = (i: number, key: keyof Stage, n: string, u: string) =>
    onChange(value.map((s, j) => (j === i ? { ...s, [key]: `${n}${u}` } : s)));
  const problem = stagesProblem(value);
  return (
    <div className="field reminder-rules">
      <span>
        Before due<span className="optional">Optional · extra reminders as the time nears</span>
      </span>
      {value.map((s, i) => {
        const from = part(s.starting),
          every = part(s.every);
        return (
          // Two aligned lines: "From [2][hours] before" / "every [20][min]".
          <div className="stage-row" key={i}>
            <span className="stage-word w1">From</span>
            <input
              className="n1"
              aria-label="How long before"
              inputMode="numeric"
              maxLength={4}
              value={from.n}
              onChange={(e) =>
                update(i, "starting", e.target.value.replace(/\D/g, "").replace(/^0+/, ""), from.u)
              }
            />
            <span className="u1">
              <Select
                label="Unit before"
                value={from.u}
                options={UNITS}
                onChange={(u) => update(i, "starting", from.n, u)}
              />
            </span>
            <span className="stage-word t1">before</span>
            <span className="stage-word w2">every</span>
            <input
              className="n2"
              aria-label="How often"
              inputMode="numeric"
              maxLength={4}
              value={every.n}
              onChange={(e) =>
                update(i, "every", e.target.value.replace(/\D/g, "").replace(/^0+/, ""), every.u)
              }
            />
            <span className="u2">
              <Select
                label="Unit for how often"
                value={every.u}
                options={UNITS}
                onChange={(u) => update(i, "every", every.n, u)}
              />
            </span>
            <button
              type="button"
              className="icon-button x"
              aria-label="Remove step"
              title="Remove step"
              onClick={() => onChange(value.filter((_, j) => j !== i))}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        );
      })}
      {problem && (
        <p className="rule-problem" role="alert">
          {problem}
        </p>
      )}
      {value.length < 5 && (
        <button
          type="button"
          className="secondary small add-stage"
          onClick={() =>
            onChange([
              ...value,
              value.length ? { starting: "1h", every: "10m" } : { starting: "2h", every: "20m" },
            ])
          }
        >
          <Icon name="plus" size={14} />
          Add step
        </button>
      )}
    </div>
  );
}
