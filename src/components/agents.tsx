"use client";
import { useState } from "react";
import { Agent, api, useApi, ErrorNotice, Loading, Empty, date } from "./ui";
import { Icon } from "./icon";
type Token = {
  id: string;
  label: string;
  prefix: string;
  created_at: string;
  revoked_at: string | null;
};
function AgentCard({
  agent,
  onChange,
  onToken,
}: {
  agent: Agent;
  onChange: () => void;
  onToken: (value: string) => void;
}) {
  const { data, error, reload } = useApi<{ data: Token[] }>(`/api/owner/agents/${agent.id}/tokens`);
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState(""),
    [label, setLabel] = useState("");
  async function issue(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFailure("");
    try {
      const result = await api<{ data: Token & { token: string } }>(
        `/api/owner/agents/${agent.id}/tokens`,
        { method: "POST", body: JSON.stringify({ label }) },
      );
      onToken(result.data.token);
      setLabel("");
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function revoke({ id, label }: Token) {
    if (
      !window.confirm(
        `Revoke “${label}”? It stops working right away. Share links created with this token are revoked too. This cannot be undone.`,
      )
    )
      return;
    setBusy(true);
    setFailure("");
    try {
      await api(`/api/owner/tokens/${id}/revoke`, { method: "POST" });
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function change(input: { active?: boolean; can_share?: boolean }) {
    setBusy(true);
    setFailure("");
    try {
      await api(`/api/owner/agents/${agent.id}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      });
      onChange();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    const typed = window.prompt(
      `Delete @${agent.handle} permanently?\n\nThis also deletes its API tokens, every delivery it sent or received, those files and share links. It cannot be undone.\n\nType ${agent.handle} to confirm.`,
    );
    if (typed === null) return;
    if (typed.trim() !== agent.handle) {
      setFailure("The handle did not match. Nothing was deleted.");
      return;
    }
    setBusy(true);
    setFailure("");
    try {
      const result = await api<{ data: { cleanup: "complete" | "incomplete" } }>(
        `/api/owner/agents/${agent.id}`,
        { method: "DELETE" },
      );
      if (result.data.cleanup === "incomplete")
        window.alert(
          `@${agent.handle} was deleted, but some stored file bytes could not be removed.`,
        );
      onChange();
    } catch (e) {
      setFailure((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <section className="agent-entry" aria-label={agent.display_name}>
      <div className="agent-heading">
        <div className="agent-identity">
          <div>
            <h2 style={{ marginBottom: 3 }}>
              {agent.display_name} {!agent.active && <span className="tag">Inactive</span>}
            </h2>
            <div className="id">@{agent.handle}</div>
          </div>
        </div>
        <div className="actions">
          <label className="due-toggle">
            <input
              type="checkbox"
              role="switch"
              aria-label={`Let @${agent.handle} create share links`}
              checked={agent.can_share}
              disabled={busy}
              onChange={(e) => change({ can_share: e.target.checked })}
            />
            <span>Share links</span>
          </label>
          <div className="actions">
            <button
              className="secondary small"
              disabled={busy}
              onClick={() => change({ active: !agent.active })}
            >
              {agent.active ? "Deactivate agent" : "Reactivate agent"}
            </button>
            <button className="danger small" disabled={busy} onClick={remove}>
              Delete agent
            </button>
          </div>
        </div>
      </div>
      <ErrorNotice message={failure || error} />
      <details className="agent-access">
        <summary>
          <Icon name="lock" size={14} />
          API tokens
          <span
            className="token-count"
            data-state={
              agent.active && data?.data.some((t) => !t.revoked_at) ? "active" : "inactive"
            }
          >
            {data ? data.data.filter((t) => !t.revoked_at).length : "…"}{" "}
            {agent.active ? "active" : "unrevoked"}
          </span>
          <Icon name="chevron" size={14} />
        </summary>
        <div className="agent-access-content">
          {data?.data.map((t) => (
            <div key={t.id} className="token-row">
              <div>
                <strong style={{ fontSize: 13 }}>{t.label}</strong>
                <div className="id">{t.prefix}…</div>
                <div className="help">
                  Issued {date(t.created_at)}
                  {t.revoked_at ? " · Revoked" : ""}
                </div>
              </div>
              {!t.revoked_at && (
                <button className="danger small" disabled={busy} onClick={() => revoke(t)}>
                  Revoke
                </button>
              )}
            </div>
          ))}
          {data && !data.data.length && <p className="help">No API tokens issued yet.</p>}
          {agent.active && (
            <form onSubmit={issue} className="actions" style={{ marginTop: 14 }}>
              <label style={{ flex: 1, minWidth: 140 }}>
                Token label
                <input
                  required
                  maxLength={80}
                  placeholder="e.g. laptop"
                  value={label}
                  disabled={busy}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>
              <button className="secondary small" style={{ alignSelf: "end" }} disabled={busy}>
                Issue token
              </button>
            </form>
          )}
        </div>
      </details>
    </section>
  );
}
export default function Agents() {
  const [cursor, setCursor] = useState("");
  const { data, error, loading, reload } = useApi<{
    data: Agent[];
    next_cursor: string | null;
  }>(`/api/owner/agents?limit=25${cursor ? `&cursor=${cursor}` : ""}`);
  const [handle, setHandle] = useState(""),
    [name, setName] = useState(""),
    [busy, setBusy] = useState(false),
    [failure, setFailure] = useState(""),
    [token, setToken] = useState("");
  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFailure("");
    try {
      await api("/api/owner/agents", {
        method: "POST",
        body: JSON.stringify({ handle, display_name: name }),
      });
      setName("");
      setHandle("");
      setCursor("");
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Agents & keys</h1>
          <p className="muted">Manage agent identities and their API access.</p>
        </div>
      </div>
      {token && (
        <div className="notice secret" role="status">
          <strong>Save this token now. It will not be shown again.</strong>
          <p className="help">
            Use the environment’s secret settings. Avoid putting it in shared prompts or links.
          </p>
          <input
            aria-label="New API token"
            value={token}
            readOnly
            onFocus={(e) => e.target.select()}
          />
          <div className="actions" style={{ marginTop: 10 }}>
            <button
              className="small secondary"
              onClick={() =>
                navigator.clipboard
                  .writeText(token)
                  .catch(() => setFailure("Select and copy the token manually."))
              }
            >
              Copy token
            </button>
            <button className="small secondary" onClick={() => setToken("")}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      <ErrorNotice message={error || failure} />
      <div className="two-col agents-layout">
        <div>
          <div className="agent-directory">
            <div className="section-heading">
              <h2>Registered agents</h2>
              {data && (
                <span className="tag" aria-label={`${data.data.length} agents in this view`}>
                  {data.data.length}
                </span>
              )}
            </div>
            {loading ? (
              <Loading />
            ) : data?.data.length ? (
              data.data.map((a) => (
                <AgentCard key={a.id} agent={a} onChange={reload} onToken={setToken} />
              ))
            ) : (
              !error && (
                <Empty title="No agents registered.">
                  <p>
                    Create a recipient or sender identity here. Registration does not install or
                    connect software.
                  </p>
                </Empty>
              )
            )}
          </div>
          <div className="actions">
            {cursor && (
              <button className="secondary small" onClick={() => setCursor("")}>
                Back to latest
              </button>
            )}
            {data?.next_cursor && (
              <button className="secondary small" onClick={() => setCursor(data.next_cursor!)}>
                More agents →
              </button>
            )}
          </div>
        </div>
        <aside className="agent-registration">
          <form className="panel stack" onSubmit={create}>
            <div className="registration-heading">
              <span className="section-symbol" aria-hidden="true">
                <Icon name="plus" size={19} />
              </span>
              <h2>Register an agent</h2>
            </div>
            <label>
              Display name
              <input
                required
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Dots"
              />
            </label>
            <label>
              Handle
              <input
                required
                minLength={2}
                maxLength={40}
                pattern="[a-z][a-z0-9_-]{1,39}"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                placeholder="dots"
              />
              <span className="help">
                Lowercase letters, numbers, _ or -. Starts with a letter. Used as the recipient in
                API requests.
              </span>
            </label>
            <button disabled={busy}>
              {busy ? (
                "Registering…"
              ) : (
                <>
                  Register agent <Icon name="arrow" size={15} />
                </>
              )}
            </button>
          </form>
          <p className="help">
            With share links off, an agent cannot create new ones; those it already made keep
            working. An inactive agent cannot use its existing tokens or receive new deliveries.
            Reactivation restores unrevoked tokens; revoke a token to disable it permanently.
            Deleting an agent removes it with its deliveries and files for good.
          </p>
        </aside>
      </div>
    </>
  );
}
