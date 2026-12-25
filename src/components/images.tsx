"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icon";
import { downloadFile, fileUrl } from "./file-url";
import { size, type FileInfo } from "./ui";
import { visibleName } from "@/lib/file-name";

function useFileUrl(file: FileInfo, shareToken?: string, localUrl?: string) {
  const [state, setState] = useState<{ id?: string; url?: string; failed?: boolean }>({});
  useEffect(() => {
    if (localUrl) return;
    let alive = true;
    fileUrl(file, shareToken).then(
      (url) => alive && setState({ id: file.id, url }),
      () => alive && setState({ id: file.id, failed: true }),
    );
    return () => {
      alive = false;
    };
  }, [file, shareToken, localUrl]);
  if (localUrl) return { id: file.id, url: localUrl };
  return state.id === file.id ? state : {};
}

export type UploadState = "uploading" | "failed";

function Thumb({
  file,
  shareToken,
  localUrl,
  uploadState,
  onOpen,
  onRemove,
  onRetry,
  disabled,
}: {
  file: FileInfo;
  shareToken?: string;
  localUrl?: string;
  uploadState?: UploadState;
  onOpen: (el: HTMLButtonElement) => void;
  onRemove?: (id: string) => void;
  onRetry?: (id: string) => void;
  disabled?: boolean;
}) {
  const { url, failed } = useFileUrl(file, shareToken, localUrl);
  const [broken, setBroken] = useState(false);
  // An image the browser cannot show (or could not load) stays in the file list only.
  if (!localUrl && (failed || broken)) return null;
  const button = (
    <button
      type="button"
      className={`image-thumb${url && !broken ? "" : " loading"}`}
      aria-label={`View ${visibleName(file.name)}`}
      title={visibleName(file.name)}
      disabled={broken}
      onClick={(e) => onOpen(e.currentTarget)}
    >
      {url && !broken && <img src={url} alt="" draggable={false} onError={() => setBroken(true)} />}
    </button>
  );
  if (!onRemove) return button;
  return (
    <div className="image-thumb-wrap">
      {button}
      <button
        type="button"
        className="image-thumb-remove"
        disabled={disabled}
        aria-label={`Remove ${visibleName(file.name)}`}
        title="Remove"
        onClick={() => onRemove(file.id)}
      >
        <Icon name="close" size={12} />
      </button>
      {uploadState && (
        <div className="image-thumb-status">
          <span role="status">{uploadState === "uploading" ? "Uploading…" : "Upload failed"}</span>
          {uploadState === "failed" && onRetry && (
            <button
              type="button"
              className="secondary small"
              disabled={disabled}
              aria-label={`Retry upload of ${visibleName(file.name)}`}
              onClick={() => onRetry(file.id)}
            >
              Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Image attachments as a sideways-scrolling strip; a tap opens the viewer. */
export function ImageStrip({
  images,
  shareToken,
  localUrls,
  uploadStates,
  onRemove,
  onRetry,
  disabled,
}: {
  images: FileInfo[];
  shareToken?: string;
  localUrls?: Record<string, string>;
  uploadStates?: Record<string, UploadState>;
  onRemove?: (id: string) => void;
  onRetry?: (id: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => {
    setOpen(null);
    opener.current?.focus();
  }, []);
  return (
    <>
      <div className="image-strip" role="group" aria-label="Image previews">
        {images.map((f, i) => (
          <Thumb
            key={f.id}
            file={f}
            shareToken={shareToken}
            localUrl={localUrls?.[f.id]}
            uploadState={uploadStates?.[f.id]}
            onOpen={(el) => {
              opener.current = el;
              setOpen(i);
            }}
            onRemove={onRemove}
            onRetry={onRetry}
            disabled={disabled}
          />
        ))}
      </div>
      {open !== null && (
        <Viewer
          images={images}
          index={open}
          onIndex={setOpen}
          onClose={close}
          shareToken={shareToken}
          localUrls={localUrls}
        />
      )}
    </>
  );
}

type View = { s: number; x: number; y: number };
const MAX_ZOOM = 5;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Full-screen viewer. The image sits inside a margin, never edge to edge.
 * Tap or click outside the image to close. Pinch (or ctrl/⌘ + scroll, or a
 * trackpad pinch) zooms between the fitted size and 5×; double-tap toggles
 * zoom; drag pans while zoomed. At the fitted size a sideways swipe moves
 * between images. Keys: ← → to move, Esc to close.
 */
function Viewer({
  images,
  index,
  onIndex,
  onClose,
  shareToken,
  localUrls,
}: {
  images: FileInfo[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  shareToken?: string;
  localUrls?: Record<string, string>;
}) {
  const file = images[index];
  const { url, failed } = useFileUrl(file, shareToken, localUrls?.[file.id]);
  const root = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 });
  const [gesturing, setGesturing] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;

  // Keeps the zoomed image covering its fitted box, so it cannot be dragged away.
  const bound = useCallback((v: View): View => {
    const el = img.current;
    if (!el || v.s <= 1) return { s: 1, x: 0, y: 0 };
    const w = el.offsetWidth,
      h = el.offsetHeight;
    const mx = (w * (v.s - 1)) / 2,
      my = (h * (v.s - 1)) / 2;
    return { s: v.s, x: clamp(v.x, -mx, mx), y: clamp(v.y, -my, my) };
  }, []);
  /** Zooms to scale s keeping the screen point (px, py) still. */
  const zoomAt = useCallback(
    (s: number, px: number, py: number, from = viewRef.current) => {
      const el = img.current;
      const parent = el?.offsetParent;
      if (!el || !parent) return from;
      // The fitted centre comes from layout, so it does not depend on the current transform.
      const p = parent.getBoundingClientRect();
      const cx = p.left + el.offsetLeft + el.offsetWidth / 2,
        cy = p.top + el.offsetTop + el.offsetHeight / 2;
      const next = clamp(s, 1, MAX_ZOOM);
      const qx = (px - cx - from.x) / from.s,
        qy = (py - cy - from.y) / from.s;
      return bound({ s: next, x: px - cx - next * qx, y: py - cy - next * qy });
    },
    [bound],
  );

  const go = useCallback(
    (step: number) => {
      const next = index + step;
      if (next >= 0 && next < images.length) onIndex(next);
    },
    [index, images.length, onIndex],
  );
  useEffect(() => {
    setView({ s: 1, x: 0, y: 0 });
  }, [index]);
  // Focus the dialog itself (no ring on a tap); Tab then reaches its buttons.
  useEffect(() => {
    root.current?.focus();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        go(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        go(1);
      } else if (e.key === "Tab") {
        // Keep keyboard focus inside the viewer while it is open.
        const items = [
          ...(root.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
        ];
        if (!items.length) return;
        const at = items.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey
          ? at <= 0
            ? items.length - 1
            : at - 1
          : at === items.length - 1
            ? 0
            : at + 1;
        e.preventDefault();
        items[next].focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [go, onClose]);

  // Wheel: ctrl/⌘ + wheel (and trackpad pinch, which arrives as ctrl + wheel)
  // zooms at the pointer; a plain wheel pans while zoomed. Registered natively
  // because React's wheel listener is passive and cannot stop page zoom.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = viewRef.current;
      if (e.ctrlKey || e.metaKey)
        setView(zoomAt(v.s * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY, v));
      else if (v.s > 1) setView(bound({ s: v.s, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [zoomAt, bound]);

  // Pointer gestures. `moved` stops the click that ends a drag from closing.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    start: View;
    x: number;
    y: number;
    dist: number;
    mx: number;
    my: number;
    t: number;
  } | null>(null);
  const moved = useRef(false);
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  function begin() {
    const pts = [...pointers.current.values()];
    const mx = pts.reduce((a, p) => a + p.x, 0) / pts.length,
      my = pts.reduce((a, p) => a + p.y, 0) / pts.length;
    const dist = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    gesture.current = {
      start: viewRef.current,
      x: pts[0].x,
      y: pts[0].y,
      dist,
      mx,
      my,
      t: Date.now(),
    };
  }
  function onPointerDown(e: React.PointerEvent) {
    if ((e.target as Element).closest("button")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) moved.current = false;
    setGesturing(true);
    begin();
  }
  function onPointerMove(e: React.PointerEvent) {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    const pts = [...pointers.current.values()];
    if (pts.length > 1) {
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const mx = (pts[0].x + pts[1].x) / 2,
        my = (pts[0].y + pts[1].y) / 2;
      moved.current = true;
      const pinched = zoomAt(g.start.s * (dist / g.dist), g.mx, g.my, g.start);
      setView(bound({ s: pinched.s, x: pinched.x + (mx - g.mx), y: pinched.y + (my - g.my) }));
    } else {
      const dx = pts[0].x - g.x,
        dy = pts[0].y - g.y;
      if (Math.hypot(dx, dy) > 6) moved.current = true;
      if (g.start.s > 1) setView(bound({ s: g.start.s, x: g.start.x + dx, y: g.start.y + dy }));
    }
  }
  function onPointerUp(e: React.PointerEvent) {
    if (!pointers.current.has(e.pointerId)) return;
    const g = gesture.current;
    const single = pointers.current.size === 1;
    pointers.current.delete(e.pointerId);
    if (pointers.current.size) {
      begin();
      return;
    }
    gesture.current = null;
    setGesturing(false);
    if (!g || !single) return;
    const dx = e.clientX - g.x,
      dy = e.clientY - g.y;
    // Swipe between images, only at the fitted size.
    if (
      g.start.s === 1 &&
      viewRef.current.s === 1 &&
      Math.abs(dx) > 48 &&
      Math.abs(dx) > Math.abs(dy) * 1.5 &&
      Date.now() - g.t < 600
    ) {
      go(dx < 0 ? 1 : -1);
      return;
    }
    if (moved.current) return;
    // Double-tap / double-click on the image toggles zoom at that point.
    const now = Date.now(),
      last = lastTap.current;
    const r = img.current?.getBoundingClientRect();
    const onImage =
      !!r &&
      e.clientX >= r.left &&
      e.clientX <= r.right &&
      e.clientY >= r.top &&
      e.clientY <= r.bottom;
    if (onImage && now - last.t < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 24) {
      lastTap.current = { t: 0, x: 0, y: 0 };
      moved.current = true;
      setView(viewRef.current.s > 1 ? { s: 1, x: 0, y: 0 } : zoomAt(2.5, e.clientX, e.clientY));
      return;
    }
    lastTap.current = { t: now, x: e.clientX, y: e.clientY };
  }
  function onClick(e: React.MouseEvent) {
    if (moved.current) {
      moved.current = false;
      return;
    }
    const target = e.target as Element;
    if (target.closest("button")) return;
    if (img.current && target === img.current) return;
    onClose();
  }
  return createPortal(
    <div
      className="viewer"
      ref={root}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={visibleName(file.name)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClick={onClick}
    >
      <div className="viewer-bar">
        <span>
          {visibleName(file.name)}
          <small>{size(file.size)}</small>
        </span>
        <button
          type="button"
          className="icon-action"
          aria-label={`Download ${visibleName(file.name)}`}
          title="Download"
          onClick={() => {
            downloadFile(file, shareToken).catch(() => undefined);
          }}
        >
          <Icon name="download" size={18} />
        </button>
        <button
          type="button"
          className="icon-action"
          aria-label="Close"
          title="Close"
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </button>
      </div>
      <div className="viewer-stage">
        {url && (
          <img
            ref={img}
            key={file.id}
            src={url}
            alt={visibleName(file.name)}
            draggable={false}
            className={view.s > 1 ? "zoomed" : undefined}
            style={{
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`,
              transition: gesturing ? "none" : undefined,
            }}
          />
        )}
        {failed && <p className="muted">This image could not be shown. Download it instead.</p>}
        {images.length > 1 && (
          <>
            <button
              type="button"
              className="icon-action prev"
              aria-label="Previous image"
              disabled={index === 0}
              onClick={() => go(-1)}
            >
              <Icon name="left" size={18} />
            </button>
            <button
              type="button"
              className="icon-action next"
              aria-label="Next image"
              disabled={index === images.length - 1}
              onClick={() => go(1)}
            >
              <Icon name="chevron" size={18} />
            </button>
          </>
        )}
      </div>
      <div className="viewer-count" aria-live="polite">
        {images.length > 1 ? `${index + 1} / ${images.length}` : ""}
      </div>
    </div>,
    document.body,
  );
}
