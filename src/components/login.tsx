"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, FormStatus, HttpError } from "./ui";
import { Icon } from "./icon";
import { AuthPage } from "./auth-page";
import { Captcha } from "./captcha";
import { checkPasswordLength, PasswordField } from "./password-fields";

type Mode = "signin" | "signup" | "reset";

function retryDelay(header?: string) {
  if (header && /^\d+$/.test(header)) return Math.max(1, Number(header));
  const date = header ? Date.parse(header) : NaN;
  return Number.isFinite(date) ? Math.max(1, Math.ceil((date - Date.now()) / 1000)) : 60;
}

export default function Login({
  initialVerified = false,
  initialMode = "signin",
  passwordChanged = false,
  accountDeleted = false,
  signupOpen = true,
  captchaSiteKey,
}: {
  initialVerified?: boolean;
  initialMode?: Mode;
  passwordChanged?: boolean;
  accountDeleted?: boolean;
  signupOpen?: boolean;
  /** Set when creating an account and asking for a reset need the bot check. */
  captchaSiteKey?: string;
}) {
  const [mode, setMode] = useState<Mode>(initialMode),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [rememberMe, setRememberMe] = useState(true),
    [captcha, setCaptcha] = useState(""),
    [attempt, setAttempt] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [retrySeconds, setRetrySeconds] = useState(0),
    [notice, setNotice] = useState(
      passwordChanged
        ? "Password changed. Sign in."
        : accountDeleted
          ? "Account deleted."
          : initialVerified
            ? "Your email has been verified. Sign in below to open your workspace."
            : "",
    );
  const router = useRouter();
  const reset = mode === "reset";
  const checked = Boolean(captchaSiteKey) && mode !== "signin";

  useEffect(() => {
    if (!retrySeconds) return;
    const timer = window.setTimeout(() => setRetrySeconds(0), retrySeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [retrySeconds]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(
      window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "",
    );
    const authError =
      hashParams.get("error_code") ||
      hashParams.get("error") ||
      query.get("error_code") ||
      query.get("error");
    if (authError) {
      setMode("signin");
      setNotice("");
      setError(
        authError === "otp_expired"
          ? "This verification link has expired or was already used. Sign in if already verified, or create your account again."
          : "Email verification could not be completed. Try signing in or creating your account again.",
      );
      window.history.replaceState(null, "", "/login");
      return;
    }
    const confirmed =
      query.get("verified") === "1" ||
      hashParams.get("type") === "signup" ||
      hashParams.has("access_token") ||
      query.has("code");
    if (confirmed) {
      setMode("signin");
      setError("");
      setNotice("Your email has been verified. Sign in below to open your workspace.");
      if (window.location.hash || window.location.search) {
        window.history.replaceState(null, "", "/login");
      }
    } else if (query.has("password_changed") || query.has("deleted")) {
      window.history.replaceState(null, "", "/login");
    }
  }, []);

  function switchMode(next: Mode) {
    setMode(next);
    setError("");
    setNotice("");
    setPassword("");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || (reset && retrySeconds) || (checked && !captcha)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (reset) {
        await api("/api/owner/password-reset", {
          method: "POST",
          body: JSON.stringify({ email, captcha_token: captcha || undefined }),
        });
        setNotice("If an account exists for that address, a reset link is on its way.");
        return;
      }
      if (mode === "signup") {
        const result = await api<{
          data: { verification_required: boolean; message: string };
        }>("/api/owner/signup", {
          method: "POST",
          body: JSON.stringify({
            email,
            password,
            time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            captcha_token: captcha || undefined,
          }),
        });
        setPassword("");
        setMode("signin");
        setNotice(
          result.data?.verification_required === false
            ? "Account created. Sign in below to open your workspace."
            : "Check your email to verify your account before signing in.",
        );
        return;
      }
      await api("/api/owner/login", {
        method: "POST",
        body: JSON.stringify({ email, password, remember_me: rememberMe }),
      });
      setPassword("");
      router.push("/deliveries");
      router.refresh();
    } catch (e) {
      if (reset && e instanceof HttpError && e.status === 429) {
        setRetrySeconds(retryDelay(e.retryAfter));
      } else {
        setError((e as Error).message);
      }
    } finally {
      setBusy(false);
      // The server has used up the token, whatever it answered.
      if (checked) {
        setCaptcha("");
        setAttempt((n) => n + 1);
      }
    }
  }
  return (
    <AuthPage>
      <h1>
        {reset
          ? "Reset your password"
          : mode === "signup"
            ? "Create an owner account"
            : "Sign in to your workspace"}
      </h1>
      <div className="login-feedback">
        <FormStatus
          error={
            reset && retrySeconds
              ? `Too many requests. Try again in ${retrySeconds} ${retrySeconds === 1 ? "second" : "seconds"}.`
              : error
          }
          message={
            busy
              ? reset
                ? "Sending reset link…"
                : mode === "signup"
                  ? "Creating account…"
                  : "Signing in…"
              : notice
          }
          fallback={
            reset
              ? "Enter your email address to request a reset link."
              : mode === "signup"
                ? "Start an isolated workspace for your agents, messages, and files."
                : signupOpen
                  ? "Manage your agents, messages, and files."
                  : "New accounts are not being accepted right now."
          }
        />
      </div>
      <div className="mailbox-tabs login-tabs" role="group" aria-label="Account action">
        <button
          type="button"
          aria-pressed={mode === "signin"}
          className="secondary small"
          disabled={busy}
          onClick={() => switchMode("signin")}
        >
          Sign in
        </button>
        <button
          type="button"
          aria-pressed={mode === "signup"}
          className="secondary small"
          disabled={busy || !signupOpen}
          onClick={() => switchMode("signup")}
        >
          Create account
        </button>
        <button
          type="button"
          aria-pressed={reset}
          className="secondary small"
          disabled={busy}
          onClick={() => switchMode("reset")}
        >
          Forgot password?
        </button>
      </div>
      <form onSubmit={submit} className="stack">
        <label>
          Email address
          <input
            type="email"
            name="username"
            autoCapitalize="none"
            spellCheck={false}
            autoComplete="username"
            required
            disabled={busy}
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        {!reset && (
          <PasswordField
            key={mode}
            label="Password"
            name="password"
            autoComplete={mode === "signup" ? "new-password" : "current-password"}
            placeholder={mode === "signup" ? "12 to 72 characters" : "Enter your password"}
            minLength={mode === "signup" ? 12 : undefined}
            required
            disabled={busy}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onInput={mode === "signup" ? checkPasswordLength : undefined}
            help={mode === "signup" ? "Use 12 to 72 characters." : undefined}
          />
        )}
        {mode === "signin" && (
          <label className="login-remember">
            <input
              type="checkbox"
              name="remember_me"
              checked={rememberMe}
              disabled={busy}
              onChange={(e) => setRememberMe(e.target.checked)}
            />
            <span>Keep me signed in for 30 days</span>
          </label>
        )}
        {checked && (
          <Captcha
            siteKey={captchaSiteKey!}
            action={reset ? "password-reset" : "signup"}
            attempt={attempt}
            onToken={setCaptcha}
          />
        )}
        <button disabled={busy || (reset && Boolean(retrySeconds)) || (checked && !captcha)}>
          {reset ? "Send reset link" : mode === "signup" ? "Create owner account" : "Sign in"}
          <Icon name="arrow" size={16} />
        </button>
      </form>
    </AuthPage>
  );
}
