"use client";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import {
  api,
  useApi,
  size,
  When,
  Empty,
  Loading,
  ErrorNotice,
  FormStatus,
  HttpError,
  GrowingTextarea,
  type FileInfo,
} from "./ui";
import { ImageStrip, type UploadState } from "./images";
import { isImage } from "./file-url";
import { uploadFile, type UploadReservation } from "./file-transfer";
import {
  RepeatFields,
  StageFields,
  nextDue,
  ruleLine,
  repeatDraft,
  repeatProblem,
  repeatValue,
  stagesProblem,
  stepsAllowed,
  type Repeat,
  type RepeatDraft,
  type Stage,
} from "./reminder-rules";
import { Icon } from "./icon";
import { SelectBox, confirmAndDelete, useSelection } from "./selection";
import { LinkedText } from "./linked-text";
import { MemoToast, useMemoPage, type ArchiveChange } from "./memo-archive";
import { visibleName } from "@/lib/file-name";
import { clockText, dayNumber, instant, pad, wallTime } from "@/lib/time-zone";
import { findLinks, titleLinks, withoutLeadingTitle } from "@/lib/linkify";

export type NoteKind = "todo" | "reminder" | "memo";
/** Each menu has its own API address. */
const notesPath: Record<NoteKind, string> = {
  todo: "/api/v1/todos",
  reminder: "/api/v1/reminders",
  memo: "/api/v1/memos",
};
type Person = { kind: "owner" | "agent" | "deleted"; handle: string | null; display_name: string };
type Note = {
  id: string;
  kind: NoteKind;
  title: string;
  body: string;
  done: boolean;
  due_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  author: Person;
  /** Who last changed its content; null when nobody has, or it is not known. */
  updated_by: Person | null;
  files?: FileInfo[];
  repeat?: Repeat | null;
  before_due?: Stage[] | null;
  /** Server-written description of the reminder's rules. */
  summary?: string | null;
};
const personName = (person: Person) =>
  person.kind === "agent" ? `@${person.handle}` : person.display_name;
/** The entered When time, or null while it is incomplete. */
function dueInstant(due: Due, timeZone: string) {
  const at = dueTo(due, timeZone);
  return at && at !== "invalid" ? at : null;
}
/** A reminder's repeat and before-due fields, checked and ready to send. */
function reminderRules(
  draft: RepeatDraft,
  stages: Stage[],
  dueAt: string | null,
  timeZone: string,
):
  { ok: true; repeat: Repeat | null; before_due: Stage[] | null } | { ok: false; message: string } {
  const problem =
    repeatProblem(draft, dueAt, timeZone) ?? (stepsAllowed(draft) ? stagesProblem(stages) : null);
  if (problem) return { ok: false, message: problem };
  return {
    ok: true,
    repeat: repeatValue(draft, timeZone),
    before_due: stages.length && stepsAllowed(draft) ? stages : null,
  };
}
const MAX_NOTE_FILES = 10,
  MAX_FILE_BYTES = 50_000_000;

/**
 * A memo's files while writing or editing it: attached files (images shown
 * as previews) that can be removed, and newly picked files that upload on save.
 */
function MemoFiles({
  attached,
  removed,
  onRemove,
  picked,
  pastedCount,
  onPick,
  onUnpick,
  disabled,
}: {
  attached: FileInfo[];
  removed: Set<string>;
  onRemove: (id: string) => void;
  picked: File[];
  pastedCount: number;
  onPick: (files: File[]) => void;
  onUnpick: (index: number) => void;
  disabled: boolean;
}) {
  const kept = attached.filter((f) => !removed.has(f.id));
  const total = kept.length + picked.length + pastedCount;
  const inputId = useRef(`memo-files-${Math.random().toString(36).slice(2)}`).current;
  return (
    <div className="memo-files">
      <div className="memo-files-head">
        <span>
          Files
          {total > 0 && (
            <span className="optional">
              {total} / {MAX_NOTE_FILES}
            </span>
          )}
        </span>
        <label
          className={`attachment-trigger${disabled || total >= MAX_NOTE_FILES ? " disabled" : ""}`}
          htmlFor={inputId}
        >
          <Icon name="paperclip" size={15} />
          Attach
        </label>
        <input
          id={inputId}
          className="sr-only"
          type="file"
          multiple
          disabled={disabled || total >= MAX_NOTE_FILES}
          onChange={(e) => {
            onPick(Array.from(e.target.files || []));
            e.target.value = "";
          }}
        />
      </div>
      {kept.map((f) => (
        <div className="selected-file" key={f.id}>
          <Icon name="file" size={18} />
          <span>
            {visibleName(f.name)}
            <small>{size(f.size)}</small>
          </span>
          <button
            type="button"
            className="icon-button"
            disabled={disabled}
            aria-label={`Remove ${visibleName(f.name)}`}
            title="Remove"
            onClick={() => onRemove(f.id)}
          >
            <Icon name="close" size={15} />
          </button>
        </div>
      ))}
      {picked.map((f, i) => (
        <div className="selected-file" key={`new-${i}-${f.name}`}>
          <Icon name="upload" size={18} />
          <span>
            {f.name}
            <small>{size(f.size)} · uploads when you save</small>
          </span>
          <button
            type="button"
            className="icon-button"
            disabled={disabled}
            aria-label={`Don’t attach ${f.name}`}
            title="Don’t attach"
            onClick={() => onUnpick(i)}
          >
            <Icon name="close" size={15} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Keeps attachments within the note's limits and explains why files were left out. */
function pickWithin(
  kind: "todo" | "memo",
  current: number,
  files: File[],
): { files: File[]; message: string } {
  const tooBig = files.filter((f) => f.size > MAX_FILE_BYTES || f.size === 0);
  const fit = files
    .filter((f) => f.size <= MAX_FILE_BYTES && f.size > 0)
    .slice(0, Math.max(0, MAX_NOTE_FILES - current));
  const dropped = files.length - tooBig.length - fit.length;
  const noteLabel = kind === "todo" ? "to-do" : "memo";
  const message = [
    tooBig.length
      ? `${tooBig.map((f) => f.name).join(", ")}: each file must be 1 byte to 50 MB.`
      : "",
    dropped ? `A ${noteLabel} holds at most ${MAX_NOTE_FILES} files.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { files: fit, message };
}

/** Uploads picked files once each (a retry after a failure reuses finished uploads). */
function useMemoUploads() {
  const done = useRef(new Map<File, string>());
  const [progress, setProgress] = useState("");
  async function upload(files: File[]) {
    const ids: string[] = [];
    for (const f of files) {
      let id = done.current.get(f);
      if (!id) {
        id = await uploadFile(f, null, setProgress);
        done.current.set(f, id);
      }
      ids.push(id);
    }
    setProgress("");
    return ids;
  }
  return { upload, progress, setProgress };
}

function extractPastedImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length && data.files) {
    for (const f of Array.from(data.files)) {
      if (f.type.startsWith("image/")) files.push(f);
    }
  }
  return files;
}

type PastedImage = {
  preview: FileInfo;
  source: File;
  localUrl: string;
  controller?: AbortController;
  reservation?: UploadReservation;
  uploadedId?: string;
  error?: string;
};

/** A pasted image keeps the same preview until the editor is saved or closed. */
function usePastedImages(
  kind: NoteKind,
  currentOtherCount: number,
  onError: (msg: string) => void,
) {
  const active = useRef(new Map<string, PastedImage>());
  const [items, setItems] = useState<PastedImage[]>([]);

  function refresh() {
    setItems([...active.current.values()]);
  }

  const clear = useCallback(() => {
    for (const item of active.current.values()) {
      item.controller?.abort();
      URL.revokeObjectURL(item.localUrl);
    }
    active.current.clear();
  }, []);
  useEffect(() => clear, [clear]);

  async function upload(item: PastedImage) {
    const id = item.preview.id;
    const controller = new AbortController();
    const pending = { ...item, controller, error: undefined };
    active.current.set(id, pending);
    refresh();
    try {
      const uploadedId = await uploadFile(
        item.source,
        null,
        () => {},
        item.reservation,
        (reservation) => {
          pending.reservation = reservation;
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      active.current.set(id, { ...pending, controller: undefined, uploadedId });
    } catch (e) {
      if (controller.signal.aborted) return;
      const reservation =
        e instanceof HttpError && [404, 422].includes(e.status) ? undefined : pending.reservation;
      active.current.set(id, {
        ...pending,
        controller: undefined,
        error: (e as Error).message,
        reservation,
      });
    }
    refresh();
  }

  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    if (kind === "reminder") return;
    const raw = extractPastedImages(e.clipboardData);
    if (!raw.length) return;
    e.preventDefault();
    const { files, message } = pickWithin(kind, currentOtherCount + active.current.size, raw);
    onError(message);
    for (const rawFile of files) {
      const ext = rawFile.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
      const source = rawFile.name
        ? rawFile
        : new File([rawFile], `pasted-image-${Date.now()}.${ext}`, { type: rawFile.type });
      const preview = {
        id: crypto.randomUUID(),
        name: source.name,
        size: source.size,
        content_type: source.type,
      };
      void upload({ preview, source, localUrl: URL.createObjectURL(source) });
    }
  }

  function remove(id: string) {
    const item = active.current.get(id);
    if (!item) return;
    item.controller?.abort();
    URL.revokeObjectURL(item.localUrl);
    active.current.delete(id);
    refresh();
  }

  function retry(id: string) {
    const item = active.current.get(id);
    if (item?.error) void upload(item);
  }

  return {
    items: items.map((item) => item.preview),
    ids: items.flatMap((item) => (item.uploadedId ? [item.uploadedId] : [])),
    localUrls: Object.fromEntries(items.map((item) => [item.preview.id, item.localUrl])),
    uploadStates: Object.fromEntries(
      items.flatMap<[string, UploadState]>((item) =>
        item.error
          ? [[item.preview.id, "failed"]]
          : item.controller
            ? [[item.preview.id, "uploading"]]
            : [],
      ),
    ),
    error: [...new Set(items.flatMap((item) => (item.error ? [item.error] : [])))].join(" "),
    uploading: items.some((item) => item.controller),
    has: (id: string) => active.current.has(id),
    onPaste,
    remove,
    retry,
    reset: () => {
      clear();
      refresh();
    },
  };
}
const copy: Record<
  NoteKind,
  { heading: string; lead: string; empty: string; add: string; create: string; titleLabel: string }
> = {
  todo: {
    heading: "To-dos",
    lead: "Shared tasks for you and your agents.",
    empty: "No to-dos here.",
    add: "Add to-do",
    create: "New to-do",
    titleLabel: "Task",
  },
  reminder: {
    heading: "Reminders",
    lead: "Dated reminders. Relay shows them here; it sends no notifications.",
    empty: "No reminders here.",
    add: "Add reminder",
    create: "New reminder",
    titleLabel: "Reminder",
  },
  memo: {
    heading: "Memos",
    lead: "Memos you and your agents keep editing.",
    empty: "No memos yet.",
    add: "Save memo",
    create: "New memo",
    titleLabel: "Title",
  },
};

// Dates are entered and shown as year . month . day hour:minute in the account's time zone.
type Due = { y: string; m: string; d: string; h: string; min: string };
function dueFrom(iso: string | null, timeZone: string): Due {
  const at = wallTime(iso ?? Date.now(), timeZone);
  return {
    y: String(at.y),
    m: pad(at.m),
    ...(iso ? { d: pad(at.d), h: pad(at.h), min: pad(at.min) } : { d: "", h: "09", min: "00" }),
  };
}
/** null when no day is entered; "invalid" when the parts do not form a real time. */
function dueTo(due: Due, timeZone: string): string | null | "invalid" {
  if (!due.d.trim()) return null;
  const [y, m, d, h, min] = [due.y, due.m, due.d, due.h || "0", due.min || "0"].map(Number);
  const at = instant({ y, m, d, h, min }, timeZone),
    real = wallTime(at, timeZone);
  return real.y === y &&
    real.m === m &&
    real.d === d &&
    real.h === h &&
    real.min === min &&
    y >= 2000
    ? new Date(at).toISOString()
    : "invalid";
}
function DueFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Due;
  onChange: (due: Due) => void;
}) {
  const part = (key: keyof Due, name: string, size: number, className?: string) => (
    <input
      className={className}
      aria-label={`${label} ${name}`}
      inputMode="numeric"
      maxLength={size}
      placeholder={
        name === "year"
          ? "YYYY"
          : name === "month"
            ? "MM"
            : name === "day"
              ? "DD"
              : name === "hour"
                ? "HH"
                : "mm"
      }
      value={value[key]}
      onChange={(e) => onChange({ ...value, [key]: e.target.value.replace(/\D/g, "") })}
    />
  );
  return (
    <div className="field">
      <span>{label}</span>
      <div className="due-fields" role="group" aria-label={label}>
        {part("y", "year", 4, "year")}
        <span>.</span>
        {part("m", "month", 2)}
        <span>.</span>
        {part("d", "day", 2)}
        <span className="gap" />
        {part("h", "hour", 2)}
        <span>:</span>
        {part("min", "minute", 2)}
      </div>
    </div>
  );
}
/** A to-do's due date is switched on or off; reminders always have one. */
function DueToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="due-toggle">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span>Due date</span>
    </label>
  );
}
function checkDue(
  kind: NoteKind,
  due: Due,
  timeZone: string,
  dueOn = true,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (kind === "memo" || (kind === "todo" && !dueOn)) return { ok: true, value: null };
  const value = dueTo(due, timeZone);
  if (value === "invalid")
    return {
      ok: false,
      message: "Check the date: year, month, day, hour and minute must form a real time.",
    };
  if (!value)
    return {
      ok: false,
      message:
        kind === "reminder"
          ? "A reminder needs a day."
          : "Enter the day, or switch the due date off.",
    };
  return { ok: true, value };
}

function dueLabel(note: Note, timeZone: string) {
  if (!note.due_at) return null;
  const now = Date.now(),
    dayOf = (at: number) => dayNumber(wallTime(at, timeZone));
  // A repeating reminder shows its next time; it is never overdue, only ended.
  if (note.repeat) {
    const next = nextDue(note.due_at, note.repeat, timeZone);
    if (next === null) return <span className="tag due-badge ended">Repeat ended</span>;
    const iso = new Date(next).toISOString();
    return (
      <span className="tag due-badge">
        <span className="due-dday">Next</span>{" "}
        {dayOf(next) === dayOf(now) ? (
          <time className="when" dateTime={iso}>
            {clockText(wallTime(next, timeZone))}
          </time>
        ) : (
          <When value={iso} timeZone={timeZone} />
        )}
      </span>
    );
  }
  const due = Date.parse(note.due_at);
  const diffDays = dayOf(due) - dayOf(now);
  const late = !note.done && due < now;
  const dBadge =
    diffDays === 0 ? "D-Day" : diffDays > 0 ? `D-${diffDays}` : `D+${Math.abs(diffDays)}`;
  const tone = note.done
    ? "done"
    : late
      ? "overdue"
      : diffDays === 0
        ? "today"
        : diffDays <= 3
          ? "soon"
          : "normal";
  return (
    <span className={`tag due-badge ${tone}`} title={late ? "Overdue" : undefined}>
      <span className="due-dday">{dBadge}</span> <When value={note.due_at} timeZone={timeZone} />
    </span>
  );
}

function Composer({
  kind,
  timeZone,
  onSaved,
  onCancel,
}: {
  kind: NoteKind;
  timeZone: string;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(""),
    [body, setBody] = useState(""),
    [due, setDue] = useState(() => dueFrom(null, timeZone)),
    [dueOn, setDueOn] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [picked, setPicked] = useState<File[]>([]);
  const [repeat, setRepeat] = useState<RepeatDraft>(() => repeatDraft(null, null, timeZone)),
    [stages, setStages] = useState<Stage[]>([]);
  const uploads = useMemoUploads();
  const pasted = usePastedImages(kind, picked.length, setError);
  const canPasteImages = kind === "todo" || kind === "memo";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || pasted.uploading) return;
    const checked = checkDue(kind, due, timeZone, dueOn);
    if (!checked.ok) {
      setError(checked.message);
      return;
    }
    const rules =
      kind === "reminder" ? reminderRules(repeat, stages, checked.value, timeZone) : null;
    if (rules && !rules.ok) {
      setError(rules.message);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const pickedIds = picked.length ? await uploads.upload(picked) : [];
      const fileIds = [...pickedIds, ...pasted.ids];
      await api(notesPath[kind], {
        method: "POST",
        body: JSON.stringify({
          ...(title.trim() ? { title } : {}),
          body,
          ...(checked.value ? { due_at: checked.value } : {}),
          ...(fileIds.length ? { file_ids: fileIds } : {}),
          ...(rules?.ok && rules.repeat ? { repeat: rules.repeat } : {}),
          ...(rules?.ok && rules.before_due ? { before_due: rules.before_due } : {}),
        }),
      });
      onSaved();
    } catch (e) {
      uploads.setProgress("");
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="panel stack note-composer wide-form" onSubmit={submit}>
      <label>
        <span>
          {copy[kind].titleLabel}
          {kind === "memo" && <span className="optional">Optional</span>}
        </span>
        <input
          value={title}
          maxLength={200}
          required={kind !== "memo"}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={
            kind === "todo"
              ? "Buy printer ink"
              : kind === "reminder"
                ? "Call the dentist"
                : "First line is used if empty"
          }
        />
      </label>
      {kind === "todo" && <DueToggle on={dueOn} onChange={setDueOn} />}
      {(kind === "reminder" || (kind === "todo" && dueOn)) && (
        <DueFields label={kind === "reminder" ? "When" : "Due"} value={due} onChange={setDue} />
      )}
      {kind === "reminder" && (
        <RepeatFields
          value={repeat}
          onChange={setRepeat}
          dueAt={dueInstant(due, timeZone)}
          timeZone={timeZone}
        />
      )}
      {kind === "reminder" && stepsAllowed(repeat) && (
        <StageFields value={stages} onChange={setStages} />
      )}
      <div>
        <label>
          <span>
            {kind === "memo" ? "Memo" : "Details"}
            {kind !== "memo" && <span className="optional">Optional</span>}
          </span>
          <GrowingTextarea
            className={kind === "memo" ? undefined : "short"}
            value={body}
            maxLength={50_000}
            required={kind === "memo" && !title.trim()}
            onChange={(e) => setBody(e.target.value)}
            onPaste={canPasteImages && !busy ? pasted.onPaste : undefined}
          />
        </label>
        {canPasteImages && pasted.items.length > 0 && (
          <div className="note-details-images">
            <ImageStrip
              images={pasted.items}
              localUrls={pasted.localUrls}
              uploadStates={pasted.uploadStates}
              onRetry={pasted.retry}
              onRemove={pasted.remove}
              disabled={busy}
            />
          </div>
        )}
      </div>
      {kind === "memo" && (
        <MemoFiles
          attached={[]}
          removed={new Set()}
          onRemove={() => undefined}
          picked={picked}
          pastedCount={pasted.items.length}
          disabled={busy}
          onPick={(files) => {
            const r = pickWithin("memo", picked.length + pasted.items.length, files);
            setPicked([...picked, ...r.files]);
            setError(r.message);
          }}
          onUnpick={(i) => setPicked(picked.filter((_, j) => j !== i))}
        />
      )}
      <FormStatus
        error={error || pasted.error}
        message={uploads.progress || (busy ? "Saving…" : "")}
      />
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button disabled={busy || pasted.uploading}>{copy[kind].add}</button>
      </div>
    </form>
  );
}

// ---- Drag to reorder (to-dos) ------------------------------------------
// Press anywhere on a row and move 5px (or long-press on touch) to drag.
// Presses on controls and the image strip
// never start a drag. Keyboard: focus the row, Space to pick up, arrows, Space.
const onControl = (target: EventTarget | null) =>
  target instanceof Element &&
  !!target.closest("button, input, label, a, textarea, select, .image-strip");
class RowMouseSensor extends MouseSensor {
  static activators = [
    {
      eventName: "onMouseDown" as const,
      handler: (...args: Parameters<(typeof MouseSensor.activators)[0]["handler"]>) =>
        !onControl(args[0].nativeEvent.target) && MouseSensor.activators[0].handler(...args),
    },
  ];
}
class RowTouchSensor extends TouchSensor {
  static activators = [
    {
      eventName: "onTouchStart" as const,
      handler: (...args: Parameters<(typeof TouchSensor.activators)[0]["handler"]>) =>
        !onControl(args[0].nativeEvent.target) && TouchSensor.activators[0].handler(...args),
    },
  ];
}
class RowKeyboardSensor extends KeyboardSensor {
  static activators = [
    {
      eventName: "onKeyDown" as const,
      handler: (...args: Parameters<(typeof KeyboardSensor.activators)[0]["handler"]>) =>
        args[0].target === args[0].currentTarget && KeyboardSensor.activators[0].handler(...args),
    },
  ];
}
type Drag = ReturnType<typeof useSortable>;
type RowProps = {
  note: Note;
  timeZone: string;
  onChange: () => void;
  onEditing: (delta: number) => void;
  selected: boolean;
  onToggle: (id: string) => void;
  archive?: {
    archivedAt: string | null;
    disabled: boolean;
    move: () => void;
    remove: () => void;
  };
};
const SortableNoteRow = memo(function SortableNoteRow(props: RowProps) {
  const drag = useSortable({ id: props.note.id });
  return <NoteRow {...props} drag={drag} />;
});

const NoteRow = memo(function NoteRow({
  note,
  timeZone,
  onChange,
  onEditing,
  selected,
  onToggle,
  drag,
  archive,
}: RowProps & { drag?: Drag }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(note.title),
    [body, setBody] = useState(note.body),
    [due, setDue] = useState(() => dueFrom(note.due_at, timeZone)),
    [dueOn, setDueOn] = useState(Boolean(note.due_at));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [removed, setRemoved] = useState<Set<string>>(new Set()),
    [picked, setPicked] = useState<File[]>([]);
  const [repeat, setRepeat] = useState(() => repeatDraft(note.repeat, note.due_at, timeZone)),
    [stages, setStages] = useState<Stage[]>(note.before_due ?? []);
  const uploads = useMemoUploads();
  const files = note.files ?? [];
  const canPasteImages = note.kind === "todo" || note.kind === "memo";
  const pasted = usePastedImages(note.kind, files.length - removed.size + picked.length, setError);
  const keptImages = useMemo(
    () => files.filter((f) => !removed.has(f.id) && isImage(f)),
    [files, removed],
  );
  const rowImages = useMemo(() => files.filter((f) => isImage(f)), [files]);
  const editImages = useMemo(() => [...keptImages, ...pasted.items], [keptImages, pasted.items]);
  // Saved text is shown with its web addresses linked. A reminder's body drops
  // its repeated title, unless that cut would split an address.
  const shown = useMemo(() => {
    const links = findLinks(note.body);
    const body =
      note.kind === "reminder"
        ? withoutLeadingTitle(note.title, note.body, links)
        : { body: note.body, links };
    return { title: titleLinks(note.title, note.body), body: body.body, bodyLinks: body.links };
  }, [note.kind, note.title, note.body]);

  // While this row is being edited, the list does not refresh underneath it.
  useEffect(() => {
    if (!editing) return;
    onEditing(1);
    return () => onEditing(-1);
  }, [editing, onEditing]);
  async function patch(changes: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      const addPicked = picked.length ? await uploads.upload(picked) : [];
      const add = [...addPicked, ...pasted.ids];
      const fileChanges = canPasteImages
        ? {
            ...(add.length ? { add_file_ids: add } : {}),
            ...(removed.size ? { remove_file_ids: [...removed] } : {}),
          }
        : {};
      await api(`${notesPath[note.kind]}/${note.id}`, {
        method: "PATCH",
        body: JSON.stringify({ ...changes, ...fileChanges, version: note.version }),
      });
      pasted.reset();
      setEditing(false);
      onChange();
    } catch (e) {
      uploads.setProgress("");
      setError(
        e instanceof HttpError && e.status === 409
          ? "Someone changed this note in the meantime. Reload to see the latest version, then edit again."
          : (e as Error).message,
      );
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    const withFiles = files.length
      ? ` Its ${files.length === 1 ? "file is" : `${files.length} files are`} deleted too.`
      : "";
    if (!window.confirm(`Delete “${note.title}”?${withFiles} This cannot be undone.`)) return;
    if (archive) return archive.remove();
    setBusy(true);
    setError("");
    try {
      await api(`${notesPath[note.kind]}/${note.id}`, { method: "DELETE" });
      onChange();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  const author = personName(note.author);
  const editor = note.updated_by && personName(note.updated_by);
  const shownBody = shown.body;
  const disabled = busy || archive?.disabled;
  const moveLabel = archive?.archivedAt ? "Restore" : "Archive";
  const dragStyle = drag
    ? { transform: CSS.Translate.toString(drag.transform), transition: drag.transition }
    : undefined;
  if (editing)
    return (
      <div ref={drag?.setNodeRef} style={dragStyle} className="list-row note-row editing">
        <form
          className="stack note-edit wide-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || pasted.uploading) return;
            const checked = checkDue(note.kind, due, timeZone, dueOn);
            if (!checked.ok) {
              setError(checked.message);
              return;
            }
            const rules =
              note.kind === "reminder"
                ? reminderRules(repeat, stages, checked.value, timeZone)
                : null;
            if (rules && !rules.ok) {
              setError(rules.message);
              return;
            }
            patch({
              title,
              body,
              ...(note.kind === "memo" ? {} : { due_at: checked.value }),
              ...(rules?.ok ? { repeat: rules.repeat, before_due: rules.before_due } : {}),
            });
          }}
        >
          <label>
            <span>{copy[note.kind].titleLabel}</span>
            <input
              value={title}
              maxLength={200}
              required
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          {note.kind === "todo" && <DueToggle on={dueOn} onChange={setDueOn} />}
          {(note.kind === "reminder" || (note.kind === "todo" && dueOn)) && (
            <DueFields
              label={note.kind === "reminder" ? "When" : "Due"}
              value={due}
              onChange={setDue}
            />
          )}
          {note.kind === "reminder" && (
            <RepeatFields
              value={repeat}
              onChange={setRepeat}
              dueAt={dueInstant(due, timeZone)}
              timeZone={timeZone}
            />
          )}
          {note.kind === "reminder" && stepsAllowed(repeat) && (
            <StageFields value={stages} onChange={setStages} />
          )}
          <div>
            <label>
              <span>{note.kind === "memo" ? "Memo" : "Details"}</span>
              <GrowingTextarea
                className={note.kind === "memo" ? undefined : "short"}
                value={body}
                maxLength={50_000}
                onChange={(e) => setBody(e.target.value)}
                onPaste={canPasteImages && !busy ? pasted.onPaste : undefined}
              />
            </label>
            {canPasteImages && editImages.length > 0 && (
              <div className="note-details-images">
                <ImageStrip
                  images={editImages}
                  localUrls={pasted.localUrls}
                  uploadStates={pasted.uploadStates}
                  onRetry={pasted.retry}
                  disabled={busy}
                  onRemove={(id) => {
                    if (pasted.has(id)) pasted.remove(id);
                    else setRemoved((prev) => new Set([...prev, id]));
                  }}
                />
              </div>
            )}
          </div>
          {note.kind === "memo" && (
            <MemoFiles
              attached={files}
              removed={removed}
              picked={picked}
              pastedCount={pasted.items.length}
              disabled={busy}
              onRemove={(id) => setRemoved(new Set([...removed, id]))}
              onPick={(list) => {
                const r = pickWithin(
                  "memo",
                  files.length - removed.size + picked.length + pasted.items.length,
                  list,
                );
                setPicked([...picked, ...r.files]);
                setError(r.message);
              }}
              onUnpick={(i) => setPicked(picked.filter((_, j) => j !== i))}
            />
          )}
          <FormStatus
            error={error || pasted.error}
            message={uploads.progress || (busy ? "Saving…" : "")}
          />
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setTitle(note.title);
                setBody(note.body);
                setDue(dueFrom(note.due_at, timeZone));
                setDueOn(Boolean(note.due_at));
                setRemoved(new Set());
                setPicked([]);
                pasted.reset();
                setRepeat(repeatDraft(note.repeat, note.due_at, timeZone));
                setStages(note.before_due ?? []);
                setError("");
              }}
            >
              Cancel
            </button>
            <button disabled={busy || pasted.uploading}>Save</button>
          </div>
        </form>
      </div>
    );
  return (
    <div
      ref={drag?.setNodeRef}
      style={dragStyle}
      className={`list-row note-row ${note.kind}${note.done ? " done" : ""}${selected ? " selected" : ""}${drag ? " sortable" : ""}${drag?.isDragging ? " dragging" : ""}`}
      {...(drag
        ? { ...drag.attributes, ...drag.listeners, "aria-roledescription": "draggable to-do" }
        : {})}
    >
      <SelectBox
        checked={selected}
        label={`Select “${note.title}”`}
        onChange={() => onToggle(note.id)}
        disabled={archive?.disabled}
      />
      {note.kind !== "memo" && (
        <button
          type="button"
          role="checkbox"
          aria-checked={note.done}
          className="done-toggle"
          disabled={busy}
          aria-label={
            note.done ? `Mark “${note.title}” as not done` : `Mark “${note.title}” as done`
          }
          onClick={() => patch({ done: !note.done })}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m5 12.5 4.5 4.5L19 7.5" />
          </svg>
        </button>
      )}
      <div className="row-main">
        <div className="row-title">
          <LinkedText text={note.title} links={shown.title} />
        </div>
        {shownBody && (
          <div className={note.kind === "memo" ? "note-body" : "row-preview"}>
            <LinkedText text={shownBody} links={shown.bodyLinks} />
          </div>
        )}
        {canPasteImages && rowImages.length > 0 && <ImageStrip images={rowImages} />}
        {(note.repeat || note.before_due?.length) && note.summary && (
          <div className="row-rules" title={note.summary}>
            <Icon name="reminder" size={12} />
            <span>{ruleLine(note.due_at, note.repeat, note.before_due, timeZone)}</span>
          </div>
        )}
        <div className="row-meta">
          {dueLabel(note, timeZone)}
          <span className="note-attribution">
            {editor && editor !== author ? (
              <span className="note-edited" title={`${author}, edited by ${editor}`}>
                <span>{author}</span>
                <span>edited by {editor}</span>
                <When value={note.updated_at} timeZone={timeZone} />
              </span>
            ) : (
              <>
                <span>{author}</span>
                <span>
                  {note.updated_at === note.created_at ? "added" : "updated"}{" "}
                  <When value={note.updated_at} timeZone={timeZone} />
                </span>
              </>
            )}
            {archive?.archivedAt && (
              <span>
                Archived <When value={archive.archivedAt} timeZone={timeZone} />
              </span>
            )}
          </span>
          {files.length > 0 && (
            <span
              className="tag"
              title={`${files.length} ${files.length === 1 ? "file" : "files"}. Edit to view or change them.`}
            >
              <Icon name="paperclip" size={11} />
              {files.length}
              <span className="sr-only"> {files.length === 1 ? "file" : "files"}</span>
            </span>
          )}
        </div>
        <ErrorNotice message={error} />
      </div>
      <div className="actions note-actions">
        <button
          type="button"
          className="secondary small row-action"
          disabled={disabled}
          aria-label={`Edit “${note.title}”`}
          title="Edit"
          onClick={() => setEditing(true)}
        >
          <Icon name="pencil" size={16} />
          <span className="label">Edit</span>
        </button>
        {archive && (
          <button
            type="button"
            className="secondary small row-action"
            disabled={disabled}
            aria-label={`${moveLabel} “${note.title}”`}
            title={moveLabel}
            onClick={archive.move}
          >
            <Icon name={archive.archivedAt ? "restore" : "archive"} size={16} />
            <span className="label">{moveLabel}</span>
          </button>
        )}
        <button
          type="button"
          className="danger small row-action"
          disabled={disabled}
          aria-label={`Delete “${note.title}”`}
          title="Delete"
          onClick={remove}
        >
          <Icon name="trash" size={16} />
          <span className="label">Delete</span>
        </button>
      </div>
    </div>
  );
});

/** timeZone is the account's: every time on these pages is entered and shown in it. */
export default function Notes({ kind, timeZone }: { kind: NoteKind; timeZone: string }) {
  return kind === "memo" ? (
    <Memos timeZone={timeZone} />
  ) : (
    <Tasks kind={kind} timeZone={timeZone} />
  );
}

function Tasks({ kind, timeZone }: { kind: "todo" | "reminder"; timeZone: string }) {
  const [status, setStatus] = useState("open");
  const [cursor, setCursor] = useState("");
  const [composing, setComposing] = useState(false);
  // Live: changes by agents appear within 10 seconds, except while an edit,
  // a drag or a delete is under way.
  const [editingCount, setEditingCount] = useState(0),
    [dragging, setDragging] = useState(false);
  const [deleting, setDeleting] = useState(false),
    [failure, setFailure] = useState("");
  const onEditing = useCallback((delta: number) => setEditingCount((n) => n + delta), []);
  const { data, error, loading, reload } = useApi<{ data: Note[]; next_cursor: string | null }>(
    `${notesPath[kind]}?status=${status}&limit=100${cursor ? `&cursor=${cursor}` : ""}`,
    { live: true, paused: editingCount > 0 || dragging || deleting },
  );
  const rows = data?.data ?? [];
  const selection = useSelection(rows.map((n) => n.id));
  const toggleRef = useRef(selection.toggle);
  toggleRef.current = selection.toggle;
  const onToggle = useCallback((id: string) => toggleRef.current(id), []);
  const nouns: Record<NoteKind, [string, string]> = {
    todo: ["to-do", "to-dos"],
    reminder: ["reminder", "reminders"],
    memo: ["memo", "memos"],
  };
  async function removeSelected() {
    setDeleting(true);
    setFailure("");
    try {
      if (await confirmAndDelete(selection, nouns[kind], "/api/owner/notes/delete")) reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setDeleting(false);
    }
  }
  // To-dos: the dropped order shows at once; the server is told where the
  // item now sits (before the next row, or after the previous one).
  const [order, setOrder] = useState<string[] | null>(null);
  useEffect(() => setOrder(null), [data]);
  const shown = useMemo(() => {
    if (!order) return rows;
    const byId = new Map(rows.map((n) => [n.id, n]));
    return order.map((id) => byId.get(id)).filter((n): n is Note => Boolean(n));
  }, [order, rows]);
  const sensors = useSensors(
    useSensor(RowMouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(RowTouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(RowKeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  async function onDragEnd({ active, over }: DragEndEvent) {
    setDragging(false);
    if (!over || active.id === over.id) return;
    const ids = shown.map((n) => n.id);
    const next = arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
    setOrder(next);
    const at = next.indexOf(String(active.id));
    const move = next[at + 1] ? { before: next[at + 1] } : { after: next[at - 1] };
    setFailure("");
    try {
      await api(`${notesPath.todo}/${active.id}`, {
        method: "PATCH",
        body: JSON.stringify({ move }),
      });
    } catch (e) {
      setFailure(`Could not save the new order: ${(e as Error).message}`);
      reload();
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>{copy[kind].heading}</h1>
          <p className="muted">{copy[kind].lead} Every agent can read and edit these.</p>
        </div>
        {!composing && (
          <button className="button" onClick={() => setComposing(true)}>
            <Icon name="plus" size={16} /> {copy[kind].create}
          </button>
        )}
      </div>
      {composing && (
        <Composer
          kind={kind}
          timeZone={timeZone}
          onCancel={() => setComposing(false)}
          onSaved={() => {
            setComposing(false);
            setCursor("");
            reload();
          }}
        />
      )}
      <div className="mailbox-tabs" role="group" aria-label="Show">
        {(["open", "done", "all"] as const).map((value) => (
          <button
            key={value}
            className="secondary small"
            aria-pressed={status === value}
            onClick={() => {
              setCursor("");
              setStatus(value);
            }}
          >
            {value === "open" ? "Open" : value === "done" ? "Done" : "All"}
          </button>
        ))}
      </div>
      <ErrorNotice message={failure || error} />
      {loading ? (
        <Loading />
      ) : (
        <div className="panel flush">
          {rows.length > 0 && (
            <div className="list-toolbar">
              <SelectBox
                checked={selection.all}
                partial={selection.partial}
                label={`Select all ${copy[kind].heading.toLowerCase()}`}
                onChange={selection.toggleAll}
                disabled={deleting}
              />
              <span className="list-toolbar-label">
                {selection.count
                  ? `${selection.count} selected`
                  : `${rows.length} ${copy[kind].heading.toLowerCase()}`}
              </span>
              {selection.count > 0 && (
                <button
                  type="button"
                  className="danger small"
                  disabled={deleting}
                  onClick={removeSelected}
                >
                  {deleting
                    ? "Deleting…"
                    : selection.all
                      ? "Delete all"
                      : `Delete ${selection.count}`}
                </button>
              )}
            </div>
          )}
          {rows.length ? (
            kind === "todo" && status !== "done" ? (
              <DndContext
                id={`order-${kind}`}
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={[restrictToVerticalAxis, restrictToParentElement]}
                onDragStart={() => setDragging(true)}
                onDragCancel={() => setDragging(false)}
                onDragEnd={onDragEnd}
              >
                <SortableContext
                  items={shown.map((n) => n.id)}
                  strategy={verticalListSortingStrategy}
                >
                  {shown.map((n) => (
                    <SortableNoteRow
                      key={`${n.id}:${n.version}`}
                      note={n}
                      timeZone={timeZone}
                      onChange={reload}
                      onEditing={onEditing}
                      selected={selection.has(n.id)}
                      onToggle={onToggle}
                    />
                  ))}
                </SortableContext>
              </DndContext>
            ) : (
              shown.map((n) => (
                <NoteRow
                  key={`${n.id}:${n.version}`}
                  note={n}
                  timeZone={timeZone}
                  onChange={reload}
                  onEditing={onEditing}
                  selected={selection.has(n.id)}
                  onToggle={onToggle}
                />
              ))
            )
          ) : (
            !error && (
              <Empty title={copy[kind].empty}>
                <p>Anything you or an agent adds appears here.</p>
              </Empty>
            )
          )}
        </div>
      )}
      <div className="actions">
        {cursor && (
          <button className="secondary small" onClick={() => setCursor("")}>
            Back to start
          </button>
        )}
        {data?.next_cursor && (
          <button className="secondary small" onClick={() => setCursor(data.next_cursor!)}>
            More →
          </button>
        )}
      </div>
    </>
  );
}

type Memo = Note & { kind: "memo"; archived_at: string | null; archive_version: number };

function Memos({ timeZone }: { timeZone: string }) {
  const [archived, setArchived] = useState(false),
    [cursor, setCursor] = useState("");
  const [composing, setComposing] = useState(false),
    [editing, setEditing] = useState(0);
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState("");
  const writing = useRef(false);
  const [undo, setUndo] = useState<ArchiveChange[] | null>(null);
  const onEditing = useCallback((delta: number) => setEditing((n) => n + delta), []);
  const locked = busy || editing > 0 || composing;
  const { page, error, loading, drop, reload } = useMemoPage<Memo>(
    `${notesPath.memo}?limit=100${archived ? "&archived=only" : ""}${cursor ? `&cursor=${cursor}` : ""}`,
    busy || editing > 0,
  );
  const rows = page?.data ?? [];
  const selection = useSelection(rows.map((n) => n.id));
  const moveLabel = archived ? "Restore" : "Archive";
  const emptyPage = Boolean(cursor && page && !rows.length);
  useEffect(() => {
    if (emptyPage) setCursor("");
  }, [emptyPage]);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  function navigate(nextArchived: boolean, nextCursor = "") {
    if (locked) return;
    selection.clear();
    setFailure("");
    setCursor(nextCursor);
    setArchived(nextArchived);
  }

  async function write(action: () => Promise<void>) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setFailure("");
    try {
      await action();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      writing.current = false;
      setBusy(false);
      reload();
    }
  }

  function changeArchive(changes: ArchiveChange[], undoing = false) {
    if (!changes.length) return;
    void write(async () => {
      setUndo(null);
      try {
        await api(notesPath.memo, { method: "PATCH", body: JSON.stringify(changes) });
      } catch (e) {
        if (e instanceof HttpError && (e.status === 409 || e.status === 404)) {
          selection.clear();
          setFailure(
            undoing
              ? "A memo changed or was deleted. Nothing was undone."
              : "A memo changed or was deleted. Nothing was moved. Review the list and try again.",
          );
          return;
        }
        throw e;
      }
      // The response may already include a later change by another agent.
      // Undo only our own transition, as one conditional batch.
      if (!undoing)
        setUndo(
          changes.map(({ id, archived, if_archive_version }) => ({
            id,
            archived: !archived,
            if_archive_version: if_archive_version + 1,
          })),
        );
      if (changes[0].archived !== archived && !editing)
        drop(new Set(changes.map((item) => item.id)));
      selection.clear();
    });
  }

  function move(memos: Memo[]) {
    if (
      memos.some(
        (n) => !Number.isSafeInteger(n.archive_version) || Boolean(n.archived_at) !== archived,
      )
    ) {
      setFailure("Could not verify the archive state. Refresh the list and try again.");
      reload();
      return;
    }
    changeArchive(
      memos.map((n) => ({ id: n.id, archived: !archived, if_archive_version: n.archive_version })),
    );
  }

  function removeSelected() {
    void write(async () => {
      if (await confirmAndDelete(selection, ["memo", "memos"], "/api/owner/notes/delete"))
        drop(selection.selected);
    });
  }

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>{copy.memo.heading}</h1>
          <p className="muted">{copy.memo.lead} Every agent can read and edit these.</p>
        </div>
        {!archived && !composing && (
          <button className="button" disabled={locked} onClick={() => setComposing(true)}>
            <Icon name="plus" size={16} /> {copy.memo.create}
          </button>
        )}
      </div>
      <div className="mailbox-tabs" role="group" aria-label="Memos">
        <button
          className="secondary small"
          aria-pressed={!archived}
          disabled={locked}
          onClick={() => navigate(false)}
        >
          Active
        </button>
        <button
          className="secondary small"
          aria-pressed={archived}
          disabled={locked}
          onClick={() => navigate(true)}
        >
          Archived
        </button>
        {(editing > 0 || composing) && (
          <span className="memo-edit-hint">Save or cancel to switch tabs.</span>
        )}
      </div>
      {composing && (
        <Composer
          kind="memo"
          timeZone={timeZone}
          onCancel={() => setComposing(false)}
          onSaved={() => {
            setComposing(false);
            selection.clear();
            setCursor("");
            reload();
          }}
        />
      )}
      {error && (
        <div className="notice error" role="alert">
          {error}{" "}
          <button type="button" className="secondary small" onClick={reload}>
            Try again
          </button>
        </div>
      )}
      {loading || emptyPage ? (
        <Loading />
      ) : (
        page && (
          <div className="panel flush">
            {rows.length > 0 && (
              <div className="list-toolbar memo-toolbar">
                <SelectBox
                  checked={selection.all}
                  partial={selection.partial}
                  label="Select all memos"
                  onChange={selection.toggleAll}
                  disabled={locked}
                />
                {selection.count ? (
                  <div className="list-toolbar-selected">
                    <span>{selection.count} selected</span>
                    <span className="list-toolbar-buttons">
                      <button
                        type="button"
                        className="secondary small"
                        disabled={locked}
                        onClick={() => move(rows.filter((n) => selection.has(n.id)))}
                      >
                        <Icon name={archived ? "restore" : "archive"} size={14} />
                        {moveLabel} {selection.count}
                      </button>
                      <button
                        type="button"
                        className="danger small"
                        disabled={locked}
                        onClick={removeSelected}
                      >
                        Delete {selection.count}
                      </button>
                    </span>
                  </div>
                ) : (
                  <span className="list-toolbar-label">
                    {rows.length} {rows.length === 1 ? "memo" : "memos"}
                  </span>
                )}
              </div>
            )}
            {rows.map((n) => (
              <NoteRow
                key={`${n.id}:${n.version}`}
                note={n}
                timeZone={timeZone}
                onChange={reload}
                onEditing={onEditing}
                selected={selection.has(n.id)}
                onToggle={selection.toggle}
                archive={{
                  archivedAt: n.archived_at,
                  disabled: locked,
                  move: () => move([n]),
                  remove: () =>
                    void write(async () => {
                      await api(`${notesPath.memo}/${n.id}`, { method: "DELETE" });
                      drop(new Set([n.id]));
                    }),
                }}
              />
            ))}
            {!rows.length && (
              <Empty title={archived ? "No archived memos" : "No active memos"}>
                <p>
                  {archived
                    ? "Memos you or an agent archive appear here. Restore a memo to move it back to Active."
                    : "Create a memo or restore one from Archived."}
                </p>
              </Empty>
            )}
          </div>
        )
      )}
      <div className="actions">
        {cursor && (
          <button className="secondary small" disabled={locked} onClick={() => navigate(archived)}>
            Back to start
          </button>
        )}
        {page?.next_cursor && (
          <button
            className="secondary small"
            disabled={locked}
            onClick={() => navigate(archived, page.next_cursor!)}
          >
            More →
          </button>
        )}
      </div>
      <MemoToast
        undo={undo}
        failure={failure}
        busy={busy}
        onUndo={() => undo && changeArchive(undo, true)}
        onDismiss={() => setFailure("")}
      />
    </>
  );
}
