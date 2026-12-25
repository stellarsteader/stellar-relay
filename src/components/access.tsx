"use client";
import { useState } from "react";
import { api, useApi, ErrorNotice, Loading, Empty, When } from "./ui";
import { Icon } from "./icon";
type Event = {
  id: number;
  actor_kind: string;
  actor_id: string | null;
  actor_name: string;
  action: string;
  resource_id: string | null;
  outcome: string;
  created_at: string;
};
export default function Access() {
  const [before, setBefore] = useState("");
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState("");
  const { data, error, loading, reload } = useApi<{
    data: Event[];
    next_before: string | null;
  }>(`/api/owner/access-events?limit=50${before ? `&before=${before}` : ""}`);
  async function remove(id?: number) {
    if (
      id === undefined &&
      !window.confirm(
        "Delete every access record? This cannot be undone. The clearing itself will be recorded.",
      )
    )
      return;
    setBusy(true);
    setFailure("");
    try {
      await api(`/api/owner/access-events${id === undefined ? "" : `/${id}`}`, {
        method: "DELETE",
      });
      if (id === undefined) setBefore("");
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
          <h1>Access log</h1>
          <p className="muted">Authentication, access decisions, credentials, and sharing.</p>
        </div>
        {!!data?.data.length && (
          <button className="danger small" disabled={busy} onClick={() => remove()}>
            Clear log
          </button>
        )}
      </div>
      <ErrorNotice message={failure || error} />
      {loading ? (
        <Loading />
      ) : (
        <div className="panel flush">
          {data?.data.length ? (
            // One line per record on wide screens, two on narrow ones. Ids are
            // shortened to 8 characters; the full id is in the tooltip.
            <div className="log" role="table" aria-label="Access records">
              <div className="log-row log-head" role="row">
                <span role="columnheader">When</span>
                <span role="columnheader">Actor</span>
                <span role="columnheader">Action</span>
                <span role="columnheader">Resource</span>
                <span role="columnheader">Result</span>
                <span role="columnheader">
                  <span className="sr-only">Delete</span>
                </span>
              </div>
              {data.data.map((e) => (
                <div className="log-row" role="row" key={e.id}>
                  <span role="cell" className="log-when">
                    <When value={e.created_at} />
                  </span>
                  <span
                    role="cell"
                    className="log-actor"
                    title={e.actor_id ? `${e.actor_kind} ${e.actor_id}` : e.actor_kind}
                  >
                    {e.actor_name}
                  </span>
                  <span role="cell" className="log-action">
                    {e.action}
                  </span>
                  <span role="cell" className={`log-resource${e.resource_id ? "" : " none"}`}>
                    {e.resource_id ? (
                      <span className="id" title={e.resource_id}>
                        {e.resource_id.slice(0, 8)}
                      </span>
                    ) : (
                      <span className="id" aria-label="none">
                        —
                      </span>
                    )}
                  </span>
                  <span role="cell" className="log-result">
                    <span className={`tag${e.outcome === "denied" ? " overdue" : ""}`}>
                      {e.outcome}
                    </span>
                  </span>
                  <span role="cell" className="log-delete">
                    <button
                      type="button"
                      className="danger small row-action"
                      disabled={busy}
                      aria-label={`Delete record ${e.id}`}
                      title="Delete record"
                      onClick={() => remove(e.id)}
                    >
                      <Icon name="trash" size={16} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            !error && (
              <Empty title="No access events yet.">
                <p>Access events will appear as the workspace is used.</p>
              </Empty>
            )
          )}
        </div>
      )}
      <div className="actions">
        {before && (
          <button className="secondary small" onClick={() => setBefore("")}>
            Back to latest
          </button>
        )}
        {data?.next_before && (
          <button className="secondary small" onClick={() => setBefore(data.next_before!)}>
            Older events →
          </button>
        )}
      </div>
      <p className="footer-note">
        Message bodies, passwords, API tokens, and share credentials are excluded from this log.
      </p>
    </>
  );
}
