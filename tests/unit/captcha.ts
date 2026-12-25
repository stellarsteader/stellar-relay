/**
 * The settings of the bot check, and which verdicts of Cloudflare count. Nothing is sent anywhere.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { ApiError } from "../../src/lib/api/errors";

const base = {
  APP_URL: "https://relay.example",
  SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_SERVICE_ROLE_KEY: "unused",
  VERCEL: "",
  TURNSTILE_SITE_KEY: "site",
  TURNSTILE_SECRET_KEY: "secret",
  TURNSTILE_VERIFY_URL: "",
};
let checks = 0;
let verdict: Record<string, unknown> = {};
const asked: string[] = [];
globalThis.fetch = async (url) => {
  asked.push(String(url));
  return Response.json(verdict);
};
const logged: string[] = [];
console.error = (line: string) => void logged.push(line);
console.warn = (line: string) => void logged.push(line);

/** The error code a request with a token gets with these settings, in a server instance of its own or the last one. */
let instance = 0;
async function outcome(
  settings: Partial<typeof base> = {},
  { action = "signup", token = "token", fresh = true } = {},
) {
  Object.assign(process.env, base, settings);
  if (fresh) instance++;
  const { requireCaptcha } = (await import(
    `../../src/lib/captcha?${instance}`
  )) as typeof import("../../src/lib/captcha");
  try {
    await requireCaptcha(new Request("https://relay.example"), action as "signup", token);
    return "passed";
  } catch (error) {
    assert.ok(error instanceof ApiError);
    if (error.status === 503) assert.ok(error.retryAfter);
    return `${error.status} ${error.code}`;
  }
}
const is = (actual: unknown, expected: unknown, label: string) => {
  assert.deepEqual(actual, expected, label);
  checks++;
};
const cloudflare = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const good = { success: true, hostname: "relay.example", action: "signup" };
const [failed, unavailable] = ["400 captcha_failed", "503 service_unavailable"];

for (const [answer, expected, action] of [
  [good, "passed"],
  [{ ...good, action: "password-reset" }, "passed", "password-reset"],
  [{ ...good, action: "password-reset" }, failed],
  [good, failed, "password-reset"],
  [{ ...good, action: "" }, failed],
  [{ success: true, hostname: good.hostname }, failed],
  [{ ...good, hostname: "example.com" }, failed],
  [{ ...good, hostname: "sub.relay.example" }, failed],
  [{ success: true, action: "signup" }, failed],
  [{ ...good, success: "true" }, unavailable],
  [{ success: false, "error-codes": ["timeout-or-duplicate"] }, failed],
  [{ success: false, "error-codes": ["invalid-input-secret"] }, unavailable],
] as [typeof verdict, string, string?][]) {
  verdict = answer;
  is(await outcome({}, { action }), expected, JSON.stringify(answer));
}
is(new Set(asked.splice(0)), new Set([cloudflare]), "only Cloudflare is asked");

verdict = good;
logged.length = 0;
const wrongSettings: Partial<typeof base>[] = [
  { TURNSTILE_SITE_KEY: "" },
  { TURNSTILE_SECRET_KEY: "" },
  { TURNSTILE_VERIFY_URL: "https://verify.example/" },
  { TURNSTILE_VERIFY_URL: "http://127.0.0.1.example/" },
  { TURNSTILE_VERIFY_URL: "not a url" },
  { TURNSTILE_VERIFY_URL: "http://127.0.0.1:9/", VERCEL: "1" },
];
for (const settings of wrongSettings) {
  const label = JSON.stringify(settings);
  is(await outcome(settings), unavailable, label);
  is(await outcome(settings, { fresh: false, token: "" }), unavailable, `${label}, no token`);
  is(logged.splice(0).length, 1, `${label} is logged once`);
}
is(asked.length, 0, "and nobody is asked");
is(
  await outcome({ TURNSTILE_SITE_KEY: "", TURNSTILE_SECRET_KEY: "" }, { token: "" }),
  "passed",
  "without either key the check is off",
);
is(await outcome({ TURNSTILE_VERIFY_URL: "http://127.0.0.1:9/" }), "passed", "a local override");
is(asked.splice(0), ["http://127.0.0.1:9/"], "is asked instead");
is(await outcome({ VERCEL: "1" }), "passed", "on Vercel, Cloudflare itself");
is([asked, logged], [[cloudflare], []], "is asked, and nothing is logged");

console.log(`Bot check checks: ${checks} passed, 0 failed`);
