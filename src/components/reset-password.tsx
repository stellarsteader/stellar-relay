"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AuthPage } from "./auth-page";
import { NewPasswordFields } from "./password-fields";
import { api, FormStatus, HttpError } from "./ui";

type ResetToken = { token_hash: string } | { access_token: string };
const invalidLink = "This reset link is invalid or has expired.";

export default function ResetPassword() {
  const token = useRef<ResetToken | null | undefined>(undefined);
  const [linkState, setLinkState] = useState<"checking" | "ready" | "invalid">("checking");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (token.current !== undefined) return;
    const url = new URL(window.location.href);
    const hash = url.searchParams.get("token_hash");
    const access = new URLSearchParams(url.hash.slice(1)).get("access_token");
    token.current = url.searchParams.has("token_hash")
      ? hash
        ? { token_hash: hash }
        : null
      : access
        ? { access_token: access }
        : null;
    if (url.hash || url.searchParams.has("token_hash")) {
      url.searchParams.delete("token_hash");
      window.history.replaceState(null, "", url.pathname + url.search);
    }
    setLinkState(token.current ? "ready" : "invalid");
  }, []);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !token.current) return;
    const form = e.currentTarget;
    const fields = new FormData(form);
    const password = fields.get("new_password");
    if (password !== fields.get("confirm_password")) {
      setError("The new passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api("/api/owner/password-reset/confirm", {
        method: "POST",
        body: JSON.stringify({
          password,
          revoke_access: fields.has("revoke_access"),
          ...token.current,
        }),
      });
      token.current = null;
      form.reset();
      window.location.replace("/login?password_changed=1");
    } catch (e) {
      if (e instanceof HttpError && e.code === "invalid_reset_token") {
        token.current = null;
        form.reset();
        setLinkState("invalid");
      } else {
        setError("Could not change your password. Try again.");
      }
      setBusy(false);
    }
  }

  return (
    <AuthPage>
      <h1>Choose a new password</h1>
      <p className="muted">Use 12 to 72 characters for your new password.</p>
      <form className="stack" onSubmit={submit}>
        <NewPasswordFields disabled={busy || linkState !== "ready"} />
        <div className="field">
          <label className="login-remember">
            <input
              type="checkbox"
              name="revoke_access"
              disabled={busy || linkState !== "ready"}
              aria-describedby="revoke-access-help"
            />
            <span>Also revoke all agent tokens and share links</span>
          </label>
          <span className="help" id="revoke-access-help">
            Use it if others had access; agents then need new tokens.
          </span>
        </div>
        {linkState === "invalid" ? (
          <Link href="/login?mode=reset" className="button login-submit">
            Request a new link
          </Link>
        ) : (
          <button disabled={busy || linkState !== "ready"}>Change password</button>
        )}
        <FormStatus
          error={linkState === "invalid" ? invalidLink : error}
          message={linkState === "checking" ? "Checking link…" : busy ? "Changing password…" : ""}
        />
      </form>
    </AuthPage>
  );
}
