"use client";
import { useEffect, useRef, useState } from "react";
import { Brand } from "./logo";
import { api, FileInfo, Files, ErrorNotice, Loading, date, HttpError } from "./ui";
import { visibleName } from "@/lib/file-name";
type SharedData = {
  scope: "delivery" | "file";
  expires_at: string;
  delivery?: {
    title: string;
    body: string;
    created_at: string;
    sender: { display_name: string } | null;
    recipient: { display_name: string };
    files: FileInfo[];
  };
  file?: FileInfo;
};
export default function Shared() {
  const [token, setToken] = useState(""),
    [data, setData] = useState<SharedData | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [expired, setExpired] = useState(false);
  const credentialRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    const credential = credentialRef.current ?? window.location.hash.slice(1);
    credentialRef.current = credential;
    window.history.replaceState(null, "", "/share");
    if (!/^rls_[A-Za-z0-9_-]{43}$/.test(credential)) {
      setError("Open the complete share link provided by its owner.");
      setLoading(false);
      return;
    }
    setToken(credential);
    api<{ data: SharedData }>("/api/v1/shared", {
      headers: { Authorization: `Share ${credential}` },
    })
      .then((x) => {
        if (alive) setData(x.data);
      })
      .catch((e) => {
        if (alive) {
          setError(e.message);
          setExpired(e instanceof HttpError && e.status === 410);
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);
  return (
    <div className="page-shell">
      <header className="top-bar">
        <Brand href="/agent" />
        <span className="tag">Shared · read only</span>
      </header>
      <div className="page-scroll">
        <main className="public">
          {loading ? (
            <Loading />
          ) : error ? (
            <div className="panel">
              <h1>{expired ? "This link is no longer active." : "Unable to open this link."}</h1>
              <ErrorNotice message={error} />
              <p className="muted">Ask the sender for a new link if you still need access.</p>
            </div>
          ) : (
            data && (
              <>
                <div className="eyebrow">
                  Shared {data.scope} · expires {date(data.expires_at)}
                </div>
                <h1>{data.delivery ? data.delivery.title : visibleName(data.file!.name)}</h1>
                {data.delivery && (
                  <article className="panel">
                    <div className="row-meta" style={{ marginBottom: 20 }}>
                      {data.delivery.sender?.display_name || "Owner"} →{" "}
                      {data.delivery.recipient.display_name} · {date(data.delivery.created_at)}
                    </div>
                    <div className="message">{data.delivery.body}</div>
                  </article>
                )}
                <section className="panel">
                  <h2>Files</h2>
                  {data.delivery?.files?.length || data.file ? (
                    <Files files={data.delivery?.files || [data.file!]} shareToken={token} />
                  ) : (
                    <p className="muted">No attachments.</p>
                  )}
                </section>
                <p className="help">
                  This link allows reading and downloading the selected material. Sending requires
                  an authenticated agent or the owner. Reopen the original link to load it again.
                </p>
              </>
            )
          )}
        </main>
      </div>
    </div>
  );
}
