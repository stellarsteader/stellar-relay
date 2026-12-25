"use client";
import { useEffect, useId, useRef, useState } from "react";

/** detail is a short second text at the end of the row, such as a zone's offset. */
export type SelectOption = { value: string; label: string; detail?: string };
/** Longer lists open with a filter box. */
const FILTER_ABOVE = 10;
/** Text as the filter compares it, so "new york" finds America/New_York. */
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[_/\s]+/g, " ")
    .replace(/−/g, "-");

/**
 * A styled dropdown that opens its list directly below the field, in place
 * of the platform's native popup. Keyboard: Enter/Space/↓ opens, ↑↓ move,
 * Enter selects, Esc closes; in a long list, typing filters it. A hidden input keeps `required` form checks.
 */
export function Select({
  value,
  options,
  onChange,
  placeholder,
  disabled,
  required,
  label,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  label?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const selected = options.find((o) => o.value === value);
  const filtered = options.length > FILTER_ABOVE;
  const words = open ? plain(query).split(" ").filter(Boolean) : [];
  const shown = words.length
    ? options.filter((o) => {
        const text = plain(`${o.label} ${o.detail ?? ""}`);
        return words.every((word) => text.includes(word));
      })
    : options;

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  useEffect(() => {
    if (open)
      list.current
        ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  function show() {
    if (disabled || !options.length) return;
    setQuery("");
    setActive(
      Math.max(
        0,
        options.findIndex((o) => o.value === value),
      ),
    );
    setOpen(true);
  }
  function choose(index: number) {
    const option = shown[index];
    if (!option) return;
    onChange(option.value);
    setOpen(false);
    button.current?.focus();
  }
  function onKeyDown(e: React.KeyboardEvent) {
    // Enter that ends an input method's composition is not a choice.
    if (e.nativeEvent.isComposing) return;
    const typing = e.target instanceof HTMLInputElement;
    if (!open) {
      if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        show();
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      button.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.max(0, Math.min(shown.length - 1, i + 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Home" && !typing) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End" && !typing) {
      e.preventDefault();
      setActive(shown.length - 1);
    } else if (e.key === "Enter" || (e.key === " " && !typing)) {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Tab") {
      button.current?.focus();
      setOpen(false);
    }
  }

  const activeId = shown[active] && `${id}-${active}`;
  const items = (
    <ul
      className={filtered ? undefined : "select-list"}
      role="listbox"
      id={`${id}-list`}
      ref={list}
      aria-label={label}
    >
      {shown.map((o, i) => (
        <li
          key={o.value}
          id={`${id}-${i}`}
          role="option"
          data-index={i}
          aria-selected={o.value === value}
          className={`select-option${i === active ? " active" : ""}`}
          onPointerEnter={() => setActive(i)}
          onClick={() => choose(i)}
        >
          <span>{o.label}</span>
          {o.value === value && (
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m5 12.5 4.5 4.5L19 7.5" />
            </svg>
          )}
          {o.detail && <span className="select-detail">{o.detail}</span>}
        </li>
      ))}
    </ul>
  );

  return (
    <div className={`select${open ? " open" : ""}`} ref={root}>
      <button
        ref={button}
        type="button"
        className="select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open && !filtered ? activeId : undefined}
        aria-label={label}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span className={selected ? undefined : "select-placeholder"}>
          {selected ? selected.label : (placeholder ?? "Choose")}
        </span>
        {selected?.detail && <span className="select-detail">{selected.detail}</span>}
        <svg
          className="select-chevron"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {required && (
        <input
          className="select-required"
          tabIndex={-1}
          aria-hidden="true"
          required
          value={value}
          onChange={() => undefined}
        />
      )}
      {open &&
        (filtered ? (
          <div className="select-list filtered">
            <input
              autoFocus
              role="combobox"
              aria-expanded
              aria-autocomplete="list"
              aria-controls={`${id}-list`}
              aria-activedescendant={activeId}
              aria-label={label ? `Filter ${label.toLowerCase()}` : "Filter"}
              placeholder="Type to filter"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
            />
            {items}
            {!shown.length && (
              <p className="select-none" role="status">
                No matches
              </p>
            )}
          </div>
        ) : (
          items
        ))}
    </div>
  );
}
