import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, request as forward } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  checker,
  clientAddress,
  createOwner,
  http,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
} from "./helpers";

// The limits per network, which agents and the owner's browser can share an address for:
// 300 requests and 60 failed credentials a minute, and what sessions have of their own.
const local = localSupabase();
const { ok, count } = checker();
const owners: string[] = [];
let app: Awaited<ReturnType<typeof startApp>> | undefined;
let base = "",
  stage = "start local app";

// The app reaches Supabase through this, which counts the credentials it looks up.
let lookups = 0;
const target = new URL(process.env.SUPABASE_URL!);
const database = createServer((incoming, outgoing) => {
  if (/\/rpc\/resolve_(owner_session|agent_token)$/.test(incoming.url!)) lookups++;
  const upstream = forward(
    {
      host: target.hostname,
      port: target.port,
      method: incoming.method,
      path: incoming.url,
      headers: incoming.headers,
    },
    (answer) => {
      outgoing.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(outgoing);
    },
  );
  upstream.on("error", () => outgoing.destroy());
  incoming.pipe(upstream);
});
const lookedUp = async (work: Promise<unknown>) => {
  const before = lookups;
  await work;
  return lookups - before;
};

type Options = { credential?: string; body?: unknown; cookie?: string };
const request = (
  network: string,
  method: string,
  path: string,
  { credential, body, cookie }: Options = {},
) =>
  http(base + path, {
    method,
    credential,
    body,
    headers: { Origin: base, "X-Real-IP": network, ...(cookie ? { Cookie: cookie } : {}) },
  });
/** How often each status came back from this many requests, one after another. */
const statuses = async (times: number, send: (i: number) => ReturnType<typeof request>) => {
  const seen: Record<number, number> = {};
  for (let i = 0; i < times; i++) {
    const { status } = await send(i);
    seen[status] = (seen[status] ?? 0) + 1;
  }
  return seen;
};
/** Counts start over with the clock's minute; exact ones need the rest of one. */
const wholeWindow = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 20_000) await delay(left + 50);
};
const random = () => randomBytes(32).toString("base64url");
const fakeToken = () => `rla_${random()}`;
const fakeCookie = () => `relay_session=rlo_${random()}`;
const me = (network: string, credential = "") =>
  request(network, "GET", "/api/v1/me", { credential });
const health = (network: string, options?: Options) =>
  request(network, "GET", "/api/v1/health", options);

try {
  await new Promise<void>((resolve) => database.listen(0, "127.0.0.1", resolve));
  app = await startApp({
    SUPABASE_URL: `http://127.0.0.1:${(database.address() as AddressInfo).port}`,
  });
  base = app.origin;
  const owner = await createOwner(local, "network");
  owners.push(owner.id);
  const signIn = async () => {
    const response = await request(clientAddress(), "POST", "/api/owner/login", {
      body: { email: owner.email, password: owner.password },
    });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie")!.split(";", 1)[0];
  };
  const [session, unused, ended] = [await signIn(), await signIn(), await signIn()];
  const own = (network: string, method: string, path: string, body?: unknown) =>
    request(network, method, path, { credential: session, body });
  const away = clientAddress();
  const agent = (
    await own(away, "POST", "/api/owner/agents", { handle: `n${run}`, display_name: "Noisy" })
  ).payload.data.id as string;
  const issue = async (label: string) =>
    (await own(away, "POST", `/api/owner/agents/${agent}/tokens`, { label })).payload.data as {
      id: string;
      token: string;
    };
  const tokens = [await issue("a"), await issue("b"), await issue("c")];

  stage = "agents and anonymous callers";
  await wholeWindow();
  const [busy, guessing] = [clientAddress(), clientAddress()];
  // Each token may make 120 of them.
  const traffic = await statuses(330, (i) => me(busy, tokens[i % 3].token));
  assert.deepEqual(traffic, { 200: 300, 429: 30 });
  const guesses = await statuses(330, () => me(guessing, fakeToken()));
  assert.deepEqual(guesses, { 401: 60, 429: 270 });
  const visitors = await statuses(310, () => health(away.replace(/1$/, "77")));
  ok(
    visitors[200] === 300 && visitors[429] === 10,
    "keep 300 requests and 60 failed credentials a minute from one network",
  );
  ok(
    (await me(guessing, tokens[0].token)).status === 429 && (await health(busy)).status === 429,
    "together",
  );

  stage = "the owner on the agents' network";
  for (const [network, name] of [
    [busy, "requests"],
    [guessing, "failed credentials"],
  ]) {
    ok(
      (await own(network, "GET", "/api/owner/agents")).status === 200 &&
        (await own(network, "POST", `/api/owner/tokens/${tokens.pop()!.id}/revoke`)).status === 200,
      `with its ${name} used up, the owner still lists agents and revokes a token`,
    );
  }
  ok(
    (await request(busy, "GET", "/api/owner/agents", { credential: unused })).status === 200,
    "also in a session the server has not seen before",
  );
  ok(
    (await request(busy, "GET", "/api/v1/me", { credential: tokens[0].token, cookie: session }))
      .status === 429,
    "but a token gains nothing from a session's cookie",
  );

  stage = "cookies that are no session";
  await wholeWindow();
  const [full, failing, quiet, open] = [1, 2, 3, 4].map(() => clientAddress());
  await statuses(310, () => health(full));
  const past = await statuses(100, () => me(full, fakeCookie()));
  assert.deepEqual(past, { 401: 30, 429: 70 });
  ok(true, "get 30 requests a minute past a network's 300: 330, 1.1 times as many");
  const invalid = await lookedUp(statuses(100, () => me(failing, fakeToken())));
  const added = await lookedUp(statuses(100, () => me(failing, fakeCookie())));
  assert.deepEqual([invalid, added], [60, 30]);
  ok(true, "and 30 lookups past its 60 failed credentials: 90, 1.5 times as many");
  const alone = await statuses(100, () => me(quiet, fakeCookie()));
  assert.deepEqual(alone, { 401: 60, 429: 40 });
  ok(
    (await me(quiet, tokens[0].token)).status === 429,
    "alone they count as failed credentials like before, also for the agents",
  );
  const fake = fakeCookie();
  const publicly = await statuses(340, () => health(open, { cookie: fake }));
  assert.deepEqual(publicly, { 200: 300, 429: 40 });
  ok(true, "and where nothing is looked up they gain nothing");
  const burst = await Promise.all(
    Array.from({ length: 60 }, () => me(full, fakeCookie()).then((r) => r.status)),
  );
  ok(
    burst.every((status) => status === 429),
    "a used up allowance does not come back within the minute",
  );
  ok(
    (await own(full, "GET", "/api/owner/agents")).status === 200 &&
      (await own(failing, "GET", "/api/owner/agents")).status === 200,
    "and none of it stops a session the server knows",
  );

  stage = "many at once";
  await wholeWindow();
  const crowded = clientAddress();
  await statuses(310, () => health(crowded));
  const rush = Promise.all(Array.from({ length: 150 }, () => me(crowded, fakeCookie())));
  ok((await lookedUp(rush)) === 30, "sending them all at once gets no more of them through");

  stage = "a session that ended";
  assert.equal(
    (await request(away, "POST", "/api/auth/logout", { credential: ended })).status,
    200,
  );
  await wholeWindow();
  const last = clientAddress();
  await statuses(310, () => health(last));
  const after = await statuses(60, () => me(last, ended));
  // The server still takes it for one until its first lookup.
  assert.deepEqual(after, { 401: 31, 429: 29 });
  ok(true, "is worth no more than a made-up one");

  stage = "a session's own limit";
  const heavy = clientAddress();
  const calls = await statuses(310, () => health(heavy, { cookie: session }));
  ok(
    calls[200] === 300 && calls[429] === 10 && (await health(heavy)).status === 200,
    "sessions get 300 requests a minute from one network, apart from everyone else's",
  );
  const revoked = await own(busy, "POST", "/api/owner/account/revoke-all", {
    current_password: owner.password,
  });
  ok(
    revoked.status === 200 && (await me(clientAddress(), tokens[0].token)).status === 401,
    "the owner revokes everything from the agents' network",
  );
  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await app?.stop();
  database.closeAllConnections();
  database.close();
  for (const id of owners) await removeOwner(local, id);
}
