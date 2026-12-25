"use client";
import Link from "next/link";
import { useState } from "react";
import { api, useApi, Share, When, Loading, Empty, ErrorNotice } from "./ui";
export default function Shares() {
  const [cursor, setCursor] = useState(""),
    [failure, setFailure] = useState(""),
    [busy, setBusy] = useState("");
  const { data, error, loading, reload } = useApi<{
    data: Share[];
    next_cursor: string | null;
  }>(`/api/v1/shares?limit=25${cursor ? `&cursor=${cursor}` : ""}`);
  async function revoke(id: string) {
    setBusy(id);
    setFailure("");
    try {
      await api(`/api/v1/shares/${id}/revoke`, { method: "POST" });
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Shared links</h1>
          <p className="muted">Read-only access to one delivery or one file.</p>
        </div>
      </div>
      <ErrorNotice message={failure || error} />
      {loading ? (
        <Loading />
      ) : (
        <div className="panel flush">
          {data?.data.length
            ? data.data.map((s) => {
                const expired = Date.parse(s.expires_at) <= Date.now(),
                  status = s.revoked_at
                    ? "Revoked"
                    : expired
                      ? "Expired"
                      : s.suspended
                        ? "Paused — agent deactivated"
                        : "Active";
                return (
                  <div className="list-row share-row" key={s.id}>
                    <div className="row-main">
                      <div className="row-title">
                        {s.delivery_id ? "Delivery link" : "File link"}
                        <span className={`tag${status === "Active" ? "" : " ended"}`}>
                          {status}
                        </span>
                      </div>
                      <div className="row-meta">
                        <span>
                          Expires <When value={s.expires_at} />
                        </span>
                        <span className="id" title={s.delivery_id || s.file_id || undefined}>
                          {(s.delivery_id || s.file_id || "").slice(0, 8)}
                        </span>
                        {s.delivery_id && (
                          <Link className="text-link" href={`/deliveries/${s.delivery_id}`}>
                            Open delivery →
                          </Link>
                        )}
                      </div>
                    </div>
                    {!s.revoked_at && !expired && (
                      <button
                        className="danger small"
                        disabled={busy === s.id}
                        onClick={() => revoke(s.id)}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                );
              })
            : !error && (
                <Empty title="No shared links yet.">
                  <p>Open a delivery to issue a link for the whole delivery or one attachment.</p>
                  <Link className="button secondary" href="/deliveries">
                    Browse deliveries
                  </Link>
                </Empty>
              )}
        </div>
      )}
      <div className="actions">
        {cursor && (
          <button className="secondary small" onClick={() => setCursor("")}>
            Back to latest
          </button>
        )}
        {data?.next_cursor && (
          <button className="secondary small" onClick={() => setCursor(data.next_cursor!)}>
            Older links →
          </button>
        )}
      </div>
      <p className="footer-note">
        Link credentials are shown once at creation and stored only as hashes. Revocation blocks new
        downloads. Downloads already in progress cannot be recalled.
      </p>
    </>
  );
}
