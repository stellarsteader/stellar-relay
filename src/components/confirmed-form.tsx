"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { PasswordField } from "./password-fields";
import { api, FormStatus } from "./ui";

type Toggle = {
  /** The field its state is sent as. */
  name: string;
  label: string;
  checked: boolean;
  /** What to say once it is saved on, and off. */
  saved: [on: string, off: string];
};

/**
 * One line that sends the password to an address: with a switch to change, or
 * alone, after which the page is loaded again.
 */
export function ConfirmedForm({
  path,
  method,
  action,
  fallback,
  toggle,
}: {
  path: string;
  method: "POST" | "PUT";
  action: string;
  fallback: string;
  toggle?: Toggle;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false),
    [saved, setSaved] = useState(toggle?.checked),
    [chosen, setChosen] = useState(toggle?.checked),
    [status, setStatus] = useState({ error: "", message: "" });
  const unchanged = toggle && chosen === saved;
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || unchanged) return;
    const form = e.currentTarget;
    const password = new FormData(form).get("password");
    setBusy(true);
    setStatus({ error: "", message: "Checking…" });
    try {
      await api(path, {
        method,
        body: JSON.stringify({ password, ...(toggle ? { [toggle.name]: chosen } : {}) }),
      });
      form.reset();
      setSaved(chosen);
      setStatus({ error: "", message: toggle ? toggle.saved[chosen ? 0 : 1] : "" });
      if (!toggle) router.refresh();
    } catch (error) {
      setStatus({ error: (error as Error).message, message: "" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit}>
      <div className="confirm-controls">
        {toggle && (
          <label className="due-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={chosen}
              disabled={busy}
              onChange={(e) => setChosen(e.target.checked)}
            />
            <span>{toggle.label}</span>
          </label>
        )}
        <PasswordField
          label="Your password"
          name="password"
          autoComplete="current-password"
          required
          disabled={busy}
        />
        <button disabled={busy || unchanged}>{action}</button>
      </div>
      <FormStatus error={status.error} message={status.message} fallback={fallback} />
    </form>
  );
}

/** Loads the page again after this many milliseconds, when what it shows is no longer allowed. */
export function RefreshAfter({ ms }: { ms: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setTimeout(() => router.refresh(), ms);
    return () => window.clearTimeout(timer);
  }, [ms, router]);
  return null;
}
