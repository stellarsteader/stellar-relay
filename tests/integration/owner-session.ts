import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  checker,
  clientAddress,
  createOwner,
  data,
  http,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
} from "./helpers";

// Browser session lifetime, expiry and revocation for a temporary owner.
const local = localSupabase();
const { client } = local;
const upstream = local.connect();
const { ok, count } = checker();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
let ownerId: string | undefined,
  email = "",
  password = "";
let app: Awaited<ReturnType<typeof startApp>> | undefined;
let secure: typeof app;
let base = "";
let stage = "start local app";

const request = (path: string, credential = "", method = "GET", body?: unknown, origin = base) =>
  http(new URL(path, base), {
    method,
    credential,
    body,
    headers: method === "GET" ? {} : { Origin: origin },
  });
async function login(remember?: boolean) {
  const result = await request("/api/owner/login", "", "POST", {
    email,
    password,
    ...(remember === undefined ? {} : { remember_me: remember }),
  });
  assert.equal(result.status, 200);
  const setCookie = result.headers.get("set-cookie")!;
  const cookie = setCookie.split(";", 1)[0];
  const value = cookie.slice(cookie.indexOf("=") + 1);
  const row = data(
    await client
      .from("owner_sessions")
      .select("id,token_hash,created_at,expires_at")
      .eq("token_hash", hash(value))
      .single(),
  );
  return { ...result, cookie, value, row, setCookie };
}
function redirected(result: Awaited<ReturnType<typeof request>>) {
  return (
    ([303, 307, 308].includes(result.status) &&
      result.headers.get("location")?.endsWith("/deliveries")) ||
    result.text.includes("NEXT_REDIRECT;replace;/deliveries;")
  );
}

try {
  app = await startApp();
  base = app.origin;
  stage = "temporary owner";
  ({ id: ownerId, email, password } = await createOwner(local, "session"));

  stage = "login validation";
  const form = await request("/login");
  const rememberInput = /<input\b[^>]*\bname="remember_me"[^>]*>/.exec(form.text)?.[0] || "";
  ok(
    form.status === 200 &&
      form.text.includes("Keep me signed in for 30 days") &&
      /\bchecked/.test(rememberInput),
    "owner form defaults to 30-day persistence",
  );
  ok(
    (await request("/api/owner/login", "", "POST", { email, password: "Wrong-password-123!" }))
      .status === 401,
    "wrong password rejected",
  );
  ok(
    (await request("/api/owner/login", "", "POST", { email, password, remember_me: "true" }))
      .status === 400,
    "remember option requires a boolean",
  );

  stage = "persistent login";
  const remembered = await login(true);
  const maxAge = Number(/Max-Age=(\d+)/i.exec(remembered.setCookie)?.[1]);
  const thirtyDays = 30 * 86400;
  ok(maxAge <= thirtyDays && maxAge >= thirtyDays - 60, "persistent cookie has a 30-day Max-Age");
  ok(
    /HttpOnly/i.test(remembered.setCookie) &&
      /SameSite=lax/i.test(remembered.setCookie) &&
      /Path=\//i.test(remembered.setCookie) &&
      !/Domain=/i.test(remembered.setCookie),
    "cookie is HttpOnly, navigation-compatible and host-only",
  );
  ok(
    Math.abs(
      Date.parse(remembered.row.expires_at) -
        Date.parse(remembered.row.created_at) -
        thirtyDays * 1000,
    ) < 60_000,
    "database session uses the same 30-day lifetime",
  );
  const cookieExpiry = Date.parse(/Expires=([^;]+)/i.exec(remembered.setCookie)?.[1] || "");
  ok(
    Math.abs(cookieExpiry - Date.parse(remembered.row.expires_at)) < 1000 &&
      Date.parse(remembered.payload.data.expires_at) === Date.parse(remembered.row.expires_at),
    "cookie, API and database expirations agree",
  );
  ok(
    remembered.row.token_hash === hash(remembered.value) &&
      remembered.row.token_hash !== remembered.value &&
      !remembered.setCookie.includes(password),
    "persistent cookie stores an opaque token and database stores only its hash",
  );
  ok(
    (await request("/api/auth/session", remembered.cookie)).status === 200,
    "saved cookie works on a new HTTP request without a password",
  );
  ok(
    redirected(await request("/login", remembered.cookie)),
    "valid owner session bypasses owner login page",
  );

  stage = "no agent browser sign-in";
  const agent = await request("/api/owner/agents", remembered.cookie, "POST", {
    handle: `session-${run}`,
    display_name: "Temporary session verification",
  });
  assert.equal(agent.status, 201);
  ok(
    (
      await request("/api/auth/agent/login", "", "POST", {
        handle: agent.payload.data.handle,
        password: "Any-password-123!",
      })
    ).status === 404,
    "agent password sign-in does not exist",
  );
  ok((await request("/login/agent")).status === 404, "agent sign-in page does not exist");
  ok(
    (
      await request(
        `/api/owner/agents/${agent.payload.data.id}/web-access`,
        remembered.cookie,
        "POST",
      )
    ).status === 404,
    "agent web login cannot be issued",
  );
  ok(
    (await request("/api/auth/session", remembered.cookie)).status === 200,
    "separate owner cookie retains its identity",
  );

  stage = "long-lived session and short mode";
  data(
    await client
      .from("owner_sessions")
      .update({
        created_at: new Date(Date.now() - 9 * 3600_000).toISOString(),
        expires_at: new Date(Date.now() + 29 * 86400_000).toISOString(),
      })
      .eq("id", remembered.row.id)
      .select("id")
      .single(),
  );
  ok(
    (await request("/api/auth/session", remembered.cookie)).status === 200,
    "remembered session remains valid beyond the old eight-hour boundary",
  );
  const short = await login(false);
  const shortAge = Number(/Max-Age=(\d+)/i.exec(short.setCookie)?.[1]);
  ok(
    shortAge <= 8 * 3600 &&
      shortAge >= 8 * 3600 - 60 &&
      Math.abs(Date.parse(short.row.expires_at) - Date.parse(short.row.created_at) - 8 * 3600_000) <
        60_000,
    "opting out preserves the eight-hour session",
  );
  const defaultLogin = await login();
  ok(
    Number(/Max-Age=(\d+)/i.exec(defaultLogin.setCookie)?.[1]) > 29 * 86400,
    "requests without remember_me default to persistence",
  );

  stage = "logout, expiry and revocation";
  ok(
    (
      await request(
        "/api/auth/logout",
        short.cookie,
        "POST",
        undefined,
        "https://untrusted.invalid",
      )
    ).status === 403,
    "persistent cookie writes still enforce CSRF",
  );
  const loggedOut = await request("/api/auth/logout", short.cookie, "POST");
  ok(
    loggedOut.status === 200 && /Max-Age=0/i.test(loggedOut.headers.get("set-cookie") || ""),
    "logout deletes the persistent cookie",
  );
  ok(
    (await request("/api/auth/session", short.cookie)).status === 401,
    "logged-out cookie is immediately rejected",
  );
  ok(
    (await request("/api/auth/session", remembered.cookie)).status === 200,
    "logging out one session preserves another browser session",
  );
  data(
    await client
      .from("owner_sessions")
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .eq("id", remembered.row.id)
      .select("id")
      .single(),
  );
  ok(
    (await request("/api/auth/session", remembered.cookie)).status === 401,
    "expired server session is rejected even with a stored cookie",
  );
  ok(
    (await request("/login", remembered.cookie)).status === 200,
    "expired cookie returns to the login form",
  );
  const signed = data(await upstream.auth.signInWithPassword({ email, password }));
  assert.ok(signed.session);
  const signOut = await upstream.auth.signOut({ scope: "global" });
  if (signOut.error) throw new Error("Could not revoke temporary upstream sessions.");
  ok(
    (await request("/api/auth/session", defaultLogin.cookie)).status === 401,
    "upstream Auth revocation still invalidates a remembered session",
  );

  stage = "HTTPS cookie";
  // The one server whose APP_URL is not its own address: an HTTPS APP_URL makes the cookie Secure.
  const httpsOrigin = "https://session-verification.invalid";
  secure = await startApp({ APP_URL: httpsOrigin });
  const overHttps = await http(new URL("/api/owner/login", secure.origin), {
    method: "POST",
    body: { email, password },
    headers: { Origin: httpsOrigin, "X-Real-IP": clientAddress() },
  });
  ok(
    overHttps.status === 200 &&
      /; Secure/i.test(overHttps.headers.get("set-cookie") || "") &&
      !/; Secure/i.test(remembered.setCookie),
    "cookie is Secure exactly when the app is served over HTTPS",
  );
  console.log(
    `Completed ${count()} checks. Browser restart and thirty elapsed days are not simulated.`,
  );
} catch (error) {
  reportFailure(stage, error);
} finally {
  await Promise.all([app?.stop(), secure?.stop()]);
  if (ownerId) await removeOwner(local, ownerId);
}
