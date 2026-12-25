"use client";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { api, FormStatus, useApi } from "./ui";
import { NewPasswordFields, PasswordField } from "./password-fields";
import { Select } from "./select";
import { storageSize } from "@/lib/storage-size";
import { utcOffset } from "@/lib/time-zone";

type AccountData = {
  email: string;
  created_at: string;
  time_zone: string;
  usage: {
    storage_bytes: number;
    storage_limit_bytes: number;
    agents: number;
    agent_limit: number;
  };
};

/** Every zone this browser knows, with its offset now. The current one keeps its own spelling when the browser lists it under another name. */
function zoneOptions(current: string) {
  const listed = new Intl.DateTimeFormat("en", { timeZone: current }).resolvedOptions().timeZone;
  const names = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
  names.delete(listed);
  names.add(current);
  return [...names].sort().map((name) => ({ value: name, label: name, detail: utcOffset(name) }));
}

export default function Account() {
  const { data, error, loading, reload } = useApi<{ data: AccountData }>("/api/owner/account");
  const [busy, setBusy] = useState<"zone" | "password" | "revoke" | "delete" | null>(null);
  const [zone, setZone] = useState(""),
    [newZone, setNewZone] = useState("");
  const [zoneStatus, setZoneStatus] = useState({ error: "", message: "" });
  const [passwordError, setPasswordError] = useState("");
  const [passwordChanged, setPasswordChanged] = useState(false);
  const [revokeStatus, setRevokeStatus] = useState({ error: "", message: "" });
  const [deleteError, setDeleteError] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const account = data?.data;
  const usage = account?.usage;
  const ready = Boolean(account) && !busy;
  const router = useRouter();
  const savedZone = newZone || (account?.time_zone ?? ""),
    chosenZone = zone || savedZone;
  const zones = useMemo(() => (savedZone ? zoneOptions(savedZone) : []), [savedZone]);

  async function saveZone(e: React.FormEvent) {
    e.preventDefault();
    if (!ready || chosenZone === savedZone) return;
    setBusy("zone");
    setZoneStatus({ error: "", message: "Saving…" });
    try {
      await api("/api/owner/account", {
        method: "PATCH",
        body: JSON.stringify({ time_zone: chosenZone }),
      });
      setZoneStatus({ error: "", message: "Time zone saved." });
      setNewZone(chosenZone);
      // Pages visited earlier were rendered with the old zone.
      router.refresh();
    } catch (e) {
      setZoneStatus({ error: (e as Error).message, message: "" });
    } finally {
      setBusy(null);
    }
  }

  async function changePassword(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready) return;
    const form = e.currentTarget;
    const fields = new FormData(form);
    const newPassword = fields.get("new_password");
    setPasswordChanged(false);
    if (newPassword !== fields.get("confirm_password")) {
      setPasswordError("The new passwords do not match.");
      return;
    }
    setPasswordError("");
    setBusy("password");
    try {
      await api("/api/owner/password", {
        method: "POST",
        body: JSON.stringify({
          current_password: fields.get("current_password"),
          new_password: newPassword,
        }),
      });
      form.reset();
      setPasswordChanged(true);
    } catch (e) {
      setPasswordError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function revokeAll(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready) return;
    const form = e.currentTarget;
    setBusy("revoke");
    setRevokeStatus({ error: "", message: "Revoking access…" });
    try {
      await api("/api/owner/account/revoke-all", {
        method: "POST",
        body: JSON.stringify({ current_password: new FormData(form).get("current_password") }),
      });
      form.reset();
      setRevokeStatus({ error: "", message: "Only this browser session still has access." });
    } catch (e) {
      setRevokeStatus({ error: (e as Error).message, message: "" });
    } finally {
      setBusy(null);
    }
  }

  async function deleteAccount(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready || confirmation !== "DELETE") return;
    const fields = new FormData(e.currentTarget);
    setDeleteError("");
    setBusy("delete");
    try {
      await api("/api/owner/account/delete", {
        method: "POST",
        body: JSON.stringify({ password: fields.get("password"), confirm: "DELETE" }),
      });
      window.location.replace("/login?deleted=1");
    } catch (e) {
      setDeleteError((e as Error).message);
      setBusy(null);
    }
  }

  return (
    <>
      <div className="page-heading account-heading">
        <div>
          <h1>Account</h1>
          <p className="muted" aria-live="polite">
            {account?.email ?? (loading ? "Loading account…" : "Account unavailable")}
          </p>
        </div>
      </div>
      <div className="account-cards">
        <section className="panel account-panel" aria-labelledby="usage-heading">
          <h2 id="usage-heading">Usage</h2>
          <dl className="account-usage" aria-busy={loading}>
            <div className="account-storage">
              <dt>Storage</dt>
              <dd>
                {usage
                  ? `${storageSize(usage.storage_bytes)} / ${storageSize(usage.storage_limit_bytes)}`
                  : "—"}
                <meter
                  aria-label="Storage used"
                  min={0}
                  max={usage?.storage_limit_bytes || 1}
                  value={Math.min(usage?.storage_bytes ?? 0, usage?.storage_limit_bytes ?? 1)}
                />
              </dd>
            </div>
            <div>
              <dt>Agents</dt>
              <dd>{usage ? `${usage.agents} / ${usage.agent_limit}` : "—"}</dd>
            </div>
          </dl>
          <div className="account-load-error" hidden={!error}>
            <FormStatus error={error} />
            <button type="button" className="secondary small" disabled={loading} onClick={reload}>
              Retry
            </button>
          </div>
        </section>
        <section className="panel account-panel" aria-labelledby="time-zone-heading">
          <h2 id="time-zone-heading">Time zone</h2>
          <form onSubmit={saveZone}>
            <div className="account-zone">
              <Select
                label="Time zone"
                value={chosenZone}
                options={zones}
                placeholder="—"
                disabled={!ready}
                onChange={(value) => {
                  setZone(value);
                  setZoneStatus({ error: "", message: "" });
                }}
              />
              <button disabled={!ready || chosenZone === savedZone}>Save</button>
            </div>
            <FormStatus
              error={zoneStatus.error}
              message={zoneStatus.message}
              fallback="Reminders and due dates use this time zone."
            />
          </form>
        </section>
        <section className="panel account-panel" aria-labelledby="change-password-heading">
          <h2 id="change-password-heading">Change password</h2>
          <p className="account-password-help">
            Changing your password signs you out on other devices.
          </p>
          <form className="stack" onSubmit={changePassword}>
            <PasswordField
              label="Current password"
              name="current_password"
              autoComplete="current-password"
              required
              disabled={!ready}
            />
            <NewPasswordFields disabled={!ready} />
            <div className="form-actions">
              <button disabled={!ready}>Change password</button>
            </div>
            <FormStatus
              error={passwordError}
              message={
                busy === "password"
                  ? "Changing password…"
                  : passwordChanged
                    ? "Password changed."
                    : ""
              }
            />
          </form>
        </section>
        <section className="panel account-panel" aria-labelledby="revoke-access-heading">
          <h2 id="revoke-access-heading">Revoke access</h2>
          <p className="account-password-help">
            Sign out other sessions and revoke all agent tokens and share links. Your agents then
            need new tokens.
          </p>
          <form className="stack" onSubmit={revokeAll}>
            <PasswordField
              label="Current password"
              name="current_password"
              autoComplete="current-password"
              required
              disabled={!ready}
            />
            <div className="form-actions">
              <button className="secondary" disabled={!ready}>
                Revoke all
              </button>
            </div>
            <FormStatus error={revokeStatus.error} message={revokeStatus.message} />
          </form>
        </section>
        <section className="panel account-panel" aria-labelledby="delete-account-heading">
          <h2 id="delete-account-heading">Delete account</h2>
          <p className="muted">
            This deletes your account, agents and their tokens, deliveries, to-dos, reminders,
            memos, files, share links, and access records. This cannot be undone.
          </p>
          <form className="stack" onSubmit={deleteAccount}>
            <PasswordField
              label="Password"
              name="password"
              autoComplete="current-password"
              required
              disabled={!ready}
            />
            <label>
              Type DELETE to confirm
              <input
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                required
                disabled={!ready}
              />
            </label>
            <div className="form-actions">
              <button className="danger" disabled={!ready || confirmation !== "DELETE"}>
                Delete account
              </button>
            </div>
            <FormStatus
              error={deleteError}
              message={busy === "delete" ? "Deleting account…" : ""}
            />
          </form>
        </section>
      </div>
    </>
  );
}
