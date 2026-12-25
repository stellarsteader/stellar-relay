import { captchaKeys } from "./captcha-keys";

/**
 * What a response may load and run. A page gets a nonce of its own, made for
 * that request (src/proxy.ts): only scripts that carry it run, and the scripts
 * those load. Styles stay inline because React writes style attributes, which
 * a nonce cannot cover. Pages also admit Cloudflare Turnstile when it is on.
 */
export function contentSecurityPolicy(nonce?: string) {
  const development = process.env.NODE_ENV === "development";
  const captcha = nonce && captchaKeys() ? " https://challenges.cloudflare.com" : "";
  return [
    "default-src 'self'",
    `script-src 'self'${nonce ? ` 'nonce-${nonce}' 'strict-dynamic'${captcha}` : ""}${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${development ? " ws://localhost:* ws://127.0.0.1:*" : ""}`,
    ...(captcha ? [`frame-src${captcha}`] : []),
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}
