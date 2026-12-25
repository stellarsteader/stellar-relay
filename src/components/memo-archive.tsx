import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icon";
import { api } from "./ui";

type Page<T> = { data: T[]; next_cursor: string | null };
export type ArchiveChange = { id: string; archived: boolean; if_archive_version: number };

// A paused page invalidates even a live GET that started before the edit or
// mutation. Resuming always re-reads the current tab, including after a conflict.
export function useMemoPage<T extends { id: string }>(path: string, paused: boolean) {
  const [result, setResult] = useState<{ path: string; page?: Page<T>; error?: string }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);

  useLayoutEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    async function read(live: boolean) {
      if (pending || (live && document.visibilityState !== "visible")) return;
      pending = true;
      try {
        const page = await api<Page<T>>(path, { signal });
        if (!signal.aborted)
          setResult((prev) =>
            prev?.path === path && JSON.stringify(prev.page) === JSON.stringify(page)
              ? prev
              : { path, page },
          );
      } catch (e) {
        if (!signal.aborted && !live) setResult({ path, error: (e as Error).message });
      } finally {
        pending = false;
      }
    }
    void read(false);
    const refresh = () => void read(true);
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [path, paused, revision]);

  function drop(ids: Set<string>) {
    setResult((prev) => {
      if (prev?.path !== path || !prev.page) return prev;
      const data = prev.page.data.filter((row) => !ids.has(row.id));
      return data.length ? { path, page: { ...prev.page, data } } : undefined;
    });
  }
  const current = result?.path === path ? result : undefined;
  return { page: current?.page, error: current?.error, loading: !current, drop, reload };
}

// The scrollable main area contains fixed descendants, so render at viewport level.
export function MemoToast({
  undo,
  failure,
  busy,
  onUndo,
  onDismiss,
}: {
  undo: ArchiveChange[] | null;
  failure: string;
  busy: boolean;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  const message =
    undo &&
    `${undo.length} ${undo.length === 1 ? "memo" : "memos"} ${undo[0].archived ? "restored" : "archived"}.`;
  return createPortal(
    <div className="memo-feedback">
      <div role="status" aria-live="polite" aria-atomic="true">
        {undo && (
          <div className="memo-toast">
            <Icon name={undo[0].archived ? "restore" : "archive"} size={17} />
            <span>{message}</span>
            <button type="button" className="small" disabled={busy} onClick={onUndo}>
              Undo
            </button>
          </div>
        )}
      </div>
      {failure && (
        <div className="memo-toast error" role="alert">
          <span>{failure}</span>
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss error"
            onClick={onDismiss}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
