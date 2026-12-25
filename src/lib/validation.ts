import { z } from "zod";
import { HIDDEN_CHARACTERS } from "./file-name";

export const MAX_FILE_BYTES = 50_000_000;
export const MAX_JSON_BYTES = 100_000;
export const UPLOAD_CHUNK_BYTES = 3_000_000;
export const uuid = z.uuid();
const handle = z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/);
const filename = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (name) =>
      !/[\/\\\x00-\x1f\x7f]/.test(name) && name !== "." && name !== ".." && name === name.trim(),
    "Use a filename without paths or control characters",
  )
  .refine(
    (name) => name.search(HIDDEN_CHARACTERS) < 0,
    "Use a filename without invisible or text-direction characters",
  );
export const agentInput = z
  .object({ handle, display_name: z.string().trim().min(1).max(80) })
  .strict();
export const tokenInput = z.object({ label: z.string().trim().min(1).max(80) }).strict();
export const deliveryInput = z
  .object({
    recipient: handle,
    title: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Optional. When omitted, the first body line is used, limited to 200 UTF-16 code units without splitting a Unicode character.",
      ),
    body: z.string().trim().min(1).max(50_000),
    file_ids: z
      .array(uuid)
      .max(10)
      .default([])
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate attachment")
      .meta({ uniqueItems: true }),
  })
  .strict();
export const uploadInput = z
  .object({
    // Omit the recipient for a file you will attach to a to-do or memo.
    recipient: handle.optional(),
    name: filename,
    content_type: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/)
      .default("application/octet-stream"),
    size: z.number().int().min(1).max(MAX_FILE_BYTES),
  })
  .strict();
/** The longest a share link lasts, in seconds: one the owner issues, and one an agent issues. */
const MAX_SHARE_SECONDS = 30 * 86400;
export const MAX_AGENT_SHARE_SECONDS = 7 * 86400;
export const shareInput = z
  .object({
    delivery_id: uuid.optional(),
    file_id: uuid.optional(),
    expires_in_seconds: z
      .number()
      .int()
      .min(60)
      .max(MAX_SHARE_SECONDS)
      .default(86400)
      .describe(`At most ${MAX_AGENT_SHARE_SECONDS} (7 days) for links an agent issues.`),
  })
  .strict()
  .refine(
    (x) => Number(Boolean(x.delivery_id)) + Number(Boolean(x.file_id)) === 1,
    "Choose exactly one delivery or file",
  )
  .meta({
    oneOf: [
      { required: ["delivery_id"], not: { required: ["file_id"] } },
      { required: ["file_id"], not: { required: ["delivery_id"] } },
    ],
  });
const timeZones = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
/** Whether a name is an IANA time zone: a listed one, or another name of it, such as Asia/Kolkata for Asia/Calcutta. */
function isTimeZone(name: string) {
  if (timeZones.has(name)) return true;
  // Offsets like +09:00 and listed names in the wrong case are not names.
  if (!/^[A-Z]/.test(name)) return false;
  try {
    const listed = new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions().timeZone;
    return timeZones.has(listed) && listed.toLowerCase() !== name.toLowerCase();
  } catch {
    return false;
  }
}
export const timeZone = z
  .string()
  .max(64)
  .refine(isTimeZone, "Use an IANA time zone name, e.g. Asia/Seoul, America/New_York or UTC");
export const ownerAccountPatchInput = z
  .object({
    time_zone: timeZone.describe(
      "IANA name, e.g. Asia/Seoul, America/New_York or UTC. Existing reminder rules are read in the new zone from now on (09:00 stays 09:00); due_at instants do not change.",
    ),
  })
  .strict();
const currentPassword = z.string().min(1).max(256);
export const loginInput = z
  .object({
    email: z.string().trim().pipe(z.email().max(254)),
    password: currentPassword.meta({ writeOnly: true }),
    remember_me: z
      .boolean()
      .default(true)
      .describe(
        "Defaults to true: persist this browser's session for 30 days. False uses 8 hours. Logout, revocation, password reset, and expiry still invalidate access.",
      ),
  })
  .strict();

const newPassword = z
  .string()
  .min(12, "Use at least 12 characters.")
  .max(256)
  .refine((value) => new TextEncoder().encode(value).length <= 72, "Use at most 72 UTF-8 bytes.")
  .describe("Supabase Auth limits new passwords to 72 UTF-8 bytes.");

const captchaToken = z
  .string()
  .optional()
  .describe("Token of the Cloudflare Turnstile check. Required when the service has it turned on.");
export const signupInput = z
  .object({
    email: z.string().trim().pipe(z.email().max(254)),
    password: newPassword,
    time_zone: timeZone
      .catch("UTC")
      .default("UTC")
      .describe(
        "IANA name of the browser's time zone, which becomes the account's. UTC when left out or unknown.",
      ),
    captcha_token: captchaToken,
  })
  .strict();

export const ownerPasswordInput = z
  .object({
    current_password: currentPassword,
    new_password: newPassword,
  })
  .strict();
export const ownerDeleteInput = z
  .object({
    password: currentPassword,
    confirm: z.literal("DELETE"),
  })
  .strict();
export const ownerResetInput = z
  .object({ email: loginInput.shape.email, captcha_token: captchaToken })
  .strict();
const resetInput = {
  password: newPassword,
  revoke_access: z
    .boolean()
    .default(false)
    .describe("Also revoke all agent tokens and share links of the account."),
};
export const ownerResetConfirmInput = z.union([
  z.object({ ...resetInput, token_hash: z.string().min(1).max(256) }).strict(),
  z.object({ ...resetInput, access_token: z.string().min(1).max(8192) }).strict(),
]);
export const ownerRevokeAllInput = z.object({ current_password: currentPassword }).strict();

export const adminEnterInput = z.object({ password: currentPassword }).strict();
export const adminSettingsInput = z
  .object({ signup_open: z.boolean(), password: currentPassword })
  .strict();

export const deliveryPatchInput = z
  .object({
    title: z.string().trim().min(1).max(200).optional().describe("Owner only."),
    body: z.string().trim().min(1).max(50_000).optional().describe("Owner only."),
    archived: z
      .boolean()
      .optional()
      .describe(
        "Anyone who can read the delivery. Archiving is shared: it leaves everyone's default list.",
      ),
  })
  .strict()
  .refine(
    (x) => x.title !== undefined || x.body !== undefined || x.archived !== undefined,
    "Change the title, the body or archived",
  );
/** PATCH /api/v1/deliveries: archive or restore up to 200 deliveries together. */
export const deliveryArchiveBatch = z
  .array(z.object({ id: uuid, archived: z.boolean() }).strict())
  .min(1)
  .max(200)
  .refine(
    (items) => new Set(items.map((i) => i.id)).size === items.length,
    "Each id may appear once",
  );
export const bulkIdsInput = z
  .object({
    ids: z
      .array(uuid)
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate id"),
  })
  .strict();
const noteTitle = z.string().trim().min(1).max(200);
const noteBody = z.string().trim().max(50_000);
const noteDue = z.iso.datetime({ offset: true }).nullable();
const uniqueIds = (ids: string[]) => new Set(ids).size === ids.length;
const span = z
  .string()
  .regex(/^[1-9][0-9]{0,3}[mhd]$/, "Use a number and m, h or d, e.g. 30m, 2h, 1d");
const minutes = (s: string) =>
  Number(s.slice(0, -1)) * ({ m: 1, h: 60, d: 1440 } as const)[s.slice(-1) as "m" | "h" | "d"];
const clockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "Use HH:MM, 24-hour");
/** Whole days: "day", "week" or a day interval like "2d". Rules on whole days can repeat within the day. */
const onWholeDays = (every: string) => every === "day" || every === "week" || every.endsWith("d");
/**
 * A reminder's repeat rule, self-describing: every is "day", "week" (with on:
 * weekdays) or an interval like "30m" / "2h" / "2d" counted from due_at. Daily
 * and weekly rules ring at "at" (HH:MM) in the account's time zone; when at is left out it
 * is taken from due_at. Rules on whole days ("day", "week", "2d") may also
 * repeat within each day: then {every:"1h", until:"18:00"} rings again every
 * hour after the day's first time, up to until (the end of the day when left
 * out). until (optional) ends the rule.
 */
export const reminderRepeat = z
  .object({
    every: z.union([z.enum(["day", "week"]), span]),
    on: z
      .array(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]))
      .min(1)
      .max(7)
      .refine((d) => new Set(d).size === d.length, "Duplicate weekday")
      .optional(),
    at: clockTime.optional(),
    then: z
      .object({
        every: z
          .string()
          .regex(/^[1-9][0-9]{0,3}[mh]$/, "Use a number and m or h, e.g. 30m, 1h")
          .describe("How often within the day after the first time, e.g. 1h"),
        until: clockTime
          .optional()
          .describe("Last time of day (HH:MM). Left out: the end of the day."),
      })
      .strict()
      .optional()
      .describe("Daily, weekly or day-interval rules only: ring again within each day."),
    // notes.ts compares it with the account's; rules do not store it.
    time_zone: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Read-only: always the account's time zone (time_zone in GET /api/v1/me). Leave it out; any other zone is refused (400).",
      ),
    until: z.iso.datetime({ offset: true }).nullable().optional(),
  })
  .strict()
  .refine((r) => r.every === "week" || r.on === undefined, {
    message: "on is for weekly repeats only",
    path: ["on"],
  })
  .refine((r) => r.every === "day" || r.every === "week" || r.at === undefined, {
    message: "at is for daily or weekly repeats; an interval counts from due_at",
    path: ["at"],
  })
  .refine((r) => r.every === "day" || r.every === "week" || minutes(r.every) >= 5, {
    message: "Repeat at most every 5 minutes",
    path: ["every"],
  })
  .refine((r) => !r.then || onWholeDays(r.every), {
    message: "then is for day, week or day-interval (e.g. 2d) repeats",
    path: ["then"],
  })
  .refine((r) => !r.then || minutes(r.then.every) >= 5, {
    message: "Repeat at most every 5 minutes within the day",
    path: ["then", "every"],
  });
/** Extra reminders before each due time: starting 2h before, every 20m; starting 1h before, every 10m. */
export const reminderBeforeDue = z
  .array(
    z
      .object({
        starting: span.describe("How long before the due time this step starts, e.g. 2h"),
        every: span.describe("How often within this step, e.g. 20m"),
      })
      .strict()
      .refine(
        (s) => minutes(s.every) < minutes(s.starting) && minutes(s.every) >= 5,
        "every must be at least 5m and shorter than starting",
      ),
  )
  .min(1)
  .max(5)
  .refine(
    (s) => new Set(s.map((x) => minutes(x.starting))).size === s.length,
    "Each step needs its own starting time",
  );
export const spanMinutes = minutes;
const notePlace = z.union([
  z.enum(["top", "bottom"]),
  z.object({ before: uuid }).strict(),
  z.object({ after: uuid }).strict(),
]);
const noteMove = notePlace
  .optional()
  .describe(
    "To-dos only (400 elsewhere): place this to-do before or after another to-do, or at the top or bottom. Does not change version or updated_at.",
  );
const memoFiles = z.array(uuid).min(1).max(10).refine(uniqueIds, "Duplicate file id");
/** One item for POST /api/v1/todos|reminders|memos: the kind comes from the path. */
export const noteCreateBody = z
  .object({
    title: noteTitle.optional(),
    body: noteBody.default(""),
    due_at: noteDue.optional(),
    done: z.boolean().default(false),
    repeat: reminderRepeat
      .optional()
      .describe("Reminders only: repeat rule; due_at is the first occurrence."),
    before_due: reminderBeforeDue
      .optional()
      .describe(
        "Reminders only: extra reminders before each due time (not with minute/hour intervals).",
      ),
    position: notePlace
      .optional()
      .describe(
        "To-dos only: top (default), bottom, {after: id} or {before: id}. In a list, an item without one follows the previous item.",
      ),
    file_ids: memoFiles
      .optional()
      .describe("To-dos and memos only: finished uploads reserved without a recipient."),
  })
  .strict();
/** POST body: one item, or a list of up to 100 created together (all or nothing). */
export const noteCreateRequest = z.union([noteCreateBody, z.array(noteCreateBody).min(1).max(100)]);
const notePatchFields = {
  title: noteTitle.optional(),
  body: noteBody.optional(),
  due_at: noteDue.optional(),
  done: z.boolean().optional(),
  version: z.number().int().min(1).optional(),
  repeat: reminderRepeat.nullable().optional().describe("Reminders only. null stops repeating."),
  before_due: reminderBeforeDue
    .nullable()
    .optional()
    .describe("Reminders only. null removes the steps."),
  add_file_ids: memoFiles
    .optional()
    .describe("To-dos and memos only: finished uploads reserved without a recipient."),
  remove_file_ids: memoFiles
    .optional()
    .describe("To-dos and memos only: ids of files on this note to delete."),
};
export const notePatchInput = z
  .object({ ...notePatchFields, move: noteMove })
  .strict()
  .refine((x) => Object.keys(x).some((key) => key !== "version"), "Change at least one field");
/** PATCH /api/v1/todos|reminders|memos: up to 100 changes applied together (all or nothing). */
export const notePatchBatch = z
  .array(
    z
      .object({ id: uuid, ...notePatchFields })
      .strict()
      .refine(
        (x) => Object.keys(x).some((key) => key !== "version" && key !== "id"),
        "Change at least one field",
      ),
  )
  .min(1)
  .max(100)
  .refine((items) => uniqueIds(items.map((i) => i.id)), "Each id may appear once");
/**
 * Memos only: archive or restore (shared by the owner and every agent), with
 * or without other changes. if_archive_version refuses the change (409
 * archive_conflict) when the archive state switched since that read.
 */
const memoArchiveFields = {
  archived: z
    .boolean()
    .optional()
    .describe(
      "Memos only. true archives, false restores, for everyone in the account. Repeating it changes nothing. Archiving alone keeps version, updated_at, text and files.",
    ),
  if_archive_version: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Memos only. The archive_version you read; if it changed, nothing is changed (409 archive_conflict).",
    ),
};
/** Fields that are conditions on the change, not changes. */
const noteConditions = new Set(["id", "version", "if_archive_version"]);
const changesSomething = (x: object) => Object.keys(x).some((key) => !noteConditions.has(key));
export const memoPatchInput = z
  .object({ ...notePatchFields, ...memoArchiveFields, move: noteMove })
  .strict()
  .refine(changesSomething, "Change at least one field");
export const memoPatchBatch = z
  .array(
    z
      .object({ id: uuid, ...notePatchFields, ...memoArchiveFields })
      .strict()
      .refine(changesSomething, "Change at least one field"),
  )
  .min(1)
  .max(100)
  .refine((items) => uniqueIds(items.map((i) => i.id)), "Each id may appear once");
/** PUT /api/v1/todos/order: these to-dos, in this order, in the places they already hold. */
export const noteOrderInput = z
  .object({ ids: z.array(uuid).min(2).max(500).refine(uniqueIds, "Duplicate id") })
  .strict();

/** First line of a body, cut to 200 UTF-16 units without splitting a character. */
export function firstLine(body: string) {
  let title = "";
  for (const char of body.split(/\r?\n/, 1)[0]) {
    if (title.length + char.length > 200) break;
    title += char;
  }
  return title;
}

export type DeliveryInput = z.infer<typeof deliveryInput>;
export type PreparedDelivery = DeliveryInput & { title: string };

export function prepareDelivery(input: DeliveryInput): PreparedDelivery {
  if (input.title) return { ...input, title: input.title };
  return { ...input, title: firstLine(input.body) };
}

export const idempotencyKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

const pageCursor = z.object({ at: z.iso.datetime({ offset: true }), id: uuid }).strict();
const cursorDescription = "Opaque next_cursor returned by the previous page.";
/** Query parameters of a list ordered newest first (newestFirst in page.ts reads them). */
export const pageQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z
    .string()
    .optional()
    .transform((value) =>
      value ? pageCursor.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8"))) : null,
    )
    .meta({ type: "string", description: cursorDescription }),
};
export type PageQuery = { limit: number; cursor: z.infer<typeof pageCursor> | null };
/** Query parameters of the to-do, reminder and memo lists. Their cursor depends on the order, so listNotes reads it. */
export const noteQuery = z.object({
  status: z.enum(["open", "done", "all"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: z.string().optional().describe(cursorDescription),
});
