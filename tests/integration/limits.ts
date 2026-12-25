import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  checker,
  clientAddress,
  countAttempts,
  createOwner,
  data,
  http,
  limitKey,
  localSql,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
  strongPassword,
} from "./helpers";
import { networkPrefix } from "../../src/lib/network";

// Sign-in from networks the owner already used, and the caps on notes, tokens and requests.
const local = localSupabase();
const { client } = local;
const { ok, count } = checker();
const owners: string[] = [];
const noteLimit = 2110;
let app: Awaited<ReturnType<typeof startApp>> | undefined, small: typeof app;
let base = "",
  stage = "start local app";

const request = (
  method: string,
  path: string,
  { credential, body, network }: { credential?: string; body?: unknown; network?: string } = {},
) =>
  http(base + path, {
    method,
    credential,
    body,
    headers: { Origin: base, ...(network ? { "X-Real-IP": network } : {}) },
  });
const cookieOf = (response: Awaited<ReturnType<typeof http>>) =>
  response.headers.get("set-cookie")!.split(";", 1)[0];
/** What a caller can compare between two answers, without what differs on every request. */
const visible = (r: Awaited<ReturnType<typeof http>>) => ({
  status: r.status,
  headers: [...r.headers].filter(([name]) => !["date", "x-request-id"].includes(name)),
  body: r.text.replace(/"request_id":"[^"]+"/, ""),
});

try {
  app = await startApp({ OWNER_NOTE_LIMIT: String(noteLimit), AGENT_TOKEN_LIMIT: "3" });
  base = app.origin;

  stage = "known networks";
  const victim = await createOwner(local, "networks");
  owners.push(victim.id);
  let { password } = victim;
  const login = (network: string, email = victim.email, secret = password) =>
    request("POST", "/api/owner/login", { body: { email, password: secret }, network });
  const reset = (network: string, email = victim.email) =>
    request("POST", "/api/owner/password-reset", { body: { email }, network });
  const exhaust = async () => {
    await countAttempts(local, `login:email:${victim.email}`, 100);
    await countAttempts(local, `reset:email:${victim.email}`, 20);
  };
  const clearCeilings = async () =>
    data(
      await client
        .from("rate_limits")
        .delete()
        .in("key", [
          limitKey(`login:email:${victim.email}`),
          limitKey(`reset:email:${victim.email}`),
        ])
        .select("key"),
    );
  const [home, elsewhere] = [clientAddress(), clientAddress()];
  assert.equal((await login(home)).status, 200);
  await exhaust();
  ok(
    (await login(elsewhere)).status === 429 && (await reset(elsewhere)).status === 429,
    "with the ceiling used up, sign-in and reset are refused from a new network",
  );
  const signedIn = await login(home.replace(/1$/, "2"));
  ok(
    signedIn.status === 200 && (await reset(home)).status === 202,
    "the owner still signs in and resets from a network they signed in from",
  );
  ok(
    (await login(home, `absent-${run}@example.com`)).status === 401,
    "a known network counts for its own account only",
  );
  await countAttempts(local, `login:email-network:${victim.email}:${networkPrefix(home)}`, 8);
  const strict = await login(home);
  ok(strict.status === 429, "attempts from a known network keep their own strict limit");

  stage = "known networks stay secret";
  await clearCeilings();
  const [known, unknown, absent] = [
    await reset(home),
    await reset(clientAddress()),
    await reset(clientAddress(), `absent-${run}@example.com`),
  ];
  assert.deepEqual(visible(known), visible(unknown));
  assert.deepEqual(visible(known), visible(absent));
  const second = clientAddress();
  assert.equal((await login(second)).status, 200);
  const [wrongKnown, wrongUnknown, wrongAbsent] = [
    await login(second, victim.email, "wrong password"),
    await login(clientAddress(), victim.email, "wrong password"),
    await login(clientAddress(), `absent-${run}@example.com`, "wrong password"),
  ];
  assert.deepEqual(visible(wrongKnown), visible(wrongUnknown));
  assert.deepEqual(visible(wrongKnown), visible(wrongAbsent));
  ok(true, "answers are the same for known and unknown networks and for unknown emails");
  const direct = await client.from("owner_known_networks").select("network_hash");
  ok(direct.error, "the app cannot read the table directly");

  stage = "known networks after a new password";
  const cookie = cookieOf(signedIn);
  let next = strongPassword();
  const changed = await request("POST", "/api/owner/password", {
    credential: cookie,
    body: { current_password: password, new_password: next },
  });
  assert.equal(changed.status, 200);
  password = next;
  await exhaust();
  ok(
    (await login(second)).status === 429,
    "changing the password forgets the account's known networks",
  );
  await clearCeilings();
  const third = clientAddress();
  assert.equal((await login(third)).status, 200);
  const recovery = data(
    await client.auth.admin.generateLink({ type: "recovery", email: victim.email }),
  );
  next = strongPassword();
  const confirmed = await request("POST", "/api/owner/password-reset/confirm", {
    body: { password: next, token_hash: recovery.properties!.hashed_token },
  });
  assert.equal(confirmed.status, 200);
  password = next;
  await exhaust();
  ok(
    (await login(third)).status === 429 && (await reset(third)).status === 429,
    "resetting the password forgets them too",
  );

  stage = "known network limits";
  const session = data(
    await local.connect().auth.signInWithPassword({ email: victim.email, password }),
  ).session!;
  const sessionId = JSON.parse(
    Buffer.from(session.access_token.split(".")[1], "base64url").toString(),
  ).session_id as string;
  const hashes = Array.from({ length: 21 }, () => randomBytes(32).toString("hex"));
  const remember = async (hash: string, id = sessionId) =>
    assert.ok(
      !(
        await client.rpc("remember_owner_network", {
          p_owner_id: victim.id,
          p_session_id: id,
          p_hash: hash,
        })
      ).error,
    );
  const isKnown = async (hash: string) =>
    (await client.rpc("owner_network_known", { p_hash: hash })).data as boolean;
  for (const hash of hashes) await remember(hash);
  const kept = await Promise.all(hashes.map(isKnown));
  ok(!kept[0] && kept.slice(1).every(Boolean), "the 20 most recent networks are kept");
  await remember(hashes[1]);
  await remember(hashes[0]);
  ok(
    (await isKnown(hashes[1])) && !(await isKnown(hashes[2])),
    "signing in again renews a network",
  );
  const stray = randomBytes(32).toString("hex");
  await remember(stray, randomUUID());
  ok(!(await isKnown(stray)), "a sign-in whose session has ended is not remembered");
  localSql(
    `update public.owner_known_networks set signed_in_at = now() - interval '91 days' where network_hash = '${hashes[1]}'`,
  );
  ok(!(await isKnown(hashes[1])), "a network expires 90 days after the last sign-in");
  const purged = data(await client.rpc("purge_expired", { p_limit: 1000 }))[0];
  ok(
    purged.known_networks === 1 && (await isKnown(hashes[0])),
    "the cleanup deletes expired networks only",
  );
  const { error } = await client.auth.admin.deleteUser(victim.id);
  ok(!error && !(await isKnown(hashes[0])), "deleting the account deletes its networks");

  stage = "to-do placement in a long list";
  const owner = await createOwner(local, "limits");
  owners.push(owner.id);
  const ownerCookie = cookieOf(await login(clientAddress(), owner.email, owner.password));
  const newAgent = async (letter: string) =>
    (
      await request("POST", "/api/owner/agents", {
        credential: ownerCookie,
        body: { handle: `${letter}${run}`, display_name: letter },
      })
    ).payload.data.id as string;
  const [first, other] = [await newAgent("l"), await newAgent("m")];
  const issue = (agent: string) =>
    request("POST", `/api/owner/agents/${agent}/tokens`, {
      credential: ownerCookie,
      body: { label: "Limits" },
    });
  const issued = (await issue(first)).payload.data;
  const listed = Array.from({ length: 2000 }, (_, i) => ({
    owner_id: owner.id,
    author_owner_id: owner.id,
    kind: "todo",
    title: `old ${i}`,
    position: i + 1,
  }));
  const rows = data(await client.from("notes").insert(listed.slice(0, 1000)).select("id"));
  rows.push(...data(await client.from("notes").insert(listed.slice(1000)).select("id")));
  const anchor = rows[1000].id as string;
  const places: unknown[] = ["top", undefined, "bottom", { after: anchor }, undefined];
  places.push({ before: anchor }, { after: anchor }, "top", { before: anchor }, "bottom");
  const batch = Array.from({ length: 100 }, (_, i) => ({
    title: `new ${i}`,
    position: places[i % places.length],
  }));
  const began = performance.now();
  const created = await request("POST", "/api/v1/todos", {
    credential: issued.token,
    body: batch,
  });
  const took = performance.now() - began;
  assert.equal(created.status, 201);
  // The same placement, one item at a time in a plain array.
  const expected = listed.map((item) => item.title);
  batch.forEach(({ title, position }, i) => {
    const next = position as "top" | "bottom" | { after?: string; before?: string } | undefined;
    const at =
      next === undefined
        ? expected.indexOf(`new ${i - 1}`) + 1
        : next === "top"
          ? 0
          : next === "bottom"
            ? expected.length
            : expected.indexOf("old 1000") + (next.after ? 1 : 0);
    expected.splice(at, 0, title);
  });
  const order: string[] = [];
  let cursor = "";
  do {
    const page = await request("GET", `/api/v1/todos?limit=200${cursor && `&cursor=${cursor}`}`, {
      credential: issued.token,
    });
    order.push(...page.payload.data.map((todo: { title: string }) => todo.title));
    cursor = page.payload.next_cursor ?? "";
  } while (cursor);
  assert.deepEqual(order, expected);
  ok(took < 3000, "100 to-dos are placed in a list of 2,000 in order, in under 3 seconds");
  const untouched = data(
    await client
      .from("notes")
      .select("position")
      .eq("owner_id", owner.id)
      .in("id", [rows[0].id, anchor, rows[1999].id])
      .order("position"),
  );
  assert.deepEqual(
    untouched.map((row) => row.position),
    [1, 1001, 2000],
  );
  ok(true, "placing them leaves the other to-dos as they were");
  const squeeze = Array.from({ length: 30 }, (_, i) => ({ title: `tight ${i}` }));
  await client
    .from("notes")
    .delete()
    .in("id", [rows[1].id, rows[2].id, ...created.payload.data.map((n: { id: string }) => n.id)]);
  data(await client.from("notes").update({ position: 1 }).eq("id", rows[0].id).select("id"));
  data(await client.from("notes").update({ position: 1.000001 }).eq("id", rows[3].id).select("id"));
  const tight = await request("POST", "/api/v1/todos", {
    credential: issued.token,
    body: [{ ...squeeze[0], position: { after: rows[0].id } }, ...squeeze.slice(1)],
  });
  assert.equal(tight.status, 201);
  const start = await request("GET", "/api/v1/todos?limit=33", { credential: issued.token });
  assert.deepEqual(
    start.payload.data.map((todo: { title: string }) => todo.title),
    ["old 0", ...squeeze.map((item) => item.title), "old 3", "old 4"],
  );
  ok(true, "a gap that is too narrow is widened first, and the order stays");

  stage = "note limit";
  const noteCount = 1998 + 30;
  const memos = (length: number, credential = issued.token) =>
    request("POST", "/api/v1/memos", {
      credential,
      body: Array.from({ length }, (_, i) => ({ body: `Memo ${i}` })),
    });
  const room = noteLimit - noteCount;
  const tooMany = await memos(room + 1);
  const noteTotal = async () =>
    (
      await client
        .from("notes")
        .select("id", { count: "exact", head: true })
        .eq("owner_id", owner.id)
    ).count;
  ok(
    tooMany.status === 409 &&
      tooMany.payload.error.code === "note_limit_reached" &&
      tooMany.payload.error.message.includes(`at most ${noteLimit} `) &&
      tooMany.payload.error.message.includes(`has ${noteCount}.`) &&
      (await noteTotal()) === noteCount,
    "a batch over the note limit is refused whole, with the limit and the count",
  );
  const half = Math.floor(room / 2) + 1;
  const racing = await Promise.all([memos(half), memos(half, ownerCookie)]);
  ok(
    racing
      .map((r) => r.status)
      .sort()
      .join() === "201,409" && (await noteTotal()) === noteCount + half,
    "two batches at once cannot pass the limit together",
  );
  const archived = racing.find((r) => r.status === 201)!.payload.data[0].id;
  await request("PATCH", `/api/v1/memos/${archived}`, {
    credential: issued.token,
    body: { archived: true },
  });
  ok(
    (await memos(room - half)).status === 201 && (await memos(1)).status === 409,
    "the limit covers every kind, and archived notes",
  );
  await request("DELETE", `/api/v1/memos/${archived}`, { credential: issued.token });
  ok((await memos(1)).status === 201, "deleting a note makes room");

  stage = "token limit";
  const together = await Promise.all(Array.from({ length: 4 }, () => issue(first)));
  const refused = together.filter((r) => r.status === 409);
  ok(
    refused.length === 2 &&
      refused.every(
        ({ payload: { error } }) =>
          error.code === "token_limit_reached" && /at most 3 .* has 3\./.test(error.message),
      ),
    "an agent cannot get more active tokens than the limit, also not at once",
  );
  ok((await issue(other)).status === 201, "each agent has its own token limit");
  const spare = together.find((r) => r.status === 201)!.payload.data;
  await request("POST", `/api/owner/tokens/${spare.id}/revoke`, { credential: ownerCookie });
  ok((await issue(first)).status === 201, "revoking a token makes room for another");
  ok((await issue(randomUUID())).status === 404, "an unknown agent gets no token");

  stage = "requests per account";
  const otherToken = (await issue(other)).payload.data;
  const setHits = async (name: string, hits: number) =>
    assert.equal(
      data(
        await client
          .from("rate_limits")
          .update({ hits, reset_at: new Date(Date.now() + 60_000).toISOString() })
          .eq("key", limitKey(name))
          .select("key"),
      ).length,
      1,
    );
  const me = (credential: string) => request("GET", "/api/v1/me", { credential });
  await setHits(`credential:${issued.id}`, 120);
  await setHits(`owner:${owner.id}`, 1198);
  for (let i = 0; i < 3; i++) assert.equal((await me(issued.token)).status, 429);
  ok(
    (await me(otherToken.token)).status === 200 && (await me(otherToken.token)).status === 200,
    "requests refused for one credential do not count for the account",
  );
  const full = await me(otherToken.token);
  ok(
    full.status === 429 &&
      Number(full.headers.get("retry-after")) > 0 &&
      (await me((await issue(other)).payload.data.token)).status === 429,
    "the 1201st request of the agents in a minute is refused, whichever token sends it",
  );
  await me(ownerCookie);
  await setHits(`owner-browser:${owner.id}`, 1199);
  const newCookie = cookieOf(await login(clientAddress(), owner.email, owner.password));
  ok(
    (await me(ownerCookie)).status === 200 &&
      (await me(newCookie)).status === 429 &&
      (await me(ownerCookie)).status === 429,
    "browser sessions have a limit of their own, all together",
  );
  await setHits(`owner:${owner.id}`, 0);
  ok((await me(otherToken.token)).status === 200, "which does not count for the agents");
  await setHits(`owner:${owner.id}`, 0);
  const upload = (
    await request("POST", "/api/v1/files/uploads", {
      credential: otherToken.token,
      body: { name: "a.txt", size: 5, content_type: "text/plain" },
    })
  ).payload.data;
  await setHits(`owner:${owner.id}`, 1200);
  const chunk = await fetch(upload.upload_url_template.replace("{index}", "0"), {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${otherToken.token}`,
      "Content-Type": "application/octet-stream",
    },
    body: "hello",
  });
  ok(chunk.status === 200, "chunk uploads are not part of it");

  stage = "an account whose agents never stop";
  const rescued = await createOwner(local, "rescued");
  owners.push(rescued.id);
  small = await startApp({ OWNER_REQUESTS_PER_MINUTE: "60" });
  const at = (
    method: string,
    path: string,
    credential: string,
    body?: unknown,
    network = clientAddress(),
  ) =>
    http(small!.origin + path, {
      method,
      credential,
      body,
      headers: { Origin: small!.origin, "X-Real-IP": network },
    });
  const signedInAs = cookieOf(
    await at("POST", "/api/owner/login", "", {
      email: rescued.email,
      password: rescued.password,
    }),
  );
  const noisy = (
    await at("POST", "/api/owner/agents", signedInAs, { handle: `n${run}`, display_name: "Noisy" })
  ).payload.data.id as string;
  const tokens: { id: string; token: string }[] = [];
  for (let i = 0; i < 10; i++)
    tokens.push(
      (await at("POST", `/api/owner/agents/${noisy}/tokens`, signedInAs, { label: `${i}` })).payload
        .data,
    );
  // Keeps asking until every token has been refused, so the budget is used up by real requests.
  const flood = () =>
    Promise.all(
      tokens.map(async ({ token }) => {
        const network = clientAddress();
        for (let i = 0; i < 100; i++)
          if ((await at("GET", "/api/v1/me", token, undefined, network)).status === 429)
            return true;
        return false;
      }),
    );
  const steps: [string, () => Promise<Awaited<ReturnType<typeof http>>>][] = [
    ["list agents", () => at("GET", "/api/owner/agents", signedInAs)],
    ["revoke a token", () => at("POST", `/api/owner/tokens/${tokens[0].id}/revoke`, signedInAs)],
    [
      "deactivate the agent",
      () => at("PATCH", `/api/owner/agents/${noisy}`, signedInAs, { active: false }),
    ],
    ["activate it", () => at("PATCH", `/api/owner/agents/${noisy}`, signedInAs, { active: true })],
    [
      "revoke everything",
      () =>
        at("POST", "/api/owner/account/revoke-all", signedInAs, {
          current_password: rescued.password,
        }),
    ],
    [
      "change the password",
      () =>
        at("POST", "/api/owner/password", signedInAs, {
          current_password: rescued.password,
          new_password: strongPassword(),
        }),
    ],
    ["sign out", () => at("POST", "/api/auth/logout", signedInAs)],
  ];
  ok((await flood()).every(Boolean), "ten tokens use up the agents' requests of the account");
  for (const [name, step] of steps)
    ok((await step()).status === 200, `the owner can still ${name}`);

  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await Promise.all([app?.stop(), small?.stop()]);
  for (const id of owners) await removeOwner(local, id);
}
