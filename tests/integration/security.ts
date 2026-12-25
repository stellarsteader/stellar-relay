import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, request as forward } from "node:http";
import type { AddressInfo } from "node:net";
import {
  checker,
  clientAddress,
  createOwner,
  countAttempts,
  data,
  http,
  limitKey,
  localSupabase,
  removeOwner,
  reportFailure,
  root,
  run,
  startApp,
  storedObjects,
  strongPassword,
} from "./helpers";
import { networkPrefix } from "../../src/lib/network";

// Sign-in limits per network, share links tied to their credential, the daily cleanup, and what anonymous answers reveal.
const local = localSupabase();
const { client, storage } = local;
const { ok, count } = checker();
const storageLimit = 400;
const cronSecret = randomBytes(24).toString("hex");
const cron = { path: "/api/cron/cleanup", credential: cronSecret };
const bytes = Buffer.from("cleanup fixture bytes");
const owners: string[] = [],
  files: string[] = [];
let app: Awaited<ReturnType<typeof startApp>> | undefined,
  shortSecretApp: typeof app,
  brokenStorageApp: typeof app;
let base = "",
  stage = "start local app";

const proxy = createServer((incoming, outgoing) => {
  if (incoming.method === "DELETE" && incoming.url!.startsWith("/storage/"))
    return void outgoing.writeHead(503).end();
  const { method, headers } = incoming;
  const upstream = forward(
    new URL(incoming.url!, process.env.SUPABASE_URL),
    { method, headers },
    (answer) => {
      outgoing.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(outgoing);
    },
  );
  upstream.on("error", () => outgoing.destroy());
  incoming.pipe(upstream);
});

type Options = { credential?: string; body?: unknown; network?: string; origin?: string };
const request = (
  method: string,
  path: string,
  { credential, body, network, origin = base }: Options = {},
) =>
  http(origin + path, {
    method,
    credential,
    body,
    headers: { Origin: base, ...(network ? { "X-Real-IP": network } : {}) },
  });
async function call(method: string, path: string, credential: string, body?: unknown) {
  const response = await request(method, path, { credential, body });
  assert.ok(
    response.status < 300,
    `${method} ${path.replace(/[0-9a-f-]{36}/g, "ID")} answered ${response.status}.`,
  );
  return response.payload.data;
}
const consume = (name: string, times: number) => countAttempts(local, name, times);
/** Everything an anonymous caller can compare between two answers, without what differs on every request. */
/** What tells two answers apart. Retry-After counts down, so a second may pass between them. */
const visible = (r: Awaited<ReturnType<typeof http>>) => ({
  status: r.status,
  headers: [...r.headers]
    .filter(([name]) => !["date", "x-request-id"].includes(name))
    .map(([name, value]) => (name === "retry-after" ? [name, Number(value) > 0] : [name, value])),
  body: r.text.replace(/"request_id":"[^"]+"/, ""),
});
async function upload(token: string, recipient?: string, complete = true) {
  const file = await call("POST", "/api/v1/files/uploads", token, {
    recipient,
    name: "fixture.txt",
    size: bytes.length,
    content_type: "text/plain",
  });
  files.push(file.id);
  const chunk = await fetch(file.upload_url_template.replace("{index}", "0"), {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: bytes,
  });
  assert.equal(chunk.status, 200);
  if (complete) await call("POST", `/api/v1/files/${file.id}/complete`, token);
  return file.id as string;
}
const expire = async (ids: string[], minutes: number) =>
  data(
    await client
      .from("files")
      .update({ expires_at: new Date(Date.now() - minutes * 60_000).toISOString() })
      .in("id", ids)
      .select("id"),
  );

try {
  app = await startApp({
    CRON_SECRET: cronSecret,
    OWNER_STORAGE_LIMIT_BYTES: String(storageLimit),
  });
  base = app.origin;
  const owner = await createOwner(local, "security");
  owners.push(owner.id);
  const login = (network: string, email = owner.email, password = owner.password) =>
    request("POST", "/api/owner/login", { body: { email, password }, network });

  stage = "sign-in limits";
  const [here, there, third, fourth] = [
    clientAddress(),
    clientAddress(),
    clientAddress(),
    clientAddress(),
  ];
  // Four real attempts (the network's own limit is five a minute), and six more counted directly.
  for (let i = 0; i < 4; i++)
    assert.equal((await login(here, owner.email, "wrong password")).status, 401);
  await consume(`login:email-network:${owner.email}:${networkPrefix(here)}`, 6);
  const blocked = await login(here);
  ok(
    blocked.status === 429 && blocked.headers.has("retry-after"),
    "the eleventh attempt on an email from one network is refused",
  );
  const signedIn = await login(there);
  ok(signedIn.status === 200, "the owner still signs in from another network");
  // So far 5 attempts got past the first limit; the refused one does not count.
  await consume(`login:email:${owner.email}`, 94);
  ok(
    (await login(third)).status === 200,
    "the 100th attempt from all networks together is accepted",
  );
  const capped = await login(fourth);
  ok(capped.status === 429, "the 101st is refused from any network");
  const overall = clientAddress();
  for (let i = 0; i < 5; i++) await login(overall, `other-${i}-${run}@example.com`);
  const byNetwork = await login(overall, `other-${run}@example.com`);
  const roaming = clientAddress().replace(/1$/, "");
  const roam = (i: number, network: string) =>
    login(network, `roaming-${i}-${run}@example.com`, "wrong password");
  for (let i = 1; i <= 5; i++) assert.equal((await roam(i, `${roaming}${i}`)).status, 401);
  ok(
    (await roam(6, `${roaming}6`)).status === 429 &&
      (await roam(6, clientAddress())).status === 401,
    "addresses in one /64 share a limit; another /64 has its own",
  );
  const refusal = ({ error }: any) => [error.code, error.message];
  ok(
    byNetwork.status === 429 &&
      [blocked, capped].every(
        (r) => JSON.stringify(refusal(r.payload)) === JSON.stringify(refusal(byNetwork.payload)),
      ),
    "every limit is refused with the same answer",
  );
  const reset = (network: string) =>
    request("POST", "/api/owner/password-reset", {
      body: { email: `reset-${run}@example.com` },
      network,
    });
  for (let i = 0; i < 4; i++) assert.equal((await reset(here)).status, 202);
  await consume(`reset:email-network:reset-${run}@example.com:${networkPrefix(here)}`, 1);
  ok(
    (await reset(here)).status === 429 && (await reset(there)).status === 202,
    "password resets are limited per email and network",
  );
  await consume(`reset:email:reset-${run}@example.com`, 14);
  ok(
    (await reset(third)).status === 202 && (await reset(fourth)).status === 429,
    "the 21st reset for an email is refused from any network",
  );

  stage = "anonymous answers";
  const cookie = signedIn.headers.get("set-cookie")!.split(";", 1)[0];
  const fresh = `fresh-${run}@example.com`;
  const signup = (email: string) =>
    request("POST", "/api/owner/signup", {
      body: { email, password: strongPassword() },
      network: clientAddress(),
    });
  const [created, existing] = [await signup(fresh), await signup(owner.email)];
  const createdUser = data(await client.auth.admin.listUsers({ perPage: 1000 })).users.find(
    (user) => user.email === fresh,
  );
  if (createdUser) owners.push(createdUser.id);
  ok(createdUser && created.status === 201, "a new account is created");
  assert.deepEqual(visible(created), visible(existing));
  assert.deepEqual(
    visible(await login(clientAddress(), fresh, "wrong password")),
    visible(await login(clientAddress(), `absent-${run}@example.com`, "wrong password")),
  );
  ok(true, "sign-up and failed sign-in answer the same for existing and unknown emails");
  // Within the provider's resend interval: it refuses to email the unverified address again.
  const [repeated, repeatedExisting] = [await signup(fresh), await signup(owner.email)];
  for (const answer of [repeated, repeatedExisting])
    assert.deepEqual(visible(answer), visible(created));
  const again = await local.connect().auth.signUp({ email: fresh, password: strongPassword() });
  ok(
    again.error?.code === "over_email_send_rate_limit",
    "repeated sign-ups answer the same while the provider throttles the unverified address",
  );
  const limited = async (email: string) => {
    await consume(`signup:email:${email}`, 5 - 2);
    return visible(await signup(email));
  };
  const [limitedFresh, limitedExisting] = [await limited(fresh), await limited(owner.email)];
  assert.deepEqual(limitedFresh, limitedExisting);
  ok(
    limitedFresh.status === 429,
    "Relay's own sign-up limit counts existing and unverified addresses alike",
  );
  const untimed = [
    created,
    existing,
    signedIn,
    blocked,
    await reset(clientAddress()),
    await request("GET", "/api/v1/health"),
    await request("GET", "/api/nothing"),
  ];
  ok(
    untimed.every((r) => !r.headers.has("server-timing")),
    "public answers carry no Server-Timing",
  );
  const unadmitted = [
    await request("GET", "/api/v1/me"),
    await request("GET", "/api/v1/me", { credential: `rla_${"A".repeat(43)}` }),
    await request("GET", "/api/v1/me", { credential: "malformed" }),
    await request("GET", "/api/owner/agents", {
      credential: `relay_session=rlo_${"A".repeat(43)}`,
    }),
    await request("GET", "/api/v1/shared"),
  ];
  const noShare = await request("GET", "/api/v1/shared", {
    credential: `Share rls_${"A".repeat(43)}`,
  });
  ok(
    unadmitted.every((r) => r.status === 401 && !r.headers.has("server-timing")) &&
      noShare.status === 404 &&
      !noShare.headers.has("server-timing"),
    "a missing, malformed or unknown credential gets no Server-Timing",
  );
  const [admitted, failed] = [
    await request("GET", "/api/v1/me", { credential: cookie }),
    await request("GET", `/api/v1/deliveries/${randomUUID()}`, { credential: cookie }),
  ];
  ok(
    admitted.headers.has("server-timing") &&
      failed.status === 404 &&
      failed.headers.has("server-timing"),
    "an accepted credential gets Server-Timing, also when the call fails",
  );

  stage = "links and credentials";
  const agent = async (letter: string) => {
    const { id } = await call("POST", "/api/owner/agents", cookie, {
      handle: `${letter}${run}`,
      display_name: letter,
    });
    const token = async () =>
      call("POST", `/api/owner/agents/${id}/tokens`, cookie, { label: "Security" }) as Promise<{
        id: string;
        token: string;
      }>;
    return { id: id as string, handle: `${letter}${run}`, token, first: await token() };
  };
  const [maker, other] = [await agent("a"), await agent("b")];
  const sentFile = await upload(maker.first.token, other.handle);
  const delivery = await call("POST", "/api/v1/deliveries", maker.first.token, {
    recipient: other.handle,
    body: "Shared",
    file_ids: [sentFile],
  });
  const share = async (credential: string, target: object = { delivery_id: delivery.id }) => {
    const made = await call("POST", "/api/v1/shares", credential, target);
    return { id: made.id as string, credential: `Share ${made.share_token}` };
  };
  const second = await maker.token();
  const [link, fileLink, secondLink, ownerLink, otherLink] = [
    await share(maker.first.token),
    await share(maker.first.token, { file_id: sentFile }),
    await share(second.token),
    await share(cookie),
    await share(other.first.token),
  ];
  const works = async (link: { credential: string }) => {
    const [read, file] = [
      await request("GET", "/api/v1/shared", { credential: link.credential }),
      await request("GET", `/api/v1/shared/files/${sentFile}/content`, {
        credential: link.credential,
      }),
    ];
    return read.status === 200 && file.status === 200 && file.bytes.equals(bytes);
  };
  const unknownLink = `Share rls_${"A".repeat(43)}`;
  const listed = async (id: string) =>
    (await call("GET", "/api/v1/shares?limit=100", cookie)).find(
      (s: { id: string }) => s.id === id,
    );
  ok(
    (await request("GET", "/api/v1/me", { credential: maker.first.token })).headers.has(
      "server-timing",
    ) &&
      (await request("GET", "/api/v1/shared", { credential: link.credential })).headers.has(
        "server-timing",
      ),
    "tokens and links that are accepted get Server-Timing",
  );
  ok(
    (await works(link)) &&
      (await works(fileLink)) &&
      (await works(secondLink)) &&
      (await listed(link.id)).suspended === false,
    "an agent's links work",
  );

  const sharing = (can_share: boolean) =>
    call("PATCH", `/api/owner/agents/${maker.id}`, cookie, { can_share });
  const shareFor = (credential: string, seconds?: number) =>
    request("POST", "/api/v1/shares", {
      credential,
      body: { delivery_id: delivery.id, expires_in_seconds: seconds },
    });
  const week = 7 * 86400;
  const [tooLong, sevenDays, ownerMonth, byDefault] = [
    await shareFor(maker.first.token, week + 1),
    await shareFor(maker.first.token, week),
    await shareFor(cookie, 30 * 86400),
    await shareFor(maker.first.token),
  ];
  ok(
    tooLong.status === 400 &&
      tooLong.payload.error.fields[0].field === "expires_in_seconds" &&
      tooLong.payload.error.fields[0].message.includes(String(week)) &&
      sevenDays.status === 201 &&
      ownerMonth.status === 201 &&
      Date.parse(byDefault.payload.data.expires_at) <= Date.now() + week * 1000,
    "an agent's link lasts at most 7 days, the owner's 30",
  );
  const madeActive = (await call("GET", "/api/owner/agents", cookie)).every(
    (a: { can_share: boolean }) => a.can_share,
  );
  const off = await sharing(false);
  const withoutSharing = await shareFor(maker.first.token);
  ok(
    madeActive &&
      off.can_share === false &&
      off.active === true &&
      withoutSharing.status === 403 &&
      withoutSharing.payload.error.code === "sharing_disabled" &&
      (await shareFor(other.first.token)).status === 201 &&
      (await shareFor(cookie)).status === 201,
    "sharing is on for a new agent, and the owner turns it off for one agent",
  );
  ok(
    (await works(link)) &&
      (await call("GET", "/api/v1/shares", maker.first.token)).length >= 4 &&
      (
        await request("POST", `/api/v1/shares/${sevenDays.payload.data.id}/revoke`, {
          credential: maker.first.token,
        })
      ).status === 200,
    "its links keep working, and it can still list and revoke them",
  );
  const lateLink = await client.from("shares").insert({
    owner_id: owner.id,
    creator_agent_id: maker.id,
    delivery_id: delivery.id,
    token_hash: "f".repeat(64),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  ok(lateLink.error?.code === "RL403", "a link that was in progress is refused by the database");
  ok(
    (await request("PATCH", `/api/owner/agents/${maker.id}`, { credential: cookie, body: {} }))
      .status === 400,
    "a change to an agent needs something to change",
  );
  await sharing(true);
  ok((await shareFor(maker.first.token)).status === 201, "turning it on allows links again");
  await call("PATCH", `/api/owner/agents/${maker.id}`, cookie, { active: false });
  for (const { credential } of [link, fileLink])
    for (const path of ["/api/v1/shared", `/api/v1/shared/files/${sentFile}/content`])
      assert.deepEqual(
        visible({ ...(await request("GET", path, { credential })), headers: new Headers() }),
        visible({
          ...(await request("GET", path, { credential: unknownLink })),
          headers: new Headers(),
        }),
      );
  ok(
    (await request("GET", "/api/v1/shared", { credential: link.credential })).status === 404,
    "links of a deactivated agent answer like unknown ones",
  );
  ok(
    (await listed(link.id)).suspended &&
      !(await listed(ownerLink.id)).suspended &&
      !(await listed(otherLink.id)).suspended,
    "the list marks only that agent's links as suspended",
  );
  ok(
    (await works(ownerLink)) && (await works(otherLink)),
    "links of the owner and of other agents keep working",
  );
  await call("PATCH", `/api/owner/agents/${maker.id}`, cookie, { active: true });
  ok(
    (await works(link)) && !(await listed(link.id)).suspended,
    "reactivating the agent restores its links",
  );
  await call("POST", `/api/owner/tokens/${maker.first.id}/revoke`, cookie);
  const revoked = await request("GET", "/api/v1/shared", { credential: link.credential });
  ok(
    revoked.status === 410 && !(await works(fileLink)) && (await listed(link.id)).revoked_at,
    "revoking a token revokes the links made with it",
  );
  ok(
    (await works(secondLink)) && (await works(ownerLink)) && (await works(otherLink)),
    "links made with another token, by the owner or by another agent stay",
  );
  await call("PATCH", `/api/owner/agents/${maker.id}`, cookie, { active: false });
  await call("PATCH", `/api/owner/agents/${maker.id}`, cookie, { active: true });
  await maker.token();
  ok(
    !(await works(link)) && (await works(secondLink)),
    "neither reactivating the agent nor a new token brings them back",
  );
  const late = await client.from("shares").insert({
    owner_id: owner.id,
    creator_agent_id: maker.id,
    created_by_token_id: maker.first.id,
    delivery_id: delivery.id,
    token_hash: randomBytes(32).toString("hex"),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  ok(
    late.error?.code === "RL401",
    "the database refuses a link from a token that was revoked in the meantime",
  );

  stage = "chunk limit";
  // An owner of its own, so the later storage checks keep their totals.
  const sender = await createOwner(local, "chunks");
  owners.push(sender.id);
  const senderCookie = (await login(clientAddress(), sender.email, sender.password)).headers
    .get("set-cookie")!
    .split(";", 1)[0];
  const { id: senderAgent } = await call("POST", "/api/owner/agents", senderCookie, {
    handle: `c${run}`,
    display_name: "c",
  });
  const uploader: { id: string; token: string } = await call(
    "POST",
    `/api/owner/agents/${senderAgent}/tokens`,
    senderCookie,
    { label: "Chunks" },
  );
  const large = await call("POST", "/api/v1/files/uploads", uploader.token, {
    name: "chunks.txt",
    size: bytes.length,
  });
  files.push(large.id);
  const chunkNetwork = clientAddress();
  const putChunk = () =>
    fetch(large.upload_url_template.replace("{index}", "0"), {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${uploader.token}`,
        "Content-Type": "application/octet-stream",
        "X-Real-IP": chunkNetwork,
      },
      body: bytes,
    });
  for (let i = 0; i < 125; i++) assert.equal((await putChunk()).status, 200);
  const whoami = () => request("GET", "/api/v1/me", { credential: uploader.token });
  ok((await whoami()).status === 200, "125 chunk uploads leave the credential's other calls alone");
  const nearlyFull = data(
    await client
      .from("rate_limits")
      .update({ hits: 599, reset_at: new Date(Date.now() + 60_000).toISOString() })
      .eq("key", limitKey(`credential:${uploader.id}:putUploadChunk`))
      .select("key"),
  );
  assert.equal(nearlyFull.length, 1);
  const lastChunk = await putChunk(),
    refusedChunk = await putChunk();
  ok(
    lastChunk.status === 200 &&
      refusedChunk.status === 429 &&
      Number(refusedChunk.headers.get("retry-after")) > 0,
    "the 601st chunk upload in a minute is refused with Retry-After",
  );
  ok(
    (await whoami()).status === 200 &&
      (await request("POST", `/api/v1/files/${large.id}/complete`, { credential: uploader.token }))
        .status === 200,
    "with the chunk limit reached, the upload can still be completed",
  );

  stage = "note attachments";
  const [createdWith, addedLater] = [await upload(second.token), await upload(second.token)];
  const memo = await call("POST", "/api/v1/memos", second.token, {
    title: "Files",
    file_ids: [createdWith],
  });
  await call("PATCH", `/api/v1/memos/${memo.id}`, second.token, { add_file_ids: [addedLater] });
  for (const id of [createdWith, addedLater, sentFile])
    assert.deepEqual(await storedObjects(local, id), [`sealed/${id}`]);
  ok(
    data(
      await client
        .from("file_upload_chunks")
        .select("file_id")
        .in("file_id", [createdWith, addedLater, sentFile]),
    ).length === 0,
    "attaching a file to a note or delivery leaves no staging copy",
  );

  stage = "cron secret";
  const unknown = await request("GET", "/api/cron/nothing");
  shortSecretApp = await startApp({ CRON_SECRET: cronSecret.slice(0, 31) });
  const refused = [
    await request("GET", cron.path),
    await request("GET", cron.path, { credential: `${cronSecret}x` }),
    await request("GET", cron.path, { credential: second.token }),
    await http(base + cron.path, { headers: { Origin: base, Authorization: cronSecret } }),
  ];
  for (const response of refused) assert.deepEqual(visible(response), visible(unknown));
  for (const method of ["POST", "OPTIONS", "DELETE"])
    assert.deepEqual(
      visible(await request(method, cron.path)),
      visible(await request(method, "/api/cron/nothing")),
    );
  ok(
    unknown.status === 404,
    "without the secret the cleanup address answers exactly like an unknown one",
  );
  assert.deepEqual(
    visible(
      await request("GET", cron.path, {
        origin: shortSecretApp.origin,
        credential: cronSecret.slice(0, 31),
      }),
    ),
    visible(await request("GET", "/api/cron/nothing", { origin: shortSecretApp.origin })),
  );
  ok(true, "a secret shorter than 32 characters does not enable it");
  ok(
    !(await request("GET", "/api/v1/openapi.json")).text.includes("cron"),
    "the public API document does not mention it",
  );

  stage = "cleanup run";
  // This limit is shared by everyone, so an earlier run of this test may have used it up.
  assert.ok(
    !(await client.from("rate_limits").delete().eq("key", limitKey("cron:runCleanup"))).error,
  );
  const usage = async () =>
    (await call("GET", "/api/owner/account", cookie)).usage.storage_bytes as number;
  const [complete, half, recent, live] = [
    await upload(second.token),
    await upload(second.token, undefined, false),
    await upload(other.first.token),
    await upload(other.first.token),
  ];
  data(await storage.upload(`chunks/${half}/unregistered`, bytes));
  data(await storage.upload(`sealed/${complete}`, bytes));
  // Copies that an earlier version, or a failed removal, left beside attached files.
  for (const id of [createdWith, sentFile]) data(await storage.upload(`pending/${id}`, bytes));
  data(await storage.upload(`chunks/${createdWith}/0-leftover`, bytes));
  data(
    await client
      .from("file_upload_chunks")
      .insert({
        owner_id: owner.id,
        file_id: createdWith,
        part_index: 0,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        object_path: `chunks/${createdWith}/0-leftover`,
      })
      .select("file_id"),
  );
  const past = new Date(Date.now() - 60_000).toISOString(),
    future = new Date(Date.now() + 3600_000).toISOString();
  const session = (expires_at: string) => ({
    owner_id: owner.id,
    auth_session_id: randomUUID(),
    token_hash: randomBytes(32).toString("hex"),
    expires_at,
  });
  const [oldSession, newSession] = data(
    await client
      .from("owner_sessions")
      .insert([session(past), session(future)])
      .select("id"),
  );
  const [oldLimit, newLimit] = data(
    await client
      .from("rate_limits")
      .insert(
        [past, future].map((reset_at) => ({
          key: randomBytes(32).toString("hex"),
          hits: 1,
          reset_at,
        })),
      )
      .select("key"),
  );
  const [oldKey, newKey] = data(
    await client
      .from("delivery_keys")
      .insert(
        [past, future].map((expires_at) => ({
          owner_id: owner.id,
          actor_kind: "owner",
          actor_id: owner.id,
          key_hash: randomBytes(32).toString("hex"),
          request_hash: randomBytes(32).toString("hex"),
          delivery_id: delivery.id,
          expires_at,
        })),
      )
      .select("key_hash"),
  );
  const full = await usage();
  await expire([complete, half], 60);
  await expire([recent], 1);
  ok(
    full === bytes.length * 7 && (await usage()) === full,
    "expired uploads still count toward the quota while they are stored",
  );
  const result = await request("GET", cron.path, { credential: cron.credential });
  const { more, ...counts } = result.payload.data;
  ok(
    result.status === 200 &&
      more === false &&
      Object.values(counts).every((n) => Number.isInteger(n)) &&
      Object.keys(result.payload).join() === "data",
    "a run answers with counts only",
  );
  ok(!result.headers.has("server-timing"), "a run carries no Server-Timing");
  ok(
    counts.expired_uploads >= 2 &&
      counts.staged_files >= 2 &&
      counts.expired_sessions >= 1 &&
      counts.expired_rate_limits >= 1 &&
      counts.expired_delivery_keys >= 1 &&
      counts.expired_known_networks === 0,
    "a run counts what it deleted",
  );
  for (const id of [complete, half]) assert.deepEqual(await storedObjects(local, id), []);
  ok(
    data(await client.from("files").select("id").in("id", [complete, half])).length === 0,
    "expired unattached uploads are gone from Storage and the database",
  );
  ok(
    (await usage()) === full - bytes.length * 2,
    "their quota is free again once they are deleted",
  );
  for (const id of [createdWith, addedLater, sentFile])
    assert.deepEqual(await storedObjects(local, id), [`sealed/${id}`]);
  ok(
    data(await client.from("file_upload_chunks").select("file_id").eq("file_id", createdWith))
      .length === 0,
    "staging copies beside attached files are gone",
  );
  for (const id of [createdWith, addedLater, sentFile])
    assert.ok(
      (await request("GET", `/api/v1/files/${id}/content`, { credential: cookie })).bytes.equals(
        bytes,
      ),
    );
  ok(true, "attached files survive and still download");
  for (const id of [recent, live]) assert.ok((await storedObjects(local, id)).length === 2);
  await call("POST", "/api/v1/memos", other.first.token, { title: "Live", file_ids: [live] });
  ok(
    data(await client.from("files").select("id").eq("id", recent)).length === 1,
    "pending uploads, and ones that expired moments ago, are left alone",
  );
  const left = [
    data(await client.from("owner_sessions").select("id").in("id", [oldSession.id, newSession.id])),
    data(await client.from("rate_limits").select("id:key").in("key", [oldLimit.key, newLimit.key])),
    data(
      await client
        .from("delivery_keys")
        .select("id:key_hash")
        .in("key_hash", [oldKey.key_hash, newKey.key_hash]),
    ),
  ].map((rows) => rows.map((row) => row.id));
  assert.deepEqual(left, [[newSession.id], [newLimit.key], [newKey.key_hash]]);
  ok(
    (await request("GET", "/api/v1/me", { credential: cookie })).status === 200,
    "only expired sessions, limits and retry keys are purged",
  );
  await client.from("rate_limits").delete().eq("key", newLimit.key);

  stage = "failed Storage deletion";
  // The same Supabase, through a proxy that refuses to delete objects.
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  brokenStorageApp = await startApp({
    APP_URL: base,
    SUPABASE_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
  });
  const [ofNote, removedLater, ofDelivery] = [
    await upload(second.token),
    await upload(second.token),
    await upload(second.token, other.handle),
  ];
  const holder = await call("POST", "/api/v1/memos", second.token, {
    title: "Files",
    file_ids: [ofNote, removedLater],
  });
  const holding = await call("POST", "/api/v1/deliveries", second.token, {
    recipient: other.handle,
    body: "Files",
    file_ids: [ofDelivery],
  });
  const broken = (method: string, path: string, body: unknown) =>
    request(method, path, { credential: cookie, body, origin: brokenStorageApp!.origin });
  const [unattached, noteDeleted, deliveryDeleted] = [
    await broken("PATCH", `/api/v1/memos/${holder.id}`, { remove_file_ids: [removedLater] }),
    await broken("POST", "/api/owner/notes/delete", { ids: [holder.id] }),
    await broken("POST", "/api/owner/deliveries/delete", { ids: [holding.id] }),
  ];
  const lost = [ofNote, removedLater, ofDelivery];
  for (const id of lost) assert.deepEqual(await storedObjects(local, id), [`sealed/${id}`]);
  const due = async (ids: string[]) =>
    data(
      await client.rpc("due_storage_deletions", {
        p_files: ids,
        p_before: new Date().toISOString(),
        p_limit: 1000,
      }),
    ) as string[];
  ok(
    unattached.status === 200 &&
      noteDeleted.payload.data.cleanup === "incomplete" &&
      deliveryDeleted.payload.data.cleanup === "incomplete" &&
      (await due(lost)).filter((name) => name.startsWith("sealed/")).length === 3,
    "when Storage fails the rows are deleted, and the objects stay recorded",
  );
  const retried = (await request("GET", cron.path, { credential: cron.credential })).payload.data;
  for (const id of lost) assert.deepEqual(await storedObjects(local, id), []);
  ok(
    retried.deleted_objects >= 3 && retried.more === false && !(await due(lost)).length,
    "the next cleanup deletes them",
  );
  const whole = await upload(second.token);
  const gone = await call("POST", "/api/v1/memos", second.token, {
    title: "Files",
    file_ids: [whole],
  });
  await call("DELETE", `/api/v1/memos/${gone.id}`, second.token);
  ok(
    !(await due([whole])).length && !(await storedObjects(local, whole)).length,
    "a deletion that succeeds leaves nothing to retry",
  );

  stage = "file names";
  const disguise = await request("POST", "/api/v1/files/uploads", {
    credential: second.token,
    body: { name: "photo\u202egnp.exe", size: 1, content_type: "text/plain" },
  });
  ok(
    disguise.status === 400 && disguise.payload.error.fields[0].field === "name",
    "a file name with a text-direction character is refused, with the field named",
  );
  data(
    await client
      .from("files")
      .update({ name: "photo\u202egnp.exe" })
      .eq("id", createdWith)
      .select("id"),
  );
  const disguised = await request("GET", `/api/v1/files/${createdWith}/content`, {
    credential: second.token,
  });
  ok(
    disguised.headers.get("content-disposition")?.endsWith("''photognp.exe"),
    "a name stored earlier is downloaded without them",
  );

  stage = "cleanup batches";
  // More than one batch, without stored objects.
  const many = Array.from({ length: 230 }, () => ({
    id: randomUUID(),
    owner_id: owner.id,
    uploader_owner_id: owner.id,
    name: "x",
    content_type: "text/plain",
    size: 1,
    upload_mode: "relay",
    expires_at: new Date(Date.now() - 3600_000).toISOString(),
  }));
  data(
    await client
      .from("files")
      .insert(many.map((file) => ({ ...file, object_path: `pending/${file.id}` })))
      .select("id"),
  );
  const node = (...args: string[]) => {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--conditions=react-server", ...args],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(child.status, 0);
    return JSON.parse(child.stdout.trim().split("\n").at(-1)!);
  };
  const outOfTime = node(
    "--input-type=module",
    "-e",
    'const { runCleanup } = await import("./src/lib/cleanup.ts"); console.log(JSON.stringify(await runCleanup(Date.now())));',
  );
  ok(
    outOfTime.more === true && outOfTime.expired_uploads === 0,
    "a run that is out of time says that more is left",
  );
  ok(node("scripts/cleanup.ts").expired_uploads === 230, "the command deletes every batch");

  stage = "room for a new upload";
  await expire([recent], 60);
  const room = storageLimit - (await usage());
  const reserve = (size: number) =>
    request("POST", "/api/v1/files/uploads", {
      credential: cookie,
      body: { name: "new.txt", size, content_type: "text/plain" },
    });
  ok(
    (await reserve(room + bytes.length + 1)).status === 413 &&
      data(await client.from("files").select("id").eq("id", recent)).length === 0,
    "an upload that does not fit even so is refused, after the owner's expired uploads were deleted",
  );
  ok(
    (await usage()) === storageLimit - room - bytes.length &&
      (await storedObjects(local, recent)).length === 0,
    "their bytes are gone and their quota is free",
  );
  const [stale] = data(
    await client
      .from("files")
      .insert({ ...many[0], id: randomUUID(), size: 100, object_path: `pending/${randomUUID()}` })
      .select("id"),
  );
  const fits = await reserve(storageLimit - (await usage()) + 50);
  ok(
    fits.status === 201 &&
      data(await client.from("files").select("id").eq("id", stale.id)).length === 0,
    "an expired upload does not block a new one",
  );
  ok((await reserve(100)).status === 413, "uploads that are still valid keep their quota");

  stage = "cleanup limit";
  const runs = [];
  for (let i = 0; i < 10; i++)
    runs.push((await request("GET", cron.path, { credential: cron.credential })).status);
  ok(runs[0] === 200 && runs.at(-1) === 429, "cleanup runs are limited");
  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await Promise.all([app?.stop(), shortSecretApp?.stop(), brokenStorageApp?.stop()]);
  proxy.close();
  for (const id of owners) await removeOwner(local, id, files);
}
