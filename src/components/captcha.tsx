"use client";
import { useEffect, useRef, useState } from "react";
import type { CaptchaAction } from "@/lib/captcha";

type Turnstile = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string;
  remove: (widget: string) => void;
};
const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let loading: Promise<Turnstile> | undefined;
/** Loads Cloudflare's script once, when the first form that needs it is shown. */
const turnstile = () =>
  (loading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT;
    script.onload = () => resolve((window as unknown as { turnstile: Turnstile }).turnstile);
    script.onerror = () => {
      script.remove();
      loading = undefined;
      reject();
    };
    document.head.append(script);
  }));

const status = {
  checking: "Checking that you are not a bot…",
  passed: "Check complete.",
  asking: "",
  failed: "The check could not finish. Reload the page to try again.",
};

/**
 * Cloudflare Turnstile. It stays out of sight unless the visitor has to do
 * something; its place is kept, and says how the check is going. A token
 * works once: a new `attempt` starts a new check.
 */
export function Captcha({
  siteKey,
  action,
  attempt,
  onToken,
}: {
  siteKey: string;
  /** The form this is on. */
  action: CaptchaAction;
  attempt: number;
  onToken: (token: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<keyof typeof status>("checking");
  useEffect(() => {
    let remove = () => {},
      alive = true;
    const update = (next: typeof state, token = "") => {
      if (!alive) return;
      setState(next);
      onToken(token);
    };
    update("checking");
    turnstile().then(
      (api) => {
        if (!alive || !container.current) return;
        const widget = api.render(container.current, {
          sitekey: siteKey,
          action,
          appearance: "interaction-only",
          size: "flexible",
          theme: "dark",
          callback: (token: string) => update("passed", token),
          "before-interactive-callback": () => update("asking"),
          "expired-callback": () => update("checking"),
          "timeout-callback": () => update("asking"),
          "error-callback": () => {
            update("failed");
            return true;
          },
        });
        remove = () => api.remove(widget);
      },
      () => update("failed"),
    );
    return () => {
      alive = false;
      remove();
    };
  }, [siteKey, action, attempt, onToken]);
  return (
    <div className="captcha">
      <p role="status">{status[state]}</p>
      <div ref={container} />
    </div>
  );
}
