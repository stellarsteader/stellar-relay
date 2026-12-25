"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./icon";
import { ImageStrip } from "./images";
import { downloadFile, isImage } from "./file-url";
import { visibleName } from "@/lib/file-name";
import { clockText, dateText, wallTime } from "@/lib/time-zone";

export class HttpError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public retryAfter?: string,
  ) {
    super(message);
  }
}
export async function api<T = Record<string, unknown>>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const payload = await response.json().catch((error) => {
    if (response.ok || init.signal?.aborted) throw error;
    return null;
  });
  if (!response.ok)
    throw new HttpError(
      payload?.error?.message || "The request failed.",
      response.status,
      payload?.error?.code,
      response.headers.get("Retry-After") ?? undefined,
    );
  return payload as T;
}
/**
 * Reads an API path. Reloads keep showing the current data (only a new path
 * shows the loading state). With `live`, the data is re-read every 10 seconds
 * while the page is visible and at once when it becomes visible or focused
 * again; never while `paused` (e.g. an edit is open). Unchanged responses do
 * not re-render.
 */
export function useApi<T>(
  path: string,
  { live = false, paused = false }: { live?: boolean; paused?: boolean } = {},
) {
  const [data, setData] = useState<T | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [revision, setRevision] = useState(0);
  const current = useRef({ path: "", json: "" });
  const busy = useRef(false);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  useEffect(() => {
    let alive = true;
    const newPath = current.current.path !== path;
    if (newPath) {
      current.current = { path, json: "" };
      setLoading(true);
    }
    setError("");
    api<T>(path)
      .then((x) => {
        if (!alive) return;
        const json = JSON.stringify(x);
        if (json !== current.current.json) {
          current.current.json = json;
          setData(x);
        }
      })
      .catch((e) => {
        if (alive) setError(e.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [path, revision]);
  useEffect(() => {
    if (!live) return;
    const refresh = async () => {
      if (busy.current || pausedRef.current || document.visibilityState !== "visible") return;
      busy.current = true;
      try {
        const x = await api<T>(path);
        const json = JSON.stringify(x);
        if (current.current.path === path && json !== current.current.json && !pausedRef.current) {
          current.current.json = json;
          setData(x);
        }
      } catch {
        // A missed refresh is retried on the next tick.
      } finally {
        busy.current = false;
      }
    };
    const timer = setInterval(refresh, 10_000);
    const onReturn = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [live, path]);
  return { data, error, loading, reload: () => setRevision((x) => x + 1) };
}
/**
 * A text area that grows with its text, so long text scrolls with the page
 * instead of inside a box. Uses CSS field-sizing where available, else sets
 * the height after each change.
 */
export function GrowingTextarea({
  className,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || CSS.supports("field-sizing", "content")) return;
    // Collapsing to "auto" for a moment can scroll the page; keep its position.
    const scrollers = [el.closest(".main"), el.closest(".app")].filter(
      (x): x is HTMLElement => !!x,
    );
    const tops = scrollers.map((x) => x.scrollTop);
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
    scrollers.forEach((x, i) => {
      x.scrollTop = tops[i];
    });
  }, [props.value]);
  return <textarea ref={ref} className={`grow${className ? ` ${className}` : ""}`} {...props} />;
}
export function ErrorNotice({ message }: { message: string }) {
  return message ? (
    <div className="notice error" role="alert">
      {message}
    </div>
  ) : null;
}
/** Reserves the same space for form feedback before and after a request. */
export function FormStatus({
  error = "",
  message = "",
  fallback = "",
}: {
  error?: string;
  message?: string;
  fallback?: string;
}) {
  return (
    <div
      className={`form-status${error ? " error" : ""}`}
      tabIndex={error || message ? 0 : undefined}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {error || message || fallback}
    </div>
  );
}
export function Loading() {
  return (
    <div className="panel skeleton" role="status">
      <span className="loading-dot">Loading…</span>
    </div>
  );
}
export function Empty({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-mark" aria-hidden="true">
        <Icon name="inbox" size={23} />
      </div>
      <h2>{title}</h2>
      {children}
    </div>
  );
}
/** Year-month-day weekday hour:minute, e.g. 2026-11-29 Sun 03:37, in the given time zone or else the reader's own. */
export const date = (value: string, timeZone?: string) => {
  const t = wallTime(value, timeZone);
  return `${dateText(t)} ${t.day[0].toUpperCase()}${t.day.slice(1)} ${clockText(t)}`;
};
/** The same date as an element whose year is dropped on narrow screens when it is this year. */
export function When({ value, timeZone }: { value: string; timeZone?: string }) {
  const text = date(value, timeZone);
  const thisYear = text.startsWith(`${wallTime(Date.now(), timeZone).y}-`);
  return (
    <time className="when" dateTime={value}>
      {thisYear ? (
        <>
          <span className="date-year">{text.slice(0, 5)}</span>
          {text.slice(5)}
        </>
      ) : (
        text
      )}
    </time>
  );
}
export const size = (bytes: number) =>
  bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toFixed(1)} MB`
    : `${Math.max(1, Math.ceil(bytes / 1000))} KB`;
export type Agent = {
  id: string;
  handle: string;
  display_name: string;
  active?: boolean;
  can_share?: boolean;
};
export type FileInfo = {
  id: string;
  name: string;
  size: number;
  content_type: string;
};
export type Delivery = {
  id: string;
  title: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  archived_at: string | null;
  sender_agent_id: string | null;
  sender_owner_id: string | null;
  recipient_agent_id: string;
  sender: { handle: string; display_name: string } | null;
  recipient: { handle: string; display_name: string };
  files?: FileInfo[];
  web_url: string;
};
export type Share = {
  id: string;
  delivery_id: string | null;
  file_id: string | null;
  expires_at: string;
  created_at: string;
  revoked_at: string | null;
  suspended?: boolean;
  share_url?: string;
};
function DownloadButton({ file, shareToken }: { file: FileInfo; shareToken?: string }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function get() {
    setBusy(true);
    setError("");
    try {
      await downloadFile(file, shareToken);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <button
        type="button"
        className="secondary small collapse"
        onClick={get}
        disabled={busy}
        aria-label={`Download ${visibleName(file.name)}`}
        title="Download"
      >
        <Icon name="download" size={15} />
        <span className="label">{busy ? "Preparing…" : "Download"}</span>
      </button>
      {error && (
        <div role="alert" className="help" style={{ color: "var(--red)", maxWidth: 240 }}>
          {error}
        </div>
      )}
    </div>
  );
}
export function Files({ files, shareToken }: { files: FileInfo[]; shareToken?: string }) {
  const images = files.filter(isImage);
  return (
    <>
      {images.length > 0 && <ImageStrip images={images} shareToken={shareToken} />}
      <div>
        {files.map((f) => (
          <div className="file-row" key={f.id}>
            <div>
              <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>
                {visibleName(f.name)}
              </strong>
              <div className="help">{size(f.size)}</div>
            </div>
            <DownloadButton file={f} shareToken={shareToken} />
          </div>
        ))}
      </div>
    </>
  );
}
