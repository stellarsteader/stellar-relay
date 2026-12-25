/** The keys of the Cloudflare Turnstile check on sign-up and password reset. Null unless both are set. */
export function captchaKeys() {
  const { TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: secretKey } = process.env;
  return siteKey && secretKey ? { siteKey, secretKey } : null;
}
/** Neither key set turns the check off. One alone is a mistake, and must not. */
export const captchaOff = () =>
  !process.env.TURNSTILE_SITE_KEY && !process.env.TURNSTILE_SECRET_KEY;
