import "server-only";
import { z } from "zod";
import { config, db } from "./config";
import { Actor, ApiError, audit, auditMany, checked } from "./security";
import { fileObjects, removeObjects } from "./delivery-delete";
import { clearStaging, ensureStorageFileActive } from "./file-relay";
import { clockText, dateText, wallTime } from "./time-zone";
import {
  firstLine,
  memoPatchBatch,
  memoPatchInput,
  noteCreateBody,
  notePatchInput,
  noteQuery,
  reminderBeforeDue,
  reminderRepeat,
  spanMinutes,
  uuid,
} from "./validation";

// Notes are a shared board within one owner's workspace: the owner and every
// active agent can read and edit all of them. Reminders only carry a date; Relay
// sends no notifications. Open/all to-dos keep a manual order (position, lowest
// first); done to-dos sort by completed_at desc, then updated_at desc. Memos can
// be archived (shared): archived_at and archive_version, which counts real
// switches; archiving never changes a memo's version, updated_at, text or files.
const select =
  "id,kind,title,body,done,completed_at,due_at,repeat,stages,position,version,archived_at,archive_version,created_at,updated_at,author_agent_id,author_owner_id,author:agents!notes_author_agent_id_fkey(handle,display_name),files(id,name,size,content_type,created_at)";
type Row = {
  id: string;
  kind: "todo" | "reminder" | "memo";
  title: string;
  body: string;
  done: boolean;
  completed_at: string | null;
  due_at: string | null;
  position: number | null;
  repeat: Repeat | null;
  stages: BeforeDue | null;
  version: number;
  archived_at: string | null;
  archive_version: number;
  created_at: string;
  updated_at: string;
  author_agent_id: string | null;
  author_owner_id: string | null;
  author: { handle: string; display_name: string } | null;
  files:
    { id: string; name: string; size: number; content_type: string; created_at: string }[] | null;
};
/** The note as the API returns it; times of day are read in the account's time zone. */
function note(row: Row, timeZone: string) {
  const {
    author_agent_id: _agent,
    author_owner_id,
    author,
    position: _position,
    files,
    repeat,
    stages: before_due,
    archived_at,
    archive_version,
    ...rest
  } = row;
  return {
    ...rest,
    // Only memos are archived (shared by everyone in the account).
    ...(row.kind === "memo" ? { archived_at, archive_version } : {}),
    // Only reminders carry a repeat rule and before-due steps (null when
    // unset), plus a read-only sentence describing them.
    ...(row.kind === "reminder"
      ? {
          repeat: repeat && { ...repeat, time_zone: timeZone },
          before_due,
          summary: summarize(row.due_at, repeat, before_due, timeZone),
        }
      : {}),
    // To-dos and memos carry files: oldest first, as attached.
    ...(row.kind === "memo" || row.kind === "todo"
      ? {
          files: [...(files ?? [])]
            .sort((a, b) => a.created_at.localeCompare(b.created_at))
            .map(({ created_at: _c, ...f }) => ({
              ...f,
              download_api_url: `${config().appUrl}/api/v1/files/${f.id}/content`,
            })),
        }
      : {}),
    author: author_owner_id
      ? { kind: "owner" as const, handle: null, display_name: "Owner" }
      : author
        ? { kind: "agent" as const, handle: author.handle, display_name: author.display_name }
        : { kind: "deleted" as const, handle: null, display_name: "Deleted agent" },
  };
}
const cursorShape = z.union([
  z.object({ at: z.iso.datetime({ offset: true }), id: uuid }).strict(),
  z.object({ p: z.number(), id: uuid }).strict(),
  z
    .object({
      c: z.iso.datetime({ offset: true }).nullable(),
      u: z.iso.datetime({ offset: true }),
      id: uuid,
    })
    .strict(),
  z.object({ a: z.iso.datetime({ offset: true }), id: uuid }).strict(),
]);
const encode = (
  value:
    | { at: string; id: string }
    | { p: number; id: string }
    | { c: string | null; u: string; id: string }
    | { a: string; id: string },
) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** archivedParam is the raw ?archived value, null when it was not sent. */
export async function listNotes(
  actor: Actor,
  kind: Row["kind"],
  input: z.infer<typeof noteQuery>,
  archivedParam: string | null,
) {
  const { limit, cursor: raw } = input;
  const status = input.status ?? (kind === "memo" ? "all" : "open");
  const cursor = raw
    ? cursorShape.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")))
    : null;
  // Memos: archived ones are left out unless ?archived=only (most recently
  // archived first) or all (both, most recently changed first).
  const archived = archivedParam ?? "exclude";
  if (kind !== "memo" && archivedParam !== null)
    throw new ApiError(
      400,
      "invalid_input",
      "Only memos can be archived; archived is for /api/v1/memos.",
    );
  if (!["exclude", "only", "all"].includes(archived))
    throw new ApiError(
      400,
      "invalid_input",
      "archived must be only or all (default: not archived).",
    );

  if (kind === "memo" && archived === "only") {
    let query = db()
      .from("notes")
      .select(select)
      .eq("owner_id", actor.ownerId)
      .eq("author.owner_id", actor.ownerId)
      .eq("files.owner_id", actor.ownerId)
      .eq("kind", kind)
      .not("archived_at", "is", null)
      .order("archived_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1);
    if (status !== "all") query = query.eq("done", status === "done");
    if (cursor) {
      if (!("a" in cursor))
        throw new ApiError(400, "invalid_input", "Cursor does not match this list order.");
      query = query.or(
        `archived_at.lt.${cursor.a},and(archived_at.eq.${cursor.a},id.lt.${cursor.id})`,
      );
    }
    const rows = (checked(await query) ?? []) as unknown as Row[];
    const last = rows[limit - 1];
    return {
      data: rows.slice(0, limit).map((row) => note(row, actor.timeZone)),
      next_cursor: rows.length > limit ? encode({ a: last.archived_at!, id: last.id }) : null,
    };
  }

  if (kind === "todo" && status === "done") {
    let query = db()
      .from("notes")
      .select(select)
      .eq("owner_id", actor.ownerId)
      .eq("author.owner_id", actor.ownerId)
      .eq("files.owner_id", actor.ownerId)
      .eq("kind", "todo")
      .eq("done", true)
      .order("completed_at", { ascending: false, nullsFirst: false })
      .order("updated_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1);
    if (cursor) {
      if (!("c" in cursor))
        throw new ApiError(400, "invalid_input", "Cursor does not match this list order.");
      if (cursor.c === null) {
        query = query.or(
          `and(completed_at.is.null,updated_at.lt.${cursor.u}),and(completed_at.is.null,updated_at.eq.${cursor.u},id.lt.${cursor.id})`,
        );
      } else {
        query = query.or(
          `completed_at.lt.${cursor.c},completed_at.is.null,and(completed_at.eq.${cursor.c},updated_at.lt.${cursor.u}),and(completed_at.eq.${cursor.c},updated_at.eq.${cursor.u},id.lt.${cursor.id})`,
        );
      }
    }
    const rows = (checked(await query) ?? []) as unknown as Row[];
    const last = rows[limit - 1];
    return {
      data: rows.slice(0, limit).map((row) => note(row, actor.timeZone)),
      next_cursor:
        rows.length > limit
          ? encode({ c: last.completed_at, u: last.updated_at, id: last.id })
          : null,
    };
  }

  // Open/all to-dos: manual order. Reminders: soonest first. Memos: most recently changed first.
  const ascending = kind !== "memo";
  const column = kind === "todo" ? "position" : kind === "reminder" ? "due_at" : "updated_at";
  let query = db()
    .from("notes")
    .select(select)
    .eq("owner_id", actor.ownerId)
    .eq("author.owner_id", actor.ownerId)
    .eq("files.owner_id", actor.ownerId)
    .eq("kind", kind)
    .order(column, { ascending })
    .order("id", { ascending })
    .limit(limit + 1);
  if (status !== "all") query = query.eq("done", status === "done");
  if (kind === "memo" && archived === "exclude") query = query.is("archived_at", null);
  if (cursor) {
    const at =
      kind === "todo" ? ("p" in cursor ? cursor.p : null) : "at" in cursor ? cursor.at : null;
    if (at === null)
      throw new ApiError(400, "invalid_input", "Cursor does not match this list order.");
    const op = ascending ? "gt" : "lt";
    query = query.or(`${column}.${op}.${at},and(${column}.eq.${at},id.${op}.${cursor.id})`);
  }
  const rows = (checked(await query) ?? []) as unknown as Row[];
  const last = rows[limit - 1];
  return {
    data: rows.slice(0, limit).map((row) => note(row, actor.timeZone)),
    next_cursor:
      rows.length > limit
        ? encode(
            kind === "todo"
              ? { p: last.position ?? 0, id: last.id }
              : { at: (kind === "reminder" ? last.due_at : last.updated_at)!, id: last.id },
          )
        : null,
  };
}

/** Loads a note of the given kind; another kind behind the same id is "not found". */
async function load(ownerId: string, id: string, kind?: Row["kind"]) {
  const row = checked(
    await db()
      .from("notes")
      .select(select)
      .eq("owner_id", ownerId)
      .eq("author.owner_id", ownerId)
      .eq("files.owner_id", ownerId)
      .eq("id", id)
      .maybeSingle(),
  ) as unknown as Row | null;
  if (!row || (kind && row.kind !== kind))
    throw new ApiError(404, "not_found", `No ${kind ? kindLabel[kind] : "note"} with that id.`);
  return row;
}
const kindLabel = { todo: "to-do", reminder: "reminder", memo: "memo" } as const;
export async function getNote(actor: Actor, id: string, kind?: Row["kind"]) {
  return { data: note(await load(actor.ownerId, id, kind), actor.timeZone) };
}

// ---- To-do order -------------------------------------------------------
type Move = NonNullable<z.infer<typeof notePatchInput>["move"]>;
async function edgePosition(ownerId: string, edge: "top" | "bottom", exclude?: string) {
  let q = db()
    .from("notes")
    .select("position")
    .eq("owner_id", ownerId)
    .eq("kind", "todo")
    .not("position", "is", null)
    .order("position", { ascending: edge === "top" })
    .limit(1);
  if (exclude) q = q.neq("id", exclude);
  const row = (checked(await q) ?? [])[0] as { position: number } | undefined;
  return row ? row.position + (edge === "top" ? -1 : 1) : 0;
}
async function neighbour(ownerId: string, pos: number, side: "before" | "after", exclude: string) {
  const q = db()
    .from("notes")
    .select("position")
    .eq("owner_id", ownerId)
    .eq("kind", "todo")
    .neq("id", exclude);
  const rows = (checked(
    await (
      side === "before"
        ? q.lt("position", pos).order("position", { ascending: false })
        : q.gt("position", pos).order("position", { ascending: true })
    ).limit(1),
  ) ?? []) as { position: number }[];
  return rows[0]?.position ?? null;
}
/** Renumbers every to-do 1..n in its current order, when gaps get too small. */
async function renumberTodos(ownerId: string) {
  const rows = (checked(
    await db()
      .from("notes")
      .select("id")
      .eq("owner_id", ownerId)
      .eq("kind", "todo")
      .order("position", { ascending: true })
      .order("id", { ascending: true }),
  ) ?? []) as { id: string }[];
  for (const [i, row] of rows.entries())
    checked(
      await db()
        .from("notes")
        .update({ position: i + 1 })
        .eq("owner_id", ownerId)
        .eq("id", row.id),
    );
}
async function targetPosition(
  ownerId: string,
  id: string,
  move: Move,
  retry = true,
): Promise<number> {
  if (move === "top" || move === "bottom") return edgePosition(ownerId, move, id);
  const anchorId = "before" in move ? move.before : move.after;
  if (anchorId === id)
    throw new ApiError(400, "invalid_input", "A to-do cannot move relative to itself.");
  const anchor = checked(
    await db()
      .from("notes")
      .select("kind,position")
      .eq("owner_id", ownerId)
      .eq("id", anchorId)
      .maybeSingle(),
  ) as { kind: string; position: number | null } | null;
  if (!anchor || anchor.kind !== "todo")
    throw new ApiError(404, "not_found", "The to-do to move next to was not found.");
  // A to-do saved without a position (e.g. by an older deployment) gets one first.
  if (anchor.position === null) {
    if (!retry)
      throw new ApiError(503, "service_unavailable", "Could not order the to-dos. Retry shortly.");
    await renumberTodos(ownerId);
    return targetPosition(ownerId, id, move, false);
  }
  const side = "before" in move ? "before" : "after";
  const other = await neighbour(ownerId, anchor.position, side, id);
  if (other === null) return anchor.position + (side === "before" ? -1 : 1);
  if (Math.abs(anchor.position - other) < 1e-6 && retry) {
    await renumberTodos(ownerId);
    return targetPosition(ownerId, id, move, false);
  }
  return (anchor.position + other) / 2;
}

// ---- Reminder rules --------------------------------------------------------
type Repeat = z.infer<typeof reminderRepeat>;
type BeforeDue = z.infer<typeof reminderBeforeDue>;
const DAY_NAMES = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
} as const;
const localDay = (iso: string, timeZone: string) => dateText(wallTime(iso, timeZone));
const localClock = (iso: string, timeZone: string) => clockText(wallTime(iso, timeZone));
const local = (iso: string, timeZone: string) =>
  `${localDay(iso, timeZone)} ${localClock(iso, timeZone)}`;
const spanText = (s: string) =>
  `${s.slice(0, -1)} ${({ m: "min", h: "h", d: "d" } as Record<string, string>)[s.slice(-1)]}`;
const isInterval = (r: Repeat | null) => Boolean(r && r.every !== "day" && r.every !== "week");

/** The first time of each day: at for daily/weekly rules, due_at's time for day intervals. */
const dayStart = (repeat: Repeat, dueAt: string | null, timeZone: string) =>
  repeat.at ?? (dueAt ? localClock(dueAt, timeZone) : undefined);

/**
 * Stores every rule explicitly: at, weekday and then.until are filled in when
 * left out. The time zone is not stored: rules follow the account's. (Rules
 * saved before accounts had one still hold a time_zone, which is ignored.)
 */
function completeRepeat(
  repeat: Repeat | null,
  dueAt: string | null,
  timeZone: string,
): Repeat | null {
  if (!repeat) return null;
  const { at, on, then, until, time_zone: _zone, ...rest } = repeat;
  const daily = repeat.every === "day" || repeat.every === "week";
  return {
    ...rest,
    ...(repeat.every === "week"
      ? {
          on: on ?? (dueAt ? [wallTime(dueAt, timeZone).day as keyof typeof DAY_NAMES] : undefined),
        }
      : {}),
    ...(daily ? { at: at ?? (dueAt ? localClock(dueAt, timeZone) : undefined) } : {}),
    ...(then ? { then: { every: then.every, until: then.until ?? "23:59" } } : {}),
    ...(until ? { until } : {}),
  };
}
function checkZone(repeat: Repeat | null | undefined, timeZone: string, p: string) {
  if (repeat?.time_zone !== undefined && repeat.time_zone !== timeZone)
    throw new ApiError(
      400,
      "invalid_input",
      `${p}repeat.time_zone must be ${timeZone}, this account's time zone (time_zone in GET /api/v1/me). Leave it out, and give at and then.until in ${timeZone} time.`,
    );
}
function checkRules(
  dueAt: string | null,
  repeat: Repeat | null,
  beforeDue: BeforeDue | null,
  timeZone: string,
  p: string,
) {
  if (repeat?.until && dueAt && Date.parse(repeat.until) <= Date.parse(dueAt))
    throw new ApiError(400, "invalid_input", `${p}repeat.until must be after due_at.`);
  if (beforeDue && isInterval(repeat))
    throw new ApiError(
      400,
      "invalid_input",
      `${p}before_due works with a single due time or a daily/weekly repeat, not with a minute/hour/day interval.`,
    );
  if (beforeDue && repeat?.then)
    throw new ApiError(
      400,
      "invalid_input",
      `${p}before_due does not go with repeat.then: a reminder that rings again within the day has no single due time to lead up to.`,
    );
  const start = repeat?.then?.until ? dayStart(repeat, dueAt, timeZone) : undefined;
  if (start && repeat!.then!.until! <= start)
    throw new ApiError(
      400,
      "invalid_input",
      `${p}repeat.then.until must be later in the day than the first time (${start}).`,
    );
}
/**
 * One read-only line, e.g. "Every Mon, Thu at 09:00 (Asia/Seoul) · from 2 h
 * before: every 20 min" or "Every day at 09:00, then every 1 h until 18:00 (Asia/Seoul)".
 */
function summarize(
  dueAt: string | null,
  repeat: Repeat | null,
  beforeDue: BeforeDue | null,
  timeZone: string,
) {
  const tz = `(${timeZone})`;
  const then = repeat?.then
    ? `, then every ${spanText(repeat.then.every)} until ${repeat.then.until ?? "23:59"}`
    : "";
  let when = dueAt ? `Due ${local(dueAt, timeZone)} ${tz}` : "";
  if (repeat?.every === "day") when = `Every day at ${repeat.at}${then} ${tz}`;
  else if (repeat?.every === "week")
    when = `Every ${(repeat.on ?? []).map((d) => DAY_NAMES[d]).join(", ")} at ${repeat.at}${then} ${tz}`;
  else if (repeat)
    when = `Every ${spanText(repeat.every)}${dueAt ? ` from ${local(dueAt, timeZone)}` : ""}${then}${dueAt || then ? ` ${tz}` : ""}`;
  // Daily and weekly rules start on due_at's day; an interval already names its start.
  if (repeat && dueAt && !isInterval(repeat)) when += `, starting ${localDay(dueAt, timeZone)}`;
  if (repeat?.until) when += `, until ${local(repeat.until, timeZone)}`;
  const steps = beforeDue?.length
    ? [...beforeDue]
        .sort((a, b) => spanMinutes(b.starting) - spanMinutes(a.starting))
        .map((s) => `from ${spanText(s.starting)} before: every ${spanText(s.every)}`)
        .join("; ")
    : "";
  return [when, steps].filter(Boolean).join(" · ") || null;
}

// ---- Writes ----------------------------------------------------------------
// Every write goes through one database function call, so a list of items is
// applied all together or not at all; a single item is a list of one.
type Kind = Row["kind"];
type CreateItem = z.infer<typeof noteCreateBody>;
/** A patch item of any kind; the archive fields are accepted for memos only (memo schemas). */
type PatchItem = z.infer<typeof memoPatchBatch>[number];
/** Keys that are conditions or the archive switch, not edits of the content. */
const notContent = new Set(["id", "version", "archived", "if_archive_version"]);
const actorIds = (actor: Actor) => ({
  p_agent: actor.kind === "agent" ? actor.id : null,
  p_owner: actor.kind === "owner" ? actor.id : null,
  p_owner_id: actor.ownerId,
});
const at = (i: number, many: boolean) => (many ? `Item ${i + 1}: ` : "");

/** Maps the batch functions' errors (RL404/RL409/RLA09/RL400) to API errors. */
function rpc<T>(result: { data: T; error: { code?: string; message?: string } | null }): T {
  const e = result.error;
  if (!e) return result.data;
  if (e.code === "RL404") throw new ApiError(404, "not_found", e.message ?? "Not found.");
  // The functions raise RL409 for an edit made in between and for an attachment taken in between.
  if (e.code === "RL409")
    throw new ApiError(
      409,
      / changed since version /.test(e.message ?? "") ? "version_conflict" : "conflict",
      e.message ?? "Conflict.",
    );
  if (e.code === "RLA09")
    throw new ApiError(
      409,
      "archive_conflict",
      e.message ?? "The archive state changed. Read it again and retry.",
    );
  if (e.code === "RL400") throw new ApiError(400, "invalid_input", e.message ?? "Invalid input.");
  throw new ApiError(
    503,
    "service_unavailable",
    "The data service is unavailable. Try again shortly.",
  );
}

/** Loads notes of a kind by id within one tenant, in the given order; any missing id is a 404. */
async function loadMany(ownerId: string, ids: string[], kind: Kind | null) {
  const rows = (checked(
    await db()
      .from("notes")
      .select(select)
      .eq("owner_id", ownerId)
      .eq("author.owner_id", ownerId)
      .eq("files.owner_id", ownerId)
      .in("id", ids),
  ) ?? []) as unknown as Row[];
  const byId = new Map(rows.filter((r) => !kind || r.kind === kind).map((r) => [r.id, r]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length)
    throw new ApiError(
      404,
      "not_found",
      `No ${kind ? kindLabel[kind] : "note"} with id ${missing.join(", ")}. Nothing was changed.`,
    );
  return ids.map((id) => byId.get(id)!);
}

/**
 * Checks uploads before they are attached to a to-do or memo: the caller's own,
 * finished, not yet attached, reserved without a recipient. Copies each to its
 * sealed path; the database function then attaches them in the same call.
 * Returns the uploads, whose staging copies can go once they are attached.
 */
async function sealMemoUploads(actor: Actor, fileIds: string[]) {
  if (!fileIds.length) return [];
  const rows =
    checked(await db().from("files").select("*").eq("owner_id", actor.ownerId).in("id", fileIds)) ??
    [];
  if (rows.length !== fileIds.length)
    throw new ApiError(
      404,
      "attachment_unavailable",
      "An attachment is unavailable. Reserve and complete your own upload before attaching it.",
    );
  for (const file of rows) {
    if (
      file.owner_id !== actor.ownerId ||
      file.status !== "pending" ||
      file.recipient_agent_id ||
      Date.parse(file.expires_at) <= Date.now() ||
      file.uploader_agent_id !== (actor.kind === "agent" ? actor.id : null) ||
      file.uploader_owner_id !== (actor.kind === "owner" ? actor.id : null)
    )
      throw new ApiError(
        409,
        "attachment_unavailable",
        `File ${file.id} is not your pending upload for a to-do or memo. Reserve it without a recipient, upload it, then attach it.`,
      );
    if (!file.upload_completed_at)
      throw new ApiError(
        409,
        "upload_incomplete",
        `Complete the upload of ${file.name} before attaching it.`,
      );
  }
  const storage = db().storage.from(config().bucket);
  for (const file of rows) {
    const sealed = `sealed/${file.id}`;
    const existing = await storage.info(sealed);
    const bytes = (info: typeof existing) => Number(info.data?.size ?? info.data?.metadata?.size);
    if (existing.data) {
      if (bytes(existing) !== file.size)
        throw new ApiError(409, "file_size_mismatch", `${file.name} could not be finalized.`);
      continue;
    }
    const copied = await storage.copy(file.object_path, sealed);
    await ensureStorageFileActive(actor.ownerId, file.id, sealed);
    if (copied.error) {
      const done = await storage.info(sealed);
      if (!done.data || bytes(done) !== file.size)
        throw new ApiError(
          503,
          "storage_unavailable",
          "Could not finalize the attachment. Retry shortly.",
        );
    }
  }
  return rows as { id: string; object_path: string }[];
}

function checkCreate(kind: Kind, item: CreateItem, timeZone: string, i: number, many: boolean) {
  const p = at(i, many);
  if (!item.title && !item.body)
    throw new ApiError(400, "invalid_input", `${p}Give a title or a body.`);
  if (kind === "reminder" && !item.due_at)
    throw new ApiError(400, "invalid_input", `${p}A reminder needs due_at (ISO 8601 with offset).`);
  if (kind === "memo" && (item.due_at || item.done))
    throw new ApiError(400, "invalid_input", `${p}A memo has no due_at or done.`);
  if (kind !== "todo" && item.position !== undefined)
    throw new ApiError(
      400,
      "invalid_input",
      `${p}Only to-dos have a manual order; reminders follow due_at, memos the last change.`,
    );
  if (kind === "reminder" && item.file_ids)
    throw new ApiError(400, "invalid_input", `${p}Only to-dos and memos hold files.`);
  if (kind !== "reminder" && (item.repeat || item.before_due))
    throw new ApiError(400, "invalid_input", `${p}Only reminders repeat or have before_due steps.`);
  checkZone(item.repeat, timeZone, p);
  checkRules(item.due_at ?? null, item.repeat ?? null, item.before_due ?? null, timeZone, p);
}

export async function createNotes(actor: Actor, kind: Kind, items: CreateItem[], many: boolean) {
  items.forEach((item, i) => checkCreate(kind, item, actor.timeZone, i, many));
  const files = items.flatMap((item) => item.file_ids ?? []);
  if (new Set(files).size !== files.length)
    throw new ApiError(400, "invalid_input", "A file can be attached to one note only.");
  const uploads = await sealMemoUploads(actor, files);
  const ids = rpc(
    await db().rpc("notes_create_batch", {
      p_kind: kind,
      p_items: items.map((item) => ({
        title: item.title || firstLine(item.body),
        body: item.body,
        done: item.done,
        due_at: item.due_at ?? null,
        repeat: completeRepeat(item.repeat ?? null, item.due_at ?? null, actor.timeZone),
        stages: item.before_due ?? null,
        position: item.position ?? null,
        file_ids: item.file_ids ?? [],
      })),
      ...actorIds(actor),
    }),
  ) as string[];
  await clearStaging(actor.ownerId, uploads);
  await auditMany(actor, "note.create", ids);
  return (await loadMany(actor.ownerId, ids, kind)).map((row) => note(row, actor.timeZone));
}

/**
 * Applies changes to notes read earlier; with `version`, edits made in between
 * are refused. Memos may also be archived or restored (with or without edits);
 * an item that only switches the archive state leaves the content, version,
 * updated_at and files as they are.
 */
export async function updateNotes(actor: Actor, kind: Kind, items: PatchItem[], many: boolean) {
  const current = await loadMany(
    actor.ownerId,
    items.map((i) => i.id),
    kind,
  );
  const add: string[] = [],
    remove: string[] = [];
  const contentIds: string[] = [];
  const next = items.map((input, i) => {
    const row = current[i],
      p = at(i, many);
    if (input.version !== undefined && input.version !== row.version)
      throw new ApiError(
        409,
        "version_conflict",
        `${p}This ${kindLabel[kind]} changed since version ${input.version}. Read it again (current version ${row.version}) and retry.`,
      );
    if (kind !== "memo" && (input.archived !== undefined || input.if_archive_version !== undefined))
      throw new ApiError(400, "invalid_input", `${p}Only memos can be archived.`);
    if (input.if_archive_version !== undefined && input.if_archive_version !== row.archive_version)
      throw new ApiError(
        409,
        "archive_conflict",
        `${p}This memo's archive state changed since archive_version ${input.if_archive_version}. Read it again (current archive_version ${row.archive_version}) and retry.`,
      );
    const archive = {
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.if_archive_version !== undefined
        ? { if_archive_version: input.if_archive_version }
        : {}),
    };
    // No title in the item: the database function changes only the archive state.
    if (Object.keys(input).every((key) => notContent.has(key)))
      return { id: row.id, version: row.version, ...archive };
    contentIds.push(row.id);
    if (kind === "reminder" && (input.add_file_ids || input.remove_file_ids))
      throw new ApiError(400, "invalid_input", `${p}Only to-dos and memos hold files.`);
    if (kind !== "reminder" && (input.repeat || input.before_due))
      throw new ApiError(
        400,
        "invalid_input",
        `${p}Only reminders repeat or have before_due steps.`,
      );
    const attached = new Set((row.files ?? []).map((f) => f.id));
    const missing = (input.remove_file_ids ?? []).find((f) => !attached.has(f));
    if (missing)
      throw new ApiError(
        404,
        "not_found",
        `${p}File ${missing} is not attached to this ${kindLabel[kind]}.`,
      );
    add.push(...(input.add_file_ids ?? []));
    remove.push(...(input.remove_file_ids ?? []));
    const value = {
      title:
        input.title ??
        (input.body !== undefined && row.title === firstLine(row.body) && input.body
          ? firstLine(input.body)
          : row.title),
      body: input.body ?? row.body,
      done: input.done ?? row.done,
      due_at: input.due_at === undefined ? row.due_at : input.due_at,
      // A repeat sent without at takes its time from the (new) due_at.
      repeat:
        input.repeat === undefined
          ? row.repeat
          : completeRepeat(
              input.repeat,
              input.due_at === undefined ? row.due_at : input.due_at,
              actor.timeZone,
            ),
      stages: input.before_due === undefined ? row.stages : input.before_due,
    };
    if (kind === "reminder") checkZone(input.repeat, actor.timeZone, p);
    // Rules left as they are may no longer fit a day in a new time zone; that must not block other changes.
    if (
      kind === "reminder" &&
      (input.due_at !== undefined || input.repeat !== undefined || input.before_due !== undefined)
    )
      checkRules(value.due_at, value.repeat, value.stages, actor.timeZone, p);
    if (kind === "reminder" && !value.due_at)
      throw new ApiError(400, "invalid_input", `${p}A reminder needs due_at.`);
    if (kind === "memo" && (value.due_at || value.done))
      throw new ApiError(400, "invalid_input", `${p}A memo has no due_at or done.`);
    if (!value.title && !value.body)
      throw new ApiError(400, "invalid_input", `${p}Give a title or a body.`);
    return {
      id: row.id,
      version: row.version,
      ...value,
      add_file_ids: input.add_file_ids ?? [],
      remove_file_ids: input.remove_file_ids ?? [],
      ...archive,
    };
  });
  if (new Set(add).size !== add.length)
    throw new ApiError(400, "invalid_input", "A file can be attached to one note only.");
  const uploads = await sealMemoUploads(actor, add);
  const objects = await fileObjects(actor.ownerId, remove);
  const ids = rpc(
    await db().rpc("notes_update_batch", { p_kind: kind, p_items: next, ...actorIds(actor) }),
  ) as string[];
  await clearStaging(actor.ownerId, uploads);
  if (remove.length) await removeObjects(objects);
  const rows = await loadMany(actor.ownerId, ids, kind);
  // A concurrent archive must never be attributed to a content-only editor.
  const switched = rows.filter(
    (row, i) =>
      items[i].archived === Boolean(row.archived_at) &&
      row.archive_version === current[i].archive_version + 1,
  );
  if (contentIds.length) await auditMany(actor, "note.update", contentIds);
  const archivedIds = switched.filter((row) => row.archived_at).map((row) => row.id),
    restoredIds = switched.filter((row) => !row.archived_at).map((row) => row.id);
  if (archivedIds.length) await auditMany(actor, "note.archive", archivedIds);
  if (restoredIds.length) await auditMany(actor, "note.unarchive", restoredIds);
  return rows.map((row) => note(row, actor.timeZone));
}

/** Single PATCH with an optional to-do move. Validate the anchor before making edits. */
export async function updateNote(
  actor: Actor,
  id: string,
  input: z.infer<typeof memoPatchInput>,
  kind: Kind,
) {
  const current = await load(actor.ownerId, id, kind);
  if (input.version !== undefined && input.version !== current.version)
    throw new ApiError(
      409,
      "version_conflict",
      `This ${kindLabel[kind]} changed since version ${input.version}. Read it again (current version ${current.version}) and retry.`,
    );
  const { move, version, ...changes } = input;
  let position: number | undefined;
  if (move !== undefined) {
    if (current.kind !== "todo")
      throw new ApiError(
        400,
        "invalid_input",
        "Only to-dos have a manual order. Reminders follow due_at; memos follow the last change.",
      );
    position = await targetPosition(actor.ownerId, id, move);
  }
  if (Object.keys(changes).length) {
    const [row] = await updateNotes(
      actor,
      kind,
      [{ id, version: version ?? current.version, ...changes }],
      false,
    );
    if (position === undefined) return { data: row };
  }
  if (position !== undefined) {
    // Reordering alone leaves the edit version and timestamp unchanged.
    checked(
      await db().from("notes").update({ position }).eq("owner_id", actor.ownerId).eq("id", id),
    );
    await audit(actor, "note.move", id);
  }
  return { data: note(await load(actor.ownerId, id, kind), actor.timeZone) };
}

/** Deletes notes (of one kind, or any kind for the owner's bulk delete) with their files. All or nothing. */
export async function deleteNotes(actor: Actor, kind: Kind | null, ids: string[]) {
  const files: string[] = [];
  for (let offset = 0; ; offset += 100) {
    const rows =
      checked(
        await db()
          .from("files")
          .select("id")
          .eq("owner_id", actor.ownerId)
          .in("note_id", ids)
          .order("id")
          .range(offset, offset + 99),
      ) ?? [];
    files.push(...rows.map((row) => row.id));
    if (rows.length < 100) break;
  }
  const objects = await fileObjects(actor.ownerId, files);
  const deleted = rpc(
    await db().rpc("notes_delete_batch", { p_kind: kind, p_ids: ids, p_owner_id: actor.ownerId }),
  ) as number;
  const cleaned = files.length ? await removeObjects(objects) : true;
  await auditMany(actor, "note.delete", ids);
  return {
    deleted,
    files_deleted: files.length,
    cleanup: cleaned ? ("complete" as const) : ("incomplete" as const),
  };
}

/** Puts the listed to-dos in this order, in the places they already hold. */
export async function orderTodos(actor: Actor, ids: string[]) {
  rpc(await db().rpc("notes_order_todos", { p_ids: ids, p_owner_id: actor.ownerId }));
  await auditMany(actor, "note.move", ids);
  return (await loadMany(actor.ownerId, ids, "todo")).map((row) => note(row, actor.timeZone));
}
