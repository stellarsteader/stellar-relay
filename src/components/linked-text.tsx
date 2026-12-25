"use client";
import { useRef, type MouseEvent } from "react";
import type { TextLink } from "@/lib/linkify";

/** Pointer travel (px) after which a press on a link counts as selecting text, not a click. */
const SELECT_DISTANCE = 5;

/**
 * Saved text with its web addresses as native links. The text itself is
 * rendered as-is (never as HTML); spaces and line breaks come from the
 * surrounding CSS. Links open in a new tab, keep the browser's own menus,
 * middle-click and keyboard behaviour, and are not draggable, so pressing
 * and moving over one selects text instead.
 */
export function LinkedText({ text, links }: { text: string; links: TextLink[] }) {
  const press = useRef<{ x: number; y: number } | null>(null);
  if (!links.length) return <>{text}</>;

  function onMouseDown(e: MouseEvent) {
    press.current = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  }
  function onClick(e: MouseEvent<HTMLAnchorElement>) {
    // Keyboard activation has no pointer press to compare against.
    if (e.detail === 0) return;
    const start = press.current;
    press.current = null;
    const moved = start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > SELECT_DISTANCE;
    const selection = window.getSelection();
    const selecting =
      selection &&
      !selection.isCollapsed &&
      selection.toString().length > 0 &&
      selection.containsNode(e.currentTarget, true);
    if (moved || selecting) e.preventDefault();
  }

  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const link of links) {
    if (link.start > at) parts.push(text.slice(at, link.start));
    parts.push(
      <a
        key={link.start}
        className="auto-link"
        href={link.href}
        target="_blank"
        rel="noopener noreferrer"
        draggable={false}
        onMouseDown={onMouseDown}
        onClick={onClick}
      >
        {text.slice(link.start, link.end)}
      </a>,
    );
    at = link.end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}
