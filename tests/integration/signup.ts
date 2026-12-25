import assert from "node:assert/strict";
import { createServer } from "node:http";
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
  strongPassword,
} from "./helpers";

// Who may create an account or ask for a password reset: the bot check
// (Cloudflare Turnstile) and the ceiling on new accounts. Cloudflare is never
// contacted: a stub on this machine answers for its documented test keys.
const local = localSupabase();
const { client } = local;
const { ok, count } = checker();
const owners: string[] = [];
let stage = "start local app";

const keys = {
  site: "1x00000000000000000000AA",
  passes: "1x0000000000000000000000000000000AA",
  fails: "2x0000000000000000000000000000000AA",
  spent: "3x0000000000000000000000000000000AA",
};
/** A token names the form it was made for and, after an @, a site other than this one. */
const asked: { secret: string; response: string; remoteip?: string }[] = [];
let stub: "answer" | "error" | "garbage" | "hang" | "bad-secret" = "answer";
const siteverify = createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += part;
  const sent = JSON.parse(body);
  asked.push(sent);
  if (stub === "hang") return;
  const codes =
    stub === "error"
      ? ["internal-error"]
      : stub === "bad-secret"
        ? ["invalid-input-secret"]
        : sent.secret === keys.fails
          ? ["invalid-input-response"]
          : sent.secret === keys.spent
            ? ["timeout-or-duplicate"]
            : [];
  const [action, hostname = "127.0.0.1"] = sent.response.split("@");
  response.setHeader("Content-Type", "application/json");
  response.end(
    stub === "garbage"
      ? "<html>"
      : JSON.stringify({ success: !codes.length, "error-codes": codes, hostname, action }),
  );
});
await new Promise<void>((resolve) => siteverify.listen(0, "127.0.0.1", resolve));
const address = siteverify.address();
assert.ok(address && typeof address !== "string");
const verifyUrl = `http://127.0.0.1:${address.port}/siteverify`;
const withKeys = (secret: string, site = keys.site) => ({
  TURNSTILE_SITE_KEY: site,
  TURNSTILE_SECRET_KEY: secret,
  TURNSTILE_VERIFY_URL: verifyUrl,
});
const apps: Awaited<ReturnType<typeof startApp>>[] = [];
const start = async (overrides: Record<string, string>) => {
  const app = await startApp(overrides);
  apps.push(app);
  return app.origin;
};

type Sent = { email: string; token?: string; network?: string };
const post = (base: string, path: string, body: object, network = clientAddress()) =>
  http(base + path, {
    method: "POST",
    // Next.js adds the connection's own address as X-Forwarded-For when there is none.
    headers: { Origin: base, "X-Real-IP": network, "X-Forwarded-For": network },
    body,
  });
const signup = (base: string, { email, token, network }: Sent) =>
  post(
    base,
    "/api/owner/signup",
    { email, password: strongPassword(), captcha_token: token },
    network,
  );
const reset = (base: string, { email, token, network }: Sent) =>
  post(base, "/api/owner/password-reset", { email, captcha_token: token }, network);
/** What a caller can tell two answers apart by. */
const answer = (r: Awaited<ReturnType<typeof http>>) => ({
  status: r.status,
  headers: [...r.headers].filter(([name]) => !["date", "x-request-id"].includes(name)),
  body: { ...r.payload, error: { ...r.payload.error, request_id: "" } },
});
const account = async (email: string) => {
  const user = data(await client.auth.admin.listUsers({ perPage: 1000 })).users.find(
    (u) => u.email === email,
  );
  if (user && !owners.includes(user.id)) owners.push(user.id);
  return user;
};
const policy = (r: { headers: Headers }) => r.headers.get("content-security-policy") ?? "";

try {
  const [passes, fails, spent, off, half, onVercel] = await Promise.all([
    start(withKeys(keys.passes)),
    start(withKeys(keys.fails)),
    start(withKeys(keys.spent)),
    start({}),
    start(withKeys("")),
    start({ ...withKeys(keys.passes), VERCEL: "1" }),
  ]);
  const owner = await createOwner(local, "signup");
  owners.push(owner.id);
  const fresh = (name: string) => `${name}-${run}@example.com`;
  const both = [owner.email, fresh("absent")];

  stage = "bot check";
  /** Sends the same request for an existing and an unknown email, and returns their one answer. */
  const alike = async (send: typeof signup, base: string, token?: string) => {
    const [existing, absent] = await Promise.all(both.map((email) => send(base, { email, token })));
    assert.deepEqual(answer(existing), answer(absent));
    return existing;
  };
  for (const send of [signup, reset]) {
    const name = send === signup ? "sign-up" : "a password reset request";
    const missing = [await alike(send, passes), await alike(send, passes, "")];
    ok(
      missing.every((r) => r.status === 400 && r.payload.error.code === "captcha_required") &&
        !asked.length,
      `${name} without a token is refused, alike for every email and without asking Cloudflare`,
    );
    const long = await alike(send, passes, "x".repeat(2049));
    ok(
      long.payload.error.code === "captcha_failed" && !asked.length,
      `${name} with a token longer than any real one is refused without asking`,
    );
    const refused = [await alike(send, fails, "token"), await alike(send, spent, "token")];
    ok(
      refused.every((r) => r.status === 400 && r.payload.error.code === "captcha_failed") &&
        asked.splice(0).length === 4,
      `${name} with a failing or spent token is refused, alike for every email`,
    );
  }
  const elsewhere = [
    await alike(signup, passes, "password-reset"),
    await alike(reset, passes, "signup"),
    await alike(signup, passes, "signup@example.com"),
    await alike(reset, passes, "password-reset@example.com"),
  ];
  ok(
    elsewhere.every((r) => r.status === 400 && r.payload.error.code === "captcha_failed") &&
      asked.splice(0).length === 8,
    "a valid token of the other form or of another site is refused, alike for every email",
  );
  ok(!(await account(both[1])), "no refused sign-up created an account");

  const network = clientAddress();
  const created = await signup(passes, { email: fresh("human"), token: "signup", network });
  ok(
    created.status === 201 && (await account(fresh("human"))),
    "a valid token creates the account",
  );
  assert.deepEqual(asked.splice(0), [
    { secret: keys.passes, response: "signup", remoteip: network },
  ]);
  ok(true, "Cloudflare gets the secret, the token and the client's whole address, nothing else");
  await signup(passes, { email: fresh("human"), token: "signup", network: "not an address" });
  ok(!("remoteip" in asked.splice(0)[0]), "an address that is not one is left out");
  ok(
    (await reset(passes, { email: owner.email, token: "password-reset" })).status === 202,
    "a valid token lets a password reset request through",
  );
  asked.length = 0;
  const login = await post(passes, "/api/owner/login", {
    email: owner.email,
    password: owner.password,
  });
  const confirm = await post(passes, "/api/owner/password-reset/confirm", {
    password: strongPassword(),
    token_hash: "unknown",
  });
  ok(
    login.status === 200 && confirm.payload.error.code === "invalid_reset_token" && !asked.length,
    "signing in and choosing a new password need no token",
  );

  stage = "Cloudflare unavailable";
  for (const kind of ["error", "garbage", "bad-secret", "hang"] as const) {
    stub = kind;
    const [made, sent] = await Promise.all([
      alike(signup, passes, "token"),
      alike(reset, passes, "token"),
    ]);
    ok(
      [made, sent].every((r) => r.status === 503 && Number(r.headers.get("retry-after")) > 0),
      `both are refused when the check itself fails (${kind})`,
    );
  }
  stub = "answer";
  ok(!(await account(both[1])), "and no account is created");

  stage = "pages";
  const page = (base: string) => http(`${base}/login?mode=signup`);
  const [on, without, onlyOne] = await Promise.all([passes, off, half].map(page));
  ok(
    on.text.includes(keys.site) && !on.text.includes(keys.passes),
    "the sign-up page has the site key and not the secret",
  );
  const cloudflare = "https://challenges.cloudflare.com";
  ok(
    new RegExp(`script-src [^;]*'strict-dynamic' ${cloudflare};`).test(policy(on)) &&
      policy(on).includes(`; frame-src ${cloudflare};`) &&
      policy(on).split(cloudflare).length === 3,
    "its policy admits Cloudflare's script and frame, and nothing more",
  );
  ok(
    [without, onlyOne].every((r) => !policy(r).includes("cloudflare") && !r.text.includes("1x0")),
    "without both keys the pages know nothing of the check",
  );
  asked.length = 0;
  const plain = await signup(off, { email: fresh("plain") });
  await account(fresh("plain"));
  ok(plain.status === 201 && !asked.length, "without either, accounts are created as before");
  const incomplete = [
    await alike(signup, half),
    await alike(signup, half, "signup"),
    await alike(reset, half),
    await alike(reset, onVercel, "password-reset"),
    await alike(signup, onVercel, "signup"),
  ];
  ok(
    incomplete.every((r) => r.status === 503 && Number(r.headers.get("retry-after")) > 0) &&
      !asked.length &&
      !(await account(both[1])),
    "with only one, or with a test address on Vercel, both forms are refused",
  );
  ok(
    (await post(half, "/api/owner/login", { email: owner.email, password: owner.password }))
      .status === 200,
    "while signing in goes on",
  );

  stage = "ceiling";
  const recent = Number(data(await client.rpc("recent_signups")));
  const full = await start({ SIGNUP_HOURLY_LIMIT: String(recent + 1) });
  ok(
    (await signup(full, { email: fresh("last") })).status === 201 && (await account(fresh("last"))),
    "the last account under the hourly ceiling is created",
  );
  const [turnedAway, known] = [
    await signup(full, { email: fresh("late") }),
    await signup(full, { email: owner.email }),
  ];
  assert.deepEqual(answer(turnedAway), answer(known));
  ok(
    turnedAway.status === 429 &&
      turnedAway.payload.error.code === "rate_limited" &&
      Number(turnedAway.headers.get("retry-after")) > 0 &&
      !(await account(fresh("late"))),
    "the next is refused, alike for every email and from any network",
  );
  ok(
    (await post(full, "/api/owner/login", { email: owner.email, password: owner.password }))
      .status === 200 && (await reset(full, { email: owner.email })).status === 202,
    "signing in and password resets go on",
  );
  console.log(`Completed ${count()} checks. Cloudflare itself was not contacted.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await Promise.all(apps.map((app) => app.stop()));
  siteverify.closeAllConnections();
  siteverify.close();
  for (const id of owners) await removeOwner(local, id);
}
