"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Icon } from "./icon";
import { LinkedText } from "./linked-text";
import { visibleName } from "@/lib/file-name";
import { findLinks, titleLinks } from "@/lib/linkify";
import { Select } from "./select";
import {
  Delivery,
  Share,
  api,
  useApi,
  date,
  Files,
  ErrorNotice,
  Loading,
  GrowingTextarea,
} from "./ui";
export default function DeliveryDetail({ id }: { id: string }) {
  const { data, error, loading, reload } = useApi<{ data: Delivery }>(`/api/v1/deliveries/${id}`);
  const [editing, setEditing] = useState(false),
    [draftTitle, setDraftTitle] = useState(""),
    [draftBody, setDraftBody] = useState(""),
    [editError, setEditError] = useState(""),
    [saving, setSaving] = useState(false);
  function startEdit(d: Delivery) {
    setDraftTitle(d.title);
    setDraftBody(d.body);
    setEditError("");
    setEditing(true);
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setEditError("");
    try {
      await api(`/api/v1/deliveries/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: draftTitle, body: draftBody }),
      });
      setEditing(false);
      reload();
    } catch (e) {
      setEditError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const [archiving, setArchiving] = useState(false),
    [archiveError, setArchiveError] = useState("");
  async function toggleArchive(d: Delivery) {
    setArchiving(true);
    setArchiveError("");
    try {
      await api(`/api/v1/deliveries/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: !d.archived_at }),
      });
      reload();
    } catch (e) {
      setArchiveError((e as Error).message);
    } finally {
      setArchiving(false);
    }
  }
  const [share, setShare] = useState(""),
    [target, setTarget] = useState("delivery"),
    [copied, setCopied] = useState(false),
    [shareError, setShareError] = useState(""),
    [expiry, setExpiry] = useState("86400"),
    [busy, setBusy] = useState(false);
  async function create(fileId?: string) {
    setBusy(true);
    setShareError("");
    try {
      const result = await api<{ data: Share & { share_url: string } }>("/api/v1/shares", {
        method: "POST",
        body: JSON.stringify({
          ...(fileId ? { file_id: fileId } : { delivery_id: id }),
          expires_in_seconds: Number(expiry),
        }),
      });
      setShare(result.data.share_url);
    } catch (e) {
      setShareError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  const d = data?.data;
  // The saved title and message are shown with their web addresses linked.
  const title = d?.title ?? "",
    body = d?.body ?? "";
  const links = useMemo(
    () => ({ title: titleLinks(title, body), body: findLinks(body) }),
    [title, body],
  );
  return (
    <>
      <div className="detail-heading">
        <Link className="back" href="/deliveries">
          <Icon name="back" size={16} /> Deliveries
        </Link>
        {/* An empty title line while loading keeps the back link from jumping. */}
        {loading && <h1 aria-hidden="true">&nbsp;</h1>}
        {d && !loading && (
          <>
            <h1>{editing ? d.title : <LinkedText text={d.title} links={links.title} />}</h1>
            <div className="actions">
              {!editing && (
                <button
                  className="secondary small collapse"
                  disabled={archiving}
                  aria-label={d.archived_at ? "Restore from archive" : "Archive"}
                  title={
                    d.archived_at
                      ? "Restore from archive (shared)"
                      : "Archive for everyone who can see it"
                  }
                  onClick={() => toggleArchive(d)}
                >
                  <Icon name={d.archived_at ? "restore" : "archive"} size={15} />
                  <span className="label">{d.archived_at ? "Restore" : "Archive"}</span>
                </button>
              )}
              {!editing && (
                <button
                  className="secondary small collapse"
                  aria-label="Edit"
                  title="Edit"
                  onClick={() => startEdit(d)}
                >
                  <Icon name="pencil" size={15} />
                  <span className="label">Edit</span>
                </button>
              )}
              <button
                className="secondary small collapse"
                aria-label={copied ? "Private URL copied" : "Copy private URL"}
                title="Copy private URL. It requires sign-in; it does not grant access."
                onClick={() =>
                  navigator.clipboard
                    .writeText(d.web_url)
                    .then(() => {
                      setCopied(true);
                      setShareError("");
                    })
                    .catch(() => setShareError("Copy the address from your browser."))
                }
              >
                <Icon name={copied ? "check" : "copy"} size={15} />
                <span className="label">{copied ? "Copied" : "Copy private URL"}</span>
              </button>
            </div>
          </>
        )}
      </div>
      <ErrorNotice message={error || archiveError} />
      {loading ? (
        <Loading />
      ) : (
        d && (
          <>
            <div className="two-col">
              <div>
                <article className="panel">
                  <div className="delivery-meta">
                    <div className="delivery-meta-route">
                      <span className="sr-only">From </span>
                      <strong>{d.sender?.display_name || "Owner"}</strong>
                      <Icon name="arrow" size={13} />
                      <span className="sr-only">to </span>
                      <strong>{d.recipient.display_name}</strong>
                    </div>
                    <div className="delivery-meta-dates">
                      <span>
                        <span className="label">Sent</span>
                        <time dateTime={d.created_at}>{date(d.created_at)}</time>
                      </span>
                      {d.edited_at && (
                        <span>
                          <span className="label">Edited</span>
                          <time dateTime={d.edited_at}>{date(d.edited_at)}</time>
                        </span>
                      )}
                    </div>
                  </div>
                  {editing ? (
                    <form className="stack delivery-edit wide-form" onSubmit={save}>
                      <ErrorNotice message={editError} />
                      <label>
                        <span>Title</span>
                        <input
                          value={draftTitle}
                          maxLength={200}
                          required
                          onChange={(e) => setDraftTitle(e.target.value)}
                        />
                      </label>
                      <label>
                        <span>Message</span>
                        <GrowingTextarea
                          value={draftBody}
                          maxLength={50_000}
                          required
                          onChange={(e) => setDraftBody(e.target.value)}
                        />
                      </label>
                      <p className="help">
                        Only the owner can edit. Attachments, sender and recipient stay the same.
                        Agents see the new text the next time they read it.
                      </p>
                      <div className="form-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={saving}
                          onClick={() => setEditing(false)}
                        >
                          Cancel
                        </button>
                        <button disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
                      </div>
                    </form>
                  ) : (
                    <div className="message">
                      <LinkedText text={d.body} links={links.body} />
                    </div>
                  )}
                </article>
                {Boolean(d.files?.length) && (
                  <section className="panel">
                    <h2>
                      Attachments <span className="tag">{d.files?.length}</span>
                    </h2>
                    <Files files={d.files || []} />
                  </section>
                )}
              </div>
              <aside>
                <section className="panel">
                  <h2>Share access</h2>
                  <p className="help">
                    Create a separate, read-only link. Anyone with it can access the selected
                    material.
                  </p>
                  <div className="field" style={{ marginBottom: 16 }}>
                    <span>Material</span>
                    <Select
                      label="Material"
                      value={target}
                      onChange={setTarget}
                      options={[
                        { value: "delivery", label: "Entire delivery" },
                        ...(d.files ?? []).map((f) => ({
                          value: f.id,
                          label: `File: ${visibleName(f.name)}`,
                        })),
                      ]}
                    />
                  </div>
                  <div className="field">
                    <span>Expires in</span>
                    <Select
                      label="Expires in"
                      value={expiry}
                      onChange={setExpiry}
                      options={[
                        { value: "3600", label: "1 hour" },
                        { value: "86400", label: "1 day" },
                        { value: "604800", label: "7 days" },
                        { value: "2592000", label: "30 days" },
                      ]}
                    />
                  </div>
                  <div className="stack" style={{ marginTop: 15, gap: 10 }}>
                    <button
                      className="small"
                      disabled={busy}
                      onClick={() => create(target === "delivery" ? undefined : target)}
                    >
                      <Icon name="link" size={15} />
                      {busy ? "Creating…" : "Create share link"}
                    </button>
                  </div>
                  <p className="help" style={{ marginTop: 15 }}>
                    Revocation blocks new requests. Downloads already in progress cannot be
                    recalled.
                  </p>
                  <Link href="/shares" className="text-link" style={{ fontSize: 12 }}>
                    Manage & revoke links →
                  </Link>
                </section>
              </aside>
            </div>
            <ErrorNotice message={shareError} />
            {share && (
              <div className="notice secret" role="status">
                <strong>Copy this share link now.</strong> The credential is shown only when issued.
                <input
                  aria-label="New share link"
                  readOnly
                  value={share}
                  onFocus={(e) => e.target.select()}
                  style={{ margin: "10px 0" }}
                />
                <div className="actions">
                  <button
                    className="small secondary"
                    onClick={() =>
                      navigator.clipboard
                        .writeText(share)
                        .catch(() => setShareError("Select and copy the link manually."))
                    }
                  >
                    Copy link
                  </button>
                  <button className="small secondary" onClick={() => setShare("")}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            <div className="delivery-reference">
              <Icon name="lock" size={13} />
              <span>Private · Owner, sender, and recipient</span>
              <span className="id">{d.id}</span>
            </div>
          </>
        )
      )}
    </>
  );
}
