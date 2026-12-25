"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./ui";

/** Row selection for owner bulk actions. Ids that leave the list are dropped. */
export function useSelection(ids: string[]) {
  const key = ids.join(",");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    const present = new Set(key ? key.split(",") : []);
    setSelected((prev) => new Set([...prev].filter((id) => present.has(id))));
  }, [key]);
  return useMemo(() => {
    const all = ids.length > 0 && ids.every((id) => selected.has(id));
    return {
      selected,
      count: selected.size,
      all,
      partial: selected.size > 0 && !all,
      has: (id: string) => selected.has(id),
      toggle: (id: string) =>
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        }),
      toggleAll: () => setSelected(all ? new Set() : new Set(ids)),
      clear: () => setSelected(new Set()),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, key]);
}
export type Selection = ReturnType<typeof useSelection>;

export function SelectBox({
  checked,
  partial = false,
  label,
  onChange,
  disabled,
}: {
  checked: boolean;
  partial?: boolean;
  label: string;
  onChange: () => void;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = partial;
  }, [partial]);
  // The label carries an invisible hit area over the row's left column (see .select-hit in globals.css).
  return (
    <label className="select-hit">
      <input
        ref={ref}
        type="checkbox"
        className="select-box"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={onChange}
      />
    </label>
  );
}

/**
 * Deletes the selected rows after a confirmation. "Delete all" asks with the
 * exact count because it empties everything shown.
 */
export async function confirmAndDelete(
  selection: Selection,
  nouns: [string, string],
  endpoint: string,
) {
  const n = selection.count;
  const noun = n === 1 ? nouns[0] : nouns[1];
  const message = selection.all
    ? `Delete all ${n} ${noun} shown here?\n\nThis permanently removes them for you and every agent. It cannot be undone.`
    : `Delete ${n} selected ${noun}?\n\nThis permanently removes them for you and every agent. It cannot be undone.`;
  if (!window.confirm(message)) return false;
  await api(endpoint, { method: "POST", body: JSON.stringify({ ids: [...selection.selected] }) });
  selection.clear();
  return true;
}
