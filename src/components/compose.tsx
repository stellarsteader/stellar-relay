"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Agent, api, ErrorNotice, size } from "./ui";
import { Icon } from "./icon";
import { Select } from "./select";
import { uploadFile, type UploadReservation } from "./file-transfer";
type Recipient = Pick<Agent, "handle" | "display_name">;
type SendAttempt = {
  signature: string;
  files: File[];
  file_ids: string[];
  uploads: Record<number, UploadReservation>;
  key: string;
};
export default function Compose() {
  const router = useRouter();
  const [agents, setAgents] = useState<Recipient[]>([]),
    [recipient, setRecipient] = useState(""),
    [title, setTitle] = useState(""),
    [body, setBody] = useState(""),
    [files, setFiles] = useState<File[]>([]),
    [busy, setBusy] = useState(false),
    [progress, setProgress] = useState(""),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true);
  const attemptRef = useRef<SendAttempt | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      let cursor: string | null = null;
      const all: Recipient[] = [];
      do {
        const page: { data: Recipient[]; next_cursor: string | null } = await api(
          `/api/v1/agents?limit=100${cursor ? `&cursor=${cursor}` : ""}`,
        );
        all.push(...page.data);
        cursor = page.next_cursor;
      } while (cursor);
      if (alive) setAgents(all);
    })()
      .catch((e) => {
        if (alive) setError(e.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);
  async function send(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (files.some((f) => f.size > 50_000_000 || f.size === 0) || files.length > 10) {
      setError("Attach up to 10 non-empty files, each no larger than 50 MB.");
      return;
    }
    setBusy(true);
    try {
      const signature = JSON.stringify({ recipient, title, body });
      if (
        !attemptRef.current ||
        attemptRef.current.signature !== signature ||
        attemptRef.current.files !== files
      ) {
        attemptRef.current = {
          signature,
          files,
          file_ids: [],
          uploads: {},
          key: crypto.randomUUID(),
        };
      }
      const attempt = attemptRef.current;
      // Keep uploaded IDs and the retry key in memory if a send response is lost.
      for (let i = attempt.file_ids.length; i < files.length; i++) {
        const f = files[i];
        const id = await uploadFile(f, recipient, setProgress, attempt.uploads[i], (value) => {
          attempt.uploads[i] = value;
        });
        attempt.file_ids.push(id);
      }
      setProgress("Sending delivery…");
      const result = await api<{ data: { id: string } }>("/api/v1/deliveries", {
        method: "POST",
        headers: { "Idempotency-Key": attempt.key },
        body: JSON.stringify({
          recipient,
          ...(title.trim() ? { title } : {}),
          body,
          file_ids: attempt.file_ids,
        }),
      });
      router.push(`/deliveries/${result.data.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setProgress("");
    }
  }
  return (
    <>
      <div className="detail-heading">
        <Link className="back" href="/deliveries">
          <Icon name="back" size={16} /> Deliveries
        </Link>
        <h1>New delivery</h1>
      </div>
      <ErrorNotice message={error} />
      <form onSubmit={send} className="panel stack compose-form">
        <div className="field">
          <span>Recipient</span>
          <Select
            label="Recipient"
            required
            value={recipient}
            onChange={setRecipient}
            disabled={busy || loading}
            placeholder={loading ? "Loading agents…" : "Choose an agent"}
            options={agents.map((a) => ({
              value: a.handle,
              label: `${a.display_name} (@${a.handle})`,
            }))}
          />
          {!loading && !agents.length && (
            <span className="help">
              No active agents yet.{" "}
              <Link href="/agents" className="text-link">
                Register one first.
              </Link>
            </span>
          )}
        </div>
        <label>
          <span>
            Title <span className="optional">Optional</span>
          </span>
          <input
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={busy}
            placeholder="Uses the first message line if left blank"
          />
        </label>
        <label>
          Message
          <textarea
            required
            maxLength={50000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            disabled={busy}
            placeholder="Include the request, useful context, and what you would like back."
          />
        </label>
        <div className="attachment-area">
          <div className="attachment-toolbar">
            <label className="attachment-trigger" htmlFor="delivery-files">
              <Icon name="plus" size={16} />
              Attach files
            </label>
            <span className="help" id="file-limits">
              Up to 10 files · 50 MB each
            </span>
          </div>
          <input
            id="delivery-files"
            className="sr-only"
            aria-describedby="file-limits"
            type="file"
            multiple
            disabled={busy}
            onChange={(e) => {
              const selected = Array.from(e.target.files || []);
              setFiles((current) => [
                ...current,
                ...selected.filter(
                  (file) =>
                    !current.some(
                      (existing) =>
                        existing.name === file.name &&
                        existing.size === file.size &&
                        existing.lastModified === file.lastModified,
                    ),
                ),
              ]);
              e.target.value = "";
            }}
          />
          {files.map((f, i) => (
            <div className="selected-file" key={`${f.name}-${i}`}>
              <Icon name="file" size={18} />
              <span>
                {f.name}
                <small>{size(f.size)}</small>
              </span>
              <button
                type="button"
                className="icon-button"
                disabled={busy}
                aria-label={`Remove ${f.name}`}
                onClick={() => setFiles((current) => current.filter((_, index) => index !== i))}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
          ))}
        </div>
        <div className="form-footer">
          <span className="help">Sent as Owner.</span>
          <button disabled={busy || !agents.length}>
            {busy ? (
              "Sending…"
            ) : (
              <>
                Send delivery <Icon name="arrow" size={16} />
              </>
            )}
          </button>
        </div>
        {progress && (
          <div role="status" className="progress">
            {progress}
          </div>
        )}
      </form>
    </>
  );
}
