import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  checker,
  createOwner,
  data,
  http,
  isLoopback,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
  storedObjects,
  strongPassword as password,
} from "./helpers";

// Two owners who cannot reach each other's data, plus limits, password reset and account deletion.
const local = localSupabase();
const { client, storage } = local;
const { ok, count } = checker(false);

type Owner = { id: string; email: string; password: string; cookie: string; files: string[] };
const owners: Owner[] = [];
const bytes = Buffer.from("private isolation fixture");
const siteLimit = 128;
const agentLimit = 2;
const noteMenus = ["todos", "reminders", "memos"] as const;
const tenantTables = [
  "agents",
  "api_tokens",
  "deliveries",
  "delivery_keys",
  "files",
  "file_upload_chunks",
  "notes",
  "shares",
  "access_events",
  "owner_sessions",
  "owner_deletions",
] as const;
let app: Awaited<ReturnType<typeof startApp>> | undefined;
let origin = "";
let stage = "start local app";
const mailpit = new URL(process.env.RELAY_VERIFY_MAILPIT_URL || "http://127.0.0.1:54324");
if (!isLoopback(mailpit.href)) throw new Error("Use local Mailpit.");
let recoveryMessageId: string | undefined;

async function check(
  path: string,
  expected: number,
  credential = "",
  method = "GET",
  payload?: unknown,
  extra?: Record<string, string>,
) {
  const {
    status,
    headers,
    bytes,
    payload: body,
  } = await http(origin + "/api" + path, {
    method,
    credential,
    body: payload,
    headers: { Origin: origin, ...extra },
  });
  ok(
    status === expected,
    `${method} ${path.replace(/[0-9a-f-]{36}/g, "ID")} expected ${expected}, got ${status} (${body?.error?.code ?? "none"})`,
  );
  return { body, headers, bytes };
}
async function login(owner: Owner, current = owner.password) {
  const { headers } = await check("/owner/login", 200, "", "POST", {
    email: owner.email,
    password: current,
  });
  const cookie = headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie?.startsWith("relay_session=rlo_"));
  return cookie!;
}
async function makeOwner(label: string) {
  const owner: Owner = {
    ...(await createOwner(local, `isolation-${label}`)),
    cookie: "",
    files: [],
  };
  owners.push(owner);
  owner.cookie = await login(owner);
  return owner;
}
async function upload(owner: Owner, token: string, recipient?: string, complete = true) {
  const upload = (
    await check("/v1/files/uploads", 201, token, "POST", {
      name: "fixture.txt",
      size: bytes.length,
      content_type: "text/plain",
      recipient,
    })
  ).body.data;
  owner.files.push(upload.id);
  const response = await fetch(upload.upload_url_template.replace("{index}", "0"), {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: bytes,
    signal: AbortSignal.timeout(30_000),
  });
  ok(response.status === 200, "upload fixture chunk to private Storage");
  if (complete) await check(`/v1/files/${upload.id}/complete`, 200, token, "POST");
  return upload.id as string;
}
async function makeFixture(owner: Owner, label: string) {
  const handle = `isolation-${label}-${run}`;
  const agent = (
    await check("/owner/agents", 201, owner.cookie, "POST", { handle, display_name: handle })
  ).body.data;
  const credential = (
    await check(`/owner/agents/${agent.id}/tokens`, 201, owner.cookie, "POST", { label: "Fixture" })
  ).body.data;
  const token = credential.token as string;
  const deliveryFile = await upload(owner, token, handle);
  const delivery = (
    await check(
      "/v1/deliveries",
      201,
      token,
      "POST",
      {
        recipient: handle,
        body: `Fixture delivery ${label}`,
        file_ids: [deliveryFile],
      },
      { "Idempotency-Key": `isolation-${label}-${run}` },
    )
  ).body.data;
  const notes = {} as Record<(typeof noteMenus)[number], { id: string; file?: string }>;
  for (const menu of noteMenus) {
    const file = menu === "reminders" ? undefined : await upload(owner, token);
    const created = (
      await check(`/v1/${menu}`, 201, token, "POST", {
        title: `Fixture ${menu} ${label}`,
        ...(file
          ? { file_ids: [file] }
          : { due_at: new Date(Date.now() + 86400_000).toISOString() }),
      })
    ).body.data;
    notes[menu] = { id: created.id, file };
  }
  const pending = await upload(owner, token, undefined, false);
  // Model an interrupted chunk write and a sealed copy left by an interrupted attachment.
  const orphanChunk = `chunks/${pending}/unregistered-fixture`;
  data(await storage.upload(orphanChunk, bytes));
  data(await storage.upload(`sealed/${pending}`, bytes));
  const share = (await check("/v1/shares", 201, token, "POST", { delivery_id: delivery.id })).body
    .data;
  const event = (await check("/owner/access-events", 200, owner.cookie)).body.data[0].id;
  return {
    handle,
    agent: agent.id as string,
    token,
    tokenId: credential.id as string,
    delivery: delivery.id as string,
    deliveryFile,
    notes,
    pending,
    share: share.id as string,
    shareToken: share.share_token as string,
    event,
  };
}
async function snapshot(owner: Owner, includeSessionAndAudit = false) {
  const tables = includeSessionAndAudit
    ? tenantTables
    : tenantTables.filter((table) => table !== "access_events" && table !== "owner_sessions");
  return Promise.all(
    tables.map(async (table) => {
      const rows = data(await client.from(table).select("*").eq("owner_id", owner.id)) as Record<
        string,
        unknown
      >[];
      // Legitimate API reads can refresh the token's idle timestamp.
      const stable = rows.map(({ last_used_at: _lastUsed, ...row }) => row);
      return stable.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }),
  );
}
const filePaths = (id: string) => storedObjects(local, id);

try {
  app = await startApp({
    OWNER_STORAGE_LIMIT_BYTES: String(siteLimit),
    OWNER_AGENT_LIMIT: String(agentLimit),
  });
  origin = app.origin;
  await check("/owner/signup", 204, "", "OPTIONS");
  await check("/owner/signup", 405);
  await check("/v1/me", 401);
  ok(
    data(await client.from("access_events").select("id").is("owner_id", null)).length === 0,
    "anonymous requests leave no audit rows",
  );
  stage = "fixture creation";
  const aOwner = await makeOwner("a");
  const bOwner = await makeOwner("b");
  const a = await makeFixture(aOwner, "a");
  const b = await makeFixture(bOwner, "b");
  const aBefore = await snapshot(aOwner);
  const bBefore = await snapshot(bOwner, true);
  const bObjects = await Promise.all(bOwner.files.map(filePaths));
  const knownB = [
    b.agent,
    b.delivery,
    b.deliveryFile,
    b.pending,
    b.share,
    b.handle,
    ...Object.values(b.notes).flatMap((n) => [n.id, n.file].filter(Boolean)),
  ];

  stage = "tenant isolation";
  for (const credential of [aOwner.cookie, a.token]) {
    for (const path of [
      "/v1/agents",
      "/v1/inbox",
      "/v1/deliveries",
      "/v1/deliveries?box=sent",
      "/v1/shares",
      ...noteMenus.map((menu) => `/v1/${menu}?status=all`),
    ]) {
      const list = (await check(path, 200, credential)).body.data;
      ok(
        !knownB.some((value) => JSON.stringify(list).includes(value!)),
        `Foreign content excluded from ${path}`,
      );
    }
    await check(`/v1/deliveries/${b.delivery}`, 404, credential);
    await check(`/v1/deliveries/${b.delivery}`, 404, credential, "PATCH", { archived: true });
    await check("/v1/deliveries", 404, credential, "PATCH", [
      { id: a.delivery, archived: true },
      { id: b.delivery, archived: true },
    ]);
    await check("/v1/deliveries", 404, credential, "POST", {
      recipient: b.handle,
      body: "Cross-tenant delivery",
    });
    await check("/v1/deliveries", 404, credential, "POST", {
      recipient: a.handle,
      body: "Cross-tenant attachment",
      file_ids: [b.pending],
    });
    await check("/v1/files/uploads", 404, credential, "POST", {
      recipient: b.handle,
      name: "fixture.txt",
      size: 1,
      content_type: "text/plain",
    });
    await check(`/v1/files/${b.pending}/chunks/0`, 404, credential, "PUT");
    await check(`/v1/files/${b.pending}/complete`, 404, credential, "POST");
    await check(`/v1/files/${b.deliveryFile}/content`, 404, credential);
    await check(`/v1/files/${b.deliveryFile}/content`, 404, credential, "HEAD");
    for (const menu of noteMenus) {
      const foreign = b.notes[menu];
      const mine = a.notes[menu];
      await check(`/v1/${menu}/${foreign.id}`, 404, credential);
      await check(`/v1/${menu}/${foreign.id}`, 404, credential, "PATCH", { title: "Foreign edit" });
      await check(`/v1/${menu}/${foreign.id}`, 404, credential, "DELETE");
      await check(`/v1/${menu}`, 404, credential, "PATCH", [
        { id: mine.id, title: "My edit" },
        { id: foreign.id, title: "Foreign edit" },
      ]);
      await check(`/v1/${menu}`, 404, credential, "DELETE", { ids: [mine.id, foreign.id] });
      if (foreign.file) {
        await check(`/v1/files/${foreign.file}/content`, 404, credential);
        await check(`/v1/${menu}`, 404, credential, "POST", {
          title: "Foreign attachment",
          file_ids: [b.pending],
        });
        await check(`/v1/${menu}/${mine.id}`, 404, credential, "PATCH", {
          add_file_ids: [b.pending],
        });
        await check(`/v1/${menu}/${mine.id}`, 404, credential, "PATCH", {
          remove_file_ids: [mine.file, foreign.file],
        });
      }
    }
    await check(`/v1/todos/${a.notes.todos.id}`, 404, credential, "PATCH", {
      move: { before: b.notes.todos.id },
    });
    await check(`/v1/todos/${a.notes.todos.id}`, 404, credential, "PATCH", {
      move: "bottom",
      add_file_ids: [b.pending],
    });
    await check("/v1/todos", 404, credential, "POST", [
      { title: "First item" },
      { title: "Foreign anchor", position: { after: b.notes.todos.id } },
    ]);
    await check("/v1/todos/order", 404, credential, "PUT", {
      ids: [a.notes.todos.id, b.notes.todos.id],
    });
    await check("/v1/shares", 404, credential, "POST", { delivery_id: b.delivery });
    await check("/v1/shares", 404, credential, "POST", { file_id: b.deliveryFile });
    await check(`/v1/shares/${b.share}/revoke`, 404, credential, "POST");
  }
  await check(`/v1/shared/files/${b.deliveryFile}/content`, 404, `Share ${a.shareToken}`);
  await check("/owner/deliveries/delete", 404, aOwner.cookie, "POST", {
    ids: [a.delivery, b.delivery],
  });
  await check("/owner/notes/delete", 404, aOwner.cookie, "POST", {
    ids: [a.notes.todos.id, b.notes.memos.id],
  });
  await check(`/owner/agents/${b.agent}`, 404, aOwner.cookie, "PATCH", { active: false });
  await check(`/owner/agents/${b.agent}`, 404, aOwner.cookie, "DELETE");
  await check(`/owner/agents/${b.agent}/tokens`, 404, aOwner.cookie);
  await check(`/owner/agents/${b.agent}/tokens`, 404, aOwner.cookie, "POST", {
    label: "Foreign issuance",
  });
  await check(`/owner/tokens/${b.tokenId}/revoke`, 404, aOwner.cookie, "POST");
  await check(`/owner/access-events/${b.event}`, 404, aOwner.cookie, "DELETE");
  const events = (await check("/owner/access-events", 200, aOwner.cookie)).body.data;
  ok(
    !events.some((event: { id: number }) => event.id === b.event),
    "foreign access event excluded",
  );
  const managed = (await check("/owner/agents", 200, aOwner.cookie)).body.data;
  ok(
    !managed.some((agent: { id: string }) => agent.id === b.agent),
    "foreign agent excluded from management list",
  );
  await check("/owner/agents", 403, a.token);
  await check("/owner/agents", 403, a.token, "POST", {
    handle: "forbidden",
    display_name: "Forbidden",
  });
  await check(`/owner/agents/${b.agent}/tokens`, 403, a.token);
  await check(`/owner/tokens/${b.tokenId}/revoke`, 403, a.token, "POST");
  await check("/owner/account", 403, a.token);
  await check("/owner/password", 403, a.token, "POST", {
    current_password: "incorrect",
    new_password: password(),
  });
  await check("/owner/account/delete", 403, a.token, "POST", {
    password: "incorrect",
    confirm: "DELETE",
  });
  assert.deepEqual(await snapshot(aOwner), aBefore);
  assert.deepEqual(await snapshot(bOwner, true), bBefore);
  assert.deepEqual(await Promise.all(bOwner.files.map(filePaths)), bObjects);
  console.log(
    "PASS cross-owner reads, writes, mixed batches, management, Storage and list isolation",
  );

  stage = "quota concurrency";
  const usage = (await check("/owner/account", 200, aOwner.cookie)).body.data;
  assert.equal(usage.email, aOwner.email);
  const browserRead = await fetch(origin + "/api/owner/account", {
    headers: { Cookie: aOwner.cookie, "Sec-Fetch-Site": "same-origin" },
    signal: AbortSignal.timeout(2000),
  });
  ok(
    browserRead.status === 200,
    "browser account GET works when only same-origin fetch metadata is sent",
  );
  assert.deepEqual(usage.usage, {
    storage_bytes: bytes.length * 4,
    storage_limit_bytes: siteLimit,
    agents: 1,
    agent_limit: agentLimit,
  });
  const reservation = { name: "quota.txt", size: 20, content_type: "text/plain" };
  const reserve = () =>
    fetch(origin + "/api/v1/files/uploads", {
      method: "POST",
      headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(reservation),
      signal: AbortSignal.timeout(30_000),
    });
  const uploads = await Promise.all([reserve(), reserve()]);
  assert.deepEqual(uploads.map((r) => r.status).sort(), [201, 413]);
  for (const result of uploads) {
    const response = await result.json();
    if (result.ok) aOwner.files.push(response.data.id);
    else {
      assert.equal(response.error.code, "storage_quota_exceeded");
      for (const count of [siteLimit, bytes.length * 4 + 20, siteLimit - (bytes.length * 4 + 20)])
        ok(
          response.error.message.includes(String(count)),
          "quota error contains plain numeric details",
        );
    }
  }
  // An expired upload keeps counting while its bytes are still in Storage (security.ts covers its deletion).
  data(
    await client
      .from("files")
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .eq("owner_id", aOwner.id)
      .eq("id", a.pending)
      .select("id"),
  );
  const afterExpiry = (await check("/owner/account", 200, aOwner.cookie)).body.data.usage;
  assert.equal(afterExpiry.storage_bytes, bytes.length * 4 + 20);
  const create = (suffix: string) =>
    fetch(origin + "/api/owner/agents", {
      method: "POST",
      headers: { Cookie: aOwner.cookie, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ handle: `quota-${suffix}`, display_name: "Quota test" }),
      signal: AbortSignal.timeout(30_000),
    });
  const agents = await Promise.all([create("one"), create("two")]);
  assert.deepEqual(agents.map((r) => r.status).sort(), [201, 409]);
  const refused = await agents.find((r) => r.status === 409)!.json();
  assert.equal(refused.error.code, "agent_limit_reached");
  ok(refused.error.message.includes(String(agentLimit)), "agent refusal states the limit");
  assert.equal((await check("/owner/account", 200, bOwner.cookie)).body.data.usage.agents, 1);
  assert.equal(Object.hasOwn((await check("/v1/me", 200, a.token)).body.data, "usage"), false);
  console.log("PASS storage and agent quota concurrency, expiration, and per-owner usage");

  stage = "password and reset";
  const other = await login(aOwner);
  const nextPassword = password();
  const wrong = (
    await check("/owner/password", 401, aOwner.cookie, "POST", {
      current_password: "incorrect",
      new_password: nextPassword,
    })
  ).body;
  assert.equal(wrong.error.code, "login_failed");
  await check("/owner/account", 403, aOwner.cookie, "GET", undefined, {
    Origin: "https://other.invalid",
  });
  await check(
    "/owner/password",
    403,
    aOwner.cookie,
    "POST",
    { current_password: aOwner.password, new_password: nextPassword },
    { Origin: "https://other.invalid" },
  );
  assert.equal(
    (
      await check("/owner/password", 200, aOwner.cookie, "POST", {
        current_password: aOwner.password,
        new_password: nextPassword,
      })
    ).body.data.changed,
    true,
  );
  aOwner.password = nextPassword;
  await check("/owner/account", 200, aOwner.cookie);
  await check("/owner/account", 401, other);
  await check("/owner/account", 200, bOwner.cookie);
  await check("/v1/me", 200, a.token);
  const bad = (
    await check("/owner/password-reset/confirm", 400, "", "POST", {
      token_hash: "invalid-token",
      password: password(),
    })
  ).body;
  assert.equal(bad.error.code, "invalid_reset_token");
  const upstream = local.connect();
  const signedIn = data(
    await upstream.auth.signInWithPassword({ email: aOwner.email, password: aOwner.password }),
  );
  assert.ok(signedIn.session);
  const ordinary = (
    await check("/owner/password-reset/confirm", 400, "", "POST", {
      access_token: signedIn.session.access_token,
      password: password(),
    })
  ).body;
  assert.equal(ordinary.error.code, "invalid_reset_token");
  await check("/owner/password-reset/confirm", 400, "", "POST", {
    token_hash: "invalid",
    access_token: "invalid",
    password: password(),
  });
  const absent = await check("/owner/password-reset", 202, "", "POST", {
    email: `absent-${run}@example.com`,
  });
  const present = await check("/owner/password-reset", 202, "", "POST", { email: aOwner.email });
  assert.deepEqual(absent.body, present.body);
  let hash: string | undefined;
  for (let attempt = 0; attempt < 20 && !hash; attempt++) {
    const url = new URL("/api/v1/search", mailpit);
    url.searchParams.set("query", `to:${aOwner.email}`);
    const messages = await (await fetch(url, { signal: AbortSignal.timeout(2000) })).json();
    const message = messages.messages?.find(
      (entry: { Subject: string }) => entry.Subject === "Reset your Stellar Relay password",
    );
    if (message) {
      recoveryMessageId = message.ID;
      const details = await (
        await fetch(new URL(`/api/v1/message/${message.ID}`, mailpit), {
          signal: AbortSignal.timeout(2000),
        })
      ).json();
      hash = /\/reset-password\?token_hash=([^"\s<]+)/.exec(details.HTML)?.[1];
    }
    if (!hash) await delay(250);
  }
  ok(hash, "Mailpit receives the configured token_hash recovery link");
  const tooLong = await check("/owner/password-reset/confirm", 400, "", "POST", {
    token_hash: hash,
    password: "é".repeat(37),
  });
  assert.equal(tooLong.body.error.code, "invalid_input");
  const resetPassword = password();
  assert.equal(
    (
      await check("/owner/password-reset/confirm", 200, "", "POST", {
        token_hash: hash,
        password: resetPassword,
      })
    ).body.data.changed,
    true,
  );
  aOwner.password = resetPassword;
  await check("/owner/password-reset/confirm", 400, "", "POST", {
    token_hash: hash,
    password: password(),
  });
  await check("/owner/account", 401, aOwner.cookie);
  await check("/owner/account", 200, bOwner.cookie);
  await check("/v1/me", 200, a.token);
  const refreshed = await upstream.auth.refreshSession({
    refresh_token: signedIn.session.refresh_token,
  });
  ok(Boolean(refreshed.error), "Supabase refresh sessions revoked");
  aOwner.cookie = await login(aOwner);
  const implicit = data(
    await client.auth.admin.generateLink({ type: "recovery", email: bOwner.email }),
  );
  assert.ok(implicit.properties);

  const provider = await fetch(implicit.properties.action_link, {
    redirect: "manual",
    signal: AbortSignal.timeout(2000),
  });
  const fragment = new URLSearchParams(new URL(provider.headers.get("location")!).hash.slice(1));
  const implicitToken = fragment.get("access_token");
  assert.ok(implicitToken && fragment.get("type") === "recovery");
  const claims = JSON.parse(Buffer.from(implicitToken.split(".")[1], "base64url").toString());
  if (!claims.amr?.some((entry: { method: string }) => entry.method === "recovery")) {
    const generic = (
      await check("/owner/password-reset/confirm", 400, "", "POST", {
        access_token: implicitToken,
        password: password(),
      })
    ).body;
    assert.equal(generic.error.code, "invalid_reset_token");
    console.log("PASS implicit recovery with generic authentication claim is rejected");
  }
  console.log(
    "PASS password change, private recovery email, reset token validation and session revocation",
  );

  stage = "account deletion";
  const mismatch = (
    await check("/owner/account/delete", 401, aOwner.cookie, "POST", {
      password: "incorrect",
      confirm: "DELETE",
    })
  ).body;
  assert.equal(mismatch.error.code, "login_failed");
  await check("/owner/account/delete", 400, aOwner.cookie, "POST", {
    password: aOwner.password,
    confirm: "NO",
  });
  // Simulate interruption after the first committed deletion step.
  const started = await client.rpc("start_owner_deletion", { p_owner_id: aOwner.id });
  assert.ok(!started.error);
  await check("/v1/me", 401, a.token);
  await check("/owner/account", 200, aOwner.cookie);
  await check("/v1/deliveries", 401, aOwner.cookie);
  await check("/v1/shared", 404, `Share ${a.shareToken}`);
  const first = [...aOwner.files].sort()[0];
  const firstPaths = await filePaths(first);
  if (firstPaths.length) data(await storage.remove(firstPaths));
  data(
    await client
      .from("owner_deletions")
      .update({ last_file_id: first })
      .eq("owner_id", aOwner.id)
      .select("owner_id"),
  );
  const deleted = await check("/owner/account/delete", 200, aOwner.cookie, "POST", {
    password: aOwner.password,
    confirm: "DELETE",
  });
  assert.equal(deleted.body.data.deleted, true);
  ok(
    deleted.headers.get("set-cookie")?.includes("Max-Age=0"),
    "account deletion clears the browser cookie",
  );
  await check("/v1/me", 401, a.token);
  await check("/owner/account", 401, aOwner.cookie);
  await check("/v1/shared", 404, `Share ${a.shareToken}`);
  ok(
    Boolean((await client.auth.admin.getUserById(aOwner.id)).error),
    "deleted auth user is unavailable",
  );
  for (const table of tenantTables)
    ok(
      data(await client.from(table).select("owner_id").eq("owner_id", aOwner.id)).length === 0,
      `Deleted owner has no rows in ${table}`,
    );
  for (const file of aOwner.files) assert.deepEqual(await filePaths(file), []);
  assert.deepEqual(await snapshot(bOwner, true), bBefore);
  assert.deepEqual(await Promise.all(bOwner.files.map(filePaths)), bObjects);
  await check("/owner/account", 200, bOwner.cookie);
  await check("/v1/me", 200, b.token);
  const survivingFile = await check(`/v1/files/${b.deliveryFile}/content`, 200, b.token);
  assert.deepEqual(survivingFile.bytes, bytes);
  console.log(
    `PASS account deletion preserves the other tenant. Completed ${count()} checks plus state assertions.`,
  );
} catch (error) {
  reportFailure(stage, error);
} finally {
  await app?.stop();
  if (recoveryMessageId) {
    try {
      const result = await fetch(new URL("/api/v1/messages", mailpit), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: [recoveryMessageId] }),
        signal: AbortSignal.timeout(2000),
      });
      assert.ok(result.ok);
    } catch {
      console.error("Could not clean the temporary recovery email.");
      process.exitCode = 1;
    }
  }
  for (const owner of owners) await removeOwner(local, owner.id, owner.files);
}
