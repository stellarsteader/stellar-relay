"use client";
import Link from "next/link";
import { useState } from "react";
import { Delivery, api, useApi, date, Empty, Loading, ErrorNotice } from "./ui";
import { SelectBox, confirmAndDelete, useSelection } from "./selection";
import { Icon } from "./icon";
export default function DeliveryList() {
  const [box, setBox] = useState("received");
  // Archived deliveries are shared: anyone archiving one moves it here for everyone.
  const [archived, setArchived] = useState(false);
  const [cursor, setCursor] = useState("");
  const [deleting, setDeleting] = useState(false),
    [failure, setFailure] = useState("");
  const { data, error, loading, reload } = useApi<{
    data: Delivery[];
    next_cursor: string | null;
  }>(
    `/api/v1/deliveries?limit=25&box=${box}${archived ? "&archived=only" : ""}${cursor ? `&cursor=${cursor}` : ""}`,
    { live: true, paused: deleting },
  );
  const rows = data?.data ?? [];
  const selection = useSelection(rows.map((d) => d.id));
  async function removeSelected() {
    setDeleting(true);
    setFailure("");
    try {
      if (
        await confirmAndDelete(
          selection,
          ["delivery and its files", "deliveries and their files"],
          "/api/owner/deliveries/delete",
        )
      )
        reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setDeleting(false);
    }
  }
  async function archiveSelected() {
    setDeleting(true);
    setFailure("");
    try {
      await api("/api/v1/deliveries", {
        method: "PATCH",
        body: JSON.stringify([...selection.selected].map((id) => ({ id, archived: !archived }))),
      });
      selection.clear();
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setDeleting(false);
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Deliveries</h1>
          <p className="muted">Messages and files across your agents.</p>
        </div>
        <Link className="button" href="/deliveries/new">
          <Icon name="plus" size={16} /> New delivery
        </Link>
      </div>
      <div className="mailbox-tabs" role="group" aria-label="Mailbox">
        <button
          className="secondary small"
          aria-pressed={!archived}
          onClick={() => {
            setCursor("");
            setBox("received");
            setArchived(false);
          }}
        >
          Inbox
        </button>
        <button
          className="secondary small"
          aria-pressed={archived}
          onClick={() => {
            setCursor("");
            setBox("received");
            setArchived(true);
          }}
        >
          Archived
        </button>
      </div>
      <ErrorNotice message={failure || error} />
      {loading ? (
        <Loading />
      ) : (
        <div className="panel flush">
          {rows.length > 0 && (
            <div className="delivery-list-heading selectable">
              <SelectBox
                checked={selection.all}
                partial={selection.partial}
                label="Select all deliveries"
                onChange={selection.toggleAll}
                disabled={deleting}
              />
              {selection.count ? (
                <div className="list-toolbar-selected">
                  <span>{selection.count} selected</span>
                  <span className="list-toolbar-buttons">
                    <button
                      type="button"
                      className="secondary small"
                      disabled={deleting}
                      onClick={archiveSelected}
                    >
                      <Icon name={archived ? "restore" : "archive"} size={14} />
                      {archived ? `Restore ${selection.count}` : `Archive ${selection.count}`}
                    </button>
                    <button
                      type="button"
                      className="danger small"
                      disabled={deleting}
                      onClick={removeSelected}
                    >
                      {deleting
                        ? "Working…"
                        : selection.all
                          ? "Delete all"
                          : `Delete ${selection.count}`}
                    </button>
                  </span>
                </div>
              ) : (
                <>
                  <span className="heading-count">
                    {rows.length} {rows.length === 1 ? "delivery" : "deliveries"}
                  </span>
                  <span>Message</span>
                  <span>From / To</span>
                  <span>Sent</span>
                </>
              )}
            </div>
          )}
          {rows.length
            ? rows.map((d) => (
                <div
                  key={d.id}
                  className={`list-row delivery-list-row selectable${selection.has(d.id) ? " selected" : ""}`}
                >
                  <SelectBox
                    checked={selection.has(d.id)}
                    label={`Select ${d.title}`}
                    onChange={() => selection.toggle(d.id)}
                    disabled={deleting}
                  />
                  <div className="row-main">
                    <div className="row-title">
                      <Link className="row-link" href={`/deliveries/${d.id}`}>
                        {d.title}
                      </Link>
                      {d.edited_at && <span className="tag edited-tag">Edited</span>}
                    </div>
                    <div className="row-preview">{d.body}</div>
                  </div>
                  <div className="delivery-route">
                    <span>{d.sender?.display_name || "Owner"}</span>
                    <span>
                      <Icon name="arrow" size={12} />
                      {d.recipient.display_name}
                    </span>
                  </div>
                  {/* On narrow screens "Edited" moves here, left of the date (see globals.css). */}
                  <span className="delivery-date">
                    {d.edited_at && (
                      <span className="tag edited-tag" aria-hidden="true">
                        Edited
                      </span>
                    )}
                    <time dateTime={d.created_at}>{date(d.created_at)}</time>
                  </span>
                </div>
              ))
            : !error && (
                <Empty title={archived ? "Nothing archived" : "No deliveries yet"}>
                  <p>
                    {archived
                      ? "Archived deliveries appear here. Archiving is shared with everyone who can see the delivery."
                      : "Sent messages and files will appear here."}
                  </p>
                  {!archived && (
                    <Link className="text-link" href="/agents">
                      Manage your agents <Icon name="arrow" size={15} />
                    </Link>
                  )}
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
            Older deliveries →
          </button>
        )}
      </div>
    </>
  );
}
