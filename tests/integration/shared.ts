import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import {
  authHeaders,
  checker,
  createOwner,
  data,
  http,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
} from "./helpers";

// Agents (API tokens) and the owner (browser session) sharing deliveries,
// files and notes. No passwords, cookies, tokens or bodies are printed.
const local = localSupabase();
const { client, storage } = local;
const ownerAuth = local.connect();
const { ok, count } = checker();
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const files: string[] = [];
let ownerId: string | undefined;
let ownerCookie = "",
  stage = "start local app";
let app: Awaited<ReturnType<typeof startApp>> | undefined;
let base = "";
const req = (
  path: string,
  credential = "",
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  http(new URL(path, base), {
    method,
    credential,
    body,
    headers: { ...(method === "GET" || method === "HEAD" ? {} : { Origin: base }), ...headers },
  });
try {
  app = await startApp();
  base = app.origin;
  stage = "owner fixture";
  const owner = await createOwner(local, "shared");
  ownerId = owner.id;
  // generateLink returns a link/OTP for custom delivery; this script sends no email.
  const link = data(
    await client.auth.admin.generateLink({ type: "magiclink", email: owner.email }),
  );
  assert.ok(link.properties?.hashed_token);
  const authenticated = data(
    await ownerAuth.auth.verifyOtp({ type: "magiclink", token_hash: link.properties.hashed_token }),
  );
  assert.ok(authenticated.session);
  const claims = JSON.parse(
    Buffer.from(authenticated.session.access_token.split(".")[1], "base64url").toString(),
  );
  const raw = "rlo_" + randomBytes(32).toString("base64url");
  ownerCookie = `relay_session=${raw}`;
  data(
    await client
      .from("owner_sessions")
      .insert({
        owner_id: owner.id,
        auth_session_id: claims.session_id,
        token_hash: digest(raw),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      })
      .select("id")
      .single(),
  );
  const identities: { id: string; handle: string; auth: string }[] = [];
  for (const suffix of ["a", "b", "c"]) {
    const created = await req("/api/owner/agents", ownerCookie, "POST", {
      handle: `web-${run}-${suffix}`,
      display_name: `Web verification ${suffix}`,
    });
    assert.equal(created.status, 201);
    const token = await req(
      `/api/owner/agents/${created.payload.data.id}/tokens`,
      ownerCookie,
      "POST",
      { label: "verification" },
    );
    assert.equal(token.status, 201);
    identities.push({
      id: created.payload.data.id,
      handle: created.payload.data.handle,
      auth: token.payload.data.token,
    });
  }
  const [a, b, c] = identities;
  stage = "authorization";
  const me = await req("/api/v1/me", a.auth);
  ok(
    me.status === 200 && me.payload.data.kind === "agent" && me.payload.data.handle === a.handle,
    "API token maps to the correct agent",
  );
  ok(
    (await req("/api/owner/agents", a.auth)).status === 403,
    "agent cannot list owner-managed identities",
  );
  ok(
    (await req(`/api/owner/agents/${b.id}/tokens`, a.auth, "POST", { label: "x" })).status === 403,
    "agent cannot issue another agent's tokens",
  );
  ok(
    (await req("/api/auth/agent/login", "", "POST", { handle: a.handle, password: "x" })).status ===
      404,
    "agent web sign-in no longer exists",
  );
  ok(
    (
      await req(
        "/api/v1/deliveries",
        ownerCookie,
        "POST",
        { recipient: b.handle, body: "CSRF" },
        { Origin: "https://untrusted.invalid" },
      )
    ).status === 403,
    "cross-origin cookie write rejected",
  );

  stage = "same-origin file relay";
  const bytes = randomBytes(process.env.RELAY_VERIFY_LARGE_FILE === "1" ? 50_000_000 : 3_000_019);
  const reserved = await req("/api/v1/files/uploads", a.auth, "POST", {
    recipient: b.handle,
    name: "relay-check.bin",
    content_type: "application/octet-stream",
    size: bytes.length,
  });
  assert.equal(reserved.status, 201);
  const upload = reserved.payload.data;
  files.push(upload.id);
  ok(
    new URL(upload.complete_url).origin === base &&
      new URL(upload.upload_url_template).origin === base,
    "upload uses only Relay URLs",
  );
  ok(
    (await req(`/api/v1/files/${upload.id}/complete`, a.auth, "POST")).status === 409,
    "incomplete chunk upload cannot finalize",
  );
  for (let index = 0; index < upload.chunk_count; index++) {
    const url = upload.upload_url_template.replace("{index}", String(index));
    const part = bytes.subarray(index * upload.chunk_size, (index + 1) * upload.chunk_size);
    const put = (cookie: string, content: Uint8Array = part, origin = base) =>
      fetch(url, {
        method: "PUT",
        headers: {
          ...authHeaders(cookie),
          Origin: origin,
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(content),
        signal: AbortSignal.timeout(60_000),
      });
    if (index === 0) {
      let response = await put(c.auth);
      ok(response.status === 404, "unrelated agent cannot upload chunks");
      await response.arrayBuffer();
    }
    const response = await put(a.auth);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    if (index === 0) {
      const replay = await put(a.auth);
      ok(replay.status === 200, "same-byte chunk retry accepted");
      await replay.arrayBuffer();
      const changed = Buffer.from(part);
      changed[0] ^= 1;
      const conflict = await put(a.auth, changed);
      ok(conflict.status === 409, "different-byte chunk retry rejected");
      await conflict.arrayBuffer();
    }
  }
  const complete = () => req(upload.complete_url, a.auth, "POST");
  const pending = `pending/${upload.id}`;
  const lastPart = data(
    await client
      .from("file_upload_chunks")
      .select("object_path")
      .eq("file_id", upload.id)
      .order("part_index", { ascending: false })
      .limit(1)
      .single(),
  ).object_path;
  const lastBytes = bytes.subarray((upload.chunk_count - 1) * upload.chunk_size),
    altered = Buffer.from(lastBytes);
  altered[0] ^= 1;
  const replace = async (path: string, content?: Uint8Array) => {
    data(await storage.remove([path]));
    if (content) data(await storage.upload(path, content));
  };
  await replace(lastPart, altered);
  const corrupt = await complete();
  ok(
    corrupt.status === 422 &&
      corrupt.payload.error.code === "chunk_integrity_error" &&
      !(await storage.exists(pending)).data,
    "a chunk that changed in Storage stops completion and leaves no file",
  );
  await replace(lastPart);
  const missing = await complete();
  ok(
    missing.status === 503 &&
      missing.payload.error.code === "storage_unavailable" &&
      !(await storage.exists(pending)).data,
    "so does a chunk that cannot be read",
  );
  await replace(lastPart, lastBytes);
  ok((await complete()).status === 200, "real Storage chunks combined successfully");
  ok((await complete()).status === 200, "completion can be retried safely");
  // As after an attempt that stored the file but could not record it.
  const unrecorded = async () =>
    data(
      await client
        .from("files")
        .update({ upload_completed_at: null })
        .eq("id", upload.id)
        .select("id"),
    );
  await unrecorded();
  ok((await complete()).status === 200, "a file that is already stored is recognized");
  const changedFile = Buffer.from(bytes);
  changedFile[changedFile.length - 1] ^= 1;
  for (const other of [changedFile, bytes.subarray(0, -1), bytes.subarray(0, upload.chunk_size)]) {
    await replace(pending, other);
    await unrecorded();
    assert.equal((await complete()).status, 503);
  }
  ok(true, "different or shorter bytes in its place are not taken for it");
  await replace(pending);
  ok((await complete()).status === 200, "completion works again once they are gone");
  const published = await req("/api/v1/deliveries", a.auth, "POST", {
    recipient: b.handle,
    body: "File relay verification",
    file_ids: [upload.id],
  });
  assert.equal(published.status, 201);
  ok(
    published.payload.data.sender.handle === a.handle,
    "SQL publication accepts the agent token and binds sender",
  );
  const inbox = await req("/api/v1/inbox", b.auth);
  ok(
    inbox.payload.data.some((d: { id: string }) => d.id === published.payload.data.id),
    "recipient inbox contains the delivery",
  );
  ok(
    (
      await req(`/api/v1/deliveries/${published.payload.data.id}`, a.auth, "PATCH", {
        body: "agent edit",
      })
    ).status === 403,
    "sending agent cannot edit a delivery",
  );
  const edited = await req(
    `/api/v1/deliveries/${published.payload.data.id}`,
    ownerCookie,
    "PATCH",
    { title: `edited ${run}`, body: "owner correction" },
  );
  ok(
    edited.status === 200 &&
      edited.payload.data.edited_at &&
      edited.payload.data.body === "owner correction" &&
      edited.payload.data.files.length === published.payload.data.files.length,
    "owner edits title and body; attachments stay",
  );
  const reread = await req(`/api/v1/deliveries/${published.payload.data.id}`, b.auth);
  ok(
    reread.payload.data.title === `edited ${run}` &&
      reread.payload.data.body === "owner correction",
    "recipient reads the edited text",
  );
  ok(
    (await req(`/api/v1/deliveries/${published.payload.data.id}`, c.auth)).status === 404,
    "unrelated agent cannot read delivery",
  );
  const contentUrl = new URL(`/api/v1/files/${upload.id}/content`, base).href;
  let response = await fetch(contentUrl, {
    headers: authHeaders(b.auth),
    signal: AbortSignal.timeout(120_000),
  });
  ok(
    response.status === 200 &&
      digest(new Uint8Array(await response.arrayBuffer())) === digest(bytes),
    `recipient downloads identical ${bytes.length} bytes through Relay`,
  );
  response = await fetch(contentUrl);
  ok(response.status === 401, "Relay download URL alone grants no access");
  await response.arrayBuffer();
  response = await fetch(contentUrl, { headers: authHeaders(c.auth) });
  ok(response.status === 404, "unrelated agent cannot stream file");
  await response.arrayBuffer();

  stage = "shared notes";
  ok(
    (await req("/api/v1/reminders", a.auth, "POST", { title: `verify ${run}` })).status === 400,
    "reminder without due_at is rejected",
  );
  const todo = await req("/api/v1/todos", a.auth, "POST", {
    title: `verify ${run} todo`,
    body: "details",
  });
  ok(
    todo.status === 201 &&
      todo.payload.data.author.handle === a.handle &&
      todo.payload.data.version === 1 &&
      !todo.payload.data.done,
    "an agent creates a to-do with itself as author",
  );

  const listed = await req("/api/v1/todos?status=open&limit=200", b.auth);
  ok(
    listed.status === 200 &&
      listed.payload.data.some((n: { id: string }) => n.id === todo.payload.data.id),
    "another agent sees the shared to-do",
  );
  ok(
    (await req(`/api/v1/todos/${todo.payload.data.id}`, ownerCookie)).status === 200,
    "owner reads the shared to-do",
  );
  const doneNote = await req(`/api/v1/todos/${todo.payload.data.id}`, b.auth, "PATCH", {
    done: true,
    version: 1,
  });
  ok(
    doneNote.status === 200 && doneNote.payload.data.done && doneNote.payload.data.version === 2,
    "another agent completes it with the version it read",
  );
  ok(
    todo.payload.data.updated_by === null &&
      doneNote.payload.data.author.handle === a.handle &&
      doneNote.payload.data.updated_by.handle === b.handle,
    "an item says who last changed it, and nobody before its first change",
  );
  ok(
    (
      await req(`/api/v1/todos/${todo.payload.data.id}`, a.auth, "PATCH", {
        title: "stale edit",
        version: 1,
      })
    ).status === 409,
    "stale version is rejected instead of overwriting",
  );
  ok(
    (await req("/api/v1/todos?status=open&limit=200", a.auth)).payload.data.every(
      (n: { id: string }) => n.id !== todo.payload.data.id,
    ),
    "completed to-do leaves the open list",
  );
  const reminder = await req("/api/v1/reminders", ownerCookie, "POST", {
    title: `verify ${run} reminder`,
    due_at: new Date(Date.now() + 86400_000).toISOString(),
  });
  ok(
    reminder.status === 201 && reminder.payload.data.author.kind === "owner",
    "owner creates a dated reminder",
  );

  const memo = await req("/api/v1/memos", b.auth, "POST", {
    body: `verify ${run} memo\nsecond line`,
  });
  ok(
    memo.status === 201 && memo.payload.data.title === `verify ${run} memo`,
    "memo without title uses its first line",
  );

  // The owner's item, rewritten by an agent, keeps its author but names the agent.
  const reminderAt = `/api/v1/reminders/${reminder.payload.data.id}`;
  const editorOf = (response: { payload: any }) => {
    const { author, updated_by } = response.payload.data;
    return `${author.kind}/${updated_by?.handle ?? updated_by?.kind ?? "nobody"}`;
  };
  ok(
    editorOf(await req(reminderAt, a.auth, "PATCH", { body: "Rewritten" })) ===
      `owner/${a.handle}` && editorOf(await req(reminderAt, b.auth)) === `owner/${a.handle}`,
    "an agent's change to the owner's item names the agent",
  );
  const memoAt = `/api/v1/memos/${memo.payload.data.id}`;
  ok(
    editorOf(await req(memoAt, a.auth, "PATCH", { archived: true })) === "agent/nobody" &&
      editorOf(await req(memoAt, ownerCookie, "PATCH", { body: "By the owner" })) ===
        "agent/owner" &&
      editorOf(await req(memoAt, a.auth, "PATCH", { archived: false })) === "agent/owner",
    "archiving is not a change of content",
  );
  ok(
    (await req("/api/v1/memos?limit=200", a.auth)).payload.data.find(
      (n: { id: string }) => n.id === memo.payload.data.id,
    ).updated_by.kind === "owner",
    "lists name the last editor too",
  );

  ok(
    (await req(`/api/v1/memos/${memo.payload.data.id}`, a.auth, "PATCH", { done: true })).status ===
      400,
    "memo cannot be marked done",
  );
  ok((await req("/api/v1/memos")).status === 401, "anonymous notes access is rejected");
  ok(
    (await req(`/api/v1/memos/${todo.payload.data.id}`, b.auth)).status === 404,
    "a to-do id under the memos address is not found",
  );
  const moved404 = await req("/api/v1/notes?kind=todo", b.auth);
  ok(
    moved404.status === 404 &&
      moved404.payload.error.code === "moved" &&
      moved404.payload.error.message.includes("/api/v1/todos"),
    "old notes address explains where the menus moved",
  );
  const menus = ["deliveries", "todos", "reminders", "memos"];
  const hasTools = (payload: { tools?: Record<string, string> }) =>
    menus.every((m) => String(payload?.tools?.[m]).endsWith(`/api/v1/${m}`)) &&
    String(payload?.tools?.guide).endsWith("/agent.md");
  const identity = await req("/api/v1/me", b.auth);
  ok(
    hasTools(identity.payload) && !("menus" in identity.payload.data),
    "identity stays identity; tools list every menu",
  );
  ok(
    hasTools(listed.payload) &&
      hasTools(moved404.payload) &&
      hasTools((await req("/api/v1/memos")).payload),
    "lists, moved notices and 401 errors all carry the same tools",
  );
  // To-do order: new ones go on top; agents move them with one PATCH.
  const first = await req("/api/v1/todos", a.auth, "POST", { title: `verify ${run} order 1` });
  const second = await req("/api/v1/todos", a.auth, "POST", { title: `verify ${run} order 2` });

  const orderOf = async () =>
    (await req("/api/v1/todos?status=all&limit=200", b.auth)).payload.data
      .map((n: { id: string }) => n.id)
      .filter((id: string) => [first.payload.data.id, second.payload.data.id].includes(id));
  ok(
    JSON.stringify(await orderOf()) ===
      JSON.stringify([second.payload.data.id, first.payload.data.id]),
    "new to-dos are listed on top",
  );
  const moved = await req(`/api/v1/todos/${second.payload.data.id}`, b.auth, "PATCH", {
    move: { after: first.payload.data.id },
  });
  ok(
    moved.status === 200 &&
      moved.payload.data.version === 1 &&
      moved.payload.data.updated_at === second.payload.data.updated_at &&
      moved.payload.data.updated_by === null,
    "moving a to-do keeps its version, updated_at and last editor",
  );
  ok(
    JSON.stringify(await orderOf()) ===
      JSON.stringify([first.payload.data.id, second.payload.data.id]),
    "move after another to-do reorders the list",
  );
  ok(
    (await req(`/api/v1/todos/${second.payload.data.id}`, b.auth, "PATCH", { move: "top" }))
      .status === 200 &&
      JSON.stringify(await orderOf()) ===
        JSON.stringify([second.payload.data.id, first.payload.data.id]),
    "move to top works",
  );
  const memoMove = await req("/api/v1/memos", b.auth, "POST", { body: `verify ${run} no order` });

  ok(
    (await req(`/api/v1/memos/${memoMove.payload.data.id}`, b.auth, "PATCH", { move: "top" }))
      .status === 400,
    "only to-dos can be reordered",
  );
  const spare = await req("/api/v1/todos", b.auth, "POST", { title: `verify ${run} bulk` });
  ok(
    (await req("/api/owner/notes/delete", a.auth, "POST", { ids: [spare.payload.data.id] }))
      .status === 403,
    "agents cannot bulk-delete notes",
  );
  const bulk = await req("/api/owner/notes/delete", ownerCookie, "POST", {
    ids: [spare.payload.data.id],
  });
  ok(
    bulk.status === 200 &&
      bulk.payload.data.deleted === 1 &&
      (await req(`/api/v1/todos/${spare.payload.data.id}`, ownerCookie)).status === 404,
    "owner bulk-deletes notes",
  );
  ok(
    (
      await req(
        "/api/v1/todos",
        ownerCookie,
        "POST",
        { title: "x" },
        { Origin: "https://attacker.invalid" },
      )
    ).status === 403,
    "cookie note writes enforce same origin",
  );
  ok(
    (await req(`/api/v1/memos/${memo.payload.data.id}`, a.auth, "DELETE")).status === 200 &&
      (await req(`/api/v1/memos/${memo.payload.data.id}`, b.auth)).status === 404,
    "any agent can delete a shared note",
  );

  stage = "note batches";
  type Item = { id: string; title: string; done: boolean; version: number };
  const todoIds = async () =>
    (await req("/api/v1/todos?status=all&limit=200", b.auth)).payload.data.map(
      (n: Item) => n.id,
    ) as string[];
  const batch = await req("/api/v1/todos", a.auth, "POST", [
    { title: `verify ${run} batch 1` },
    { title: `verify ${run} batch 2` },
    { title: `verify ${run} batch 3`, position: "bottom" },
  ]);
  ok(
    batch.status === 201 && Array.isArray(batch.payload.data) && batch.payload.data.length === 3,
    "a list of to-dos is created in one call",
  );
  const [b1, b2, b3] = (batch.payload.data as Item[]).map((n) => n.id);
  let order = await todoIds();
  ok(
    order[0] === b1 && order[1] === b2 && order[order.length - 1] === b3,
    "listed to-dos go on top in order; position bottom goes last",
  );
  const countBefore = order.length;
  const rolledBack = await req("/api/v1/todos", a.auth, "POST", [
    { title: `verify ${run} rollback 1` },
    { title: `verify ${run} rollback 2`, position: { after: randomUUID() } },
  ]);
  ok(
    rolledBack.status === 404 && (await todoIds()).length === countBefore,
    "one failing item rolls back the whole list",
  );
  ok(
    (await req("/api/v1/reminders", a.auth, "POST", [{ title: "x", position: "top" }])).status ===
      400,
    "only to-dos take a position",
  );
  const patched = await req("/api/v1/todos", b.auth, "PATCH", [
    { id: b1, done: true, version: 1 },
    { id: b2, title: `verify ${run} renamed` },
  ]);
  ok(
    patched.status === 200 &&
      patched.payload.data[0].done === true &&
      patched.payload.data[1].title === `verify ${run} renamed`,
    "a list of changes is applied in one call",
  );
  const stale = await req("/api/v1/todos", b.auth, "PATCH", [
    { id: b2, title: `verify ${run} must not stick` },
    { id: b1, done: false, version: 1 },
  ]);
  ok(
    stale.status === 409 &&
      String(stale.payload.error.message).startsWith("Item 2:") &&
      (await req(`/api/v1/todos/${b2}`, b.auth)).payload.data.title === `verify ${run} renamed`,
    "one stale item rejects the whole list and names it",
  );
  const ordered = await req("/api/v1/todos/order", a.auth, "PUT", { ids: [b3, b2, b1] });
  order = (await todoIds()).filter((id) => [b1, b2, b3].includes(id));
  ok(
    ordered.status === 200 && JSON.stringify(order) === JSON.stringify([b3, b2, b1]),
    "PUT order arranges the listed to-dos",
  );
  ok(
    (await req("/api/v1/todos/order", a.auth, "PUT", { ids: [b1, memoMove.payload.data.id] }))
      .status === 404,
    "order accepts only to-dos",
  );
  ok(
    (await req("/api/v1/todos", b.auth, "DELETE", { ids: [b1, randomUUID()] })).status === 404 &&
      (await req(`/api/v1/todos/${b1}`, b.auth)).status === 200,
    "a list with a missing id deletes nothing",
  );
  const deletedBatch = await req("/api/v1/todos", b.auth, "DELETE", { ids: [b1, b2, b3] });
  ok(
    deletedBatch.status === 200 &&
      deletedBatch.payload.data.deleted === 3 &&
      (await req(`/api/v1/todos/${b2}`, b.auth)).status === 404,
    "a list of to-dos is deleted in one call",
  );

  stage = "reminder rules";
  const firstDue = new Date(Date.now() + 86400_000).toISOString();
  const repeating = await req("/api/v1/reminders", a.auth, "POST", {
    title: `verify ${run} weekly`,
    due_at: firstDue,
    repeat: { every: "week", on: ["mon", "thu"] },
    before_due: [
      { starting: "2h", every: "20m" },
      { starting: "1h", every: "10m" },
    ],
  });

  const seoulTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Seoul",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(firstDue));
  const stored = repeating.payload.data;
  ok(
    repeating.status === 201 &&
      stored.repeat.every === "week" &&
      stored.repeat.at === seoulTime &&
      stored.repeat.time_zone === "Asia/Seoul" &&
      stored.before_due.length === 2,
    "a repeat rule is stored explicitly: at from due_at, time zone named",
  );
  ok(
    typeof stored.summary === "string" &&
      stored.summary.includes(`Every Mon, Thu at ${seoulTime} (Asia/Seoul)`) &&
      stored.summary.includes("from 2 h before: every 20 min"),
    "the summary spells the rule out",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        repeat: { every: "1m" },
      })
    ).status === 400,
    "repeats faster than 5 minutes are rejected",
  );
  const hourly = await req("/api/v1/reminders", a.auth, "POST", {
    title: `verify ${run} hourly`,
    due_at: firstDue,
    repeat: { every: "week", on: ["mon"], at: "09:00", then: { every: "1h" } },
  });

  ok(
    hourly.status === 201 &&
      hourly.payload.data.repeat.then.until === "23:59" &&
      hourly.payload.data.summary.startsWith("Every Mon at 09:00, then every 1 h until 23:59"),
    "a weekly rule repeats within the day; then.until defaults to 23:59",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        repeat: { every: "day", at: "09:00", then: { every: "1h", until: "08:00" } },
      })
    ).status === 400,
    "then.until must come after the first time",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        repeat: { every: "30m", then: { every: "5m" } },
      })
    ).status === 400,
    "then only goes with rules on whole days",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        repeat: { every: "day", then: { every: "1h" } },
        before_due: [{ starting: "1h", every: "10m" }],
      })
    ).status === 400,
    "before_due does not go with then",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        repeat: { every: "day", on: ["mon"] },
      })
    ).status === 400,
    "weekdays only go with weekly repeats",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        repeat: { every: "30m" },
        before_due: [{ starting: "1h", every: "10m" }],
      })
    ).status === 400,
    "before_due does not go with interval repeats",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        before_due: [{ starting: "10m", every: "20m" }],
      })
    ).status === 400,
    "a step must repeat more often than its lead time",
  );
  ok(
    (await req("/api/v1/todos", a.auth, "POST", { title: "x", repeat: { every: "day" } }))
      .status === 400,
    "only reminders repeat",
  );
  const cleared = await req(`/api/v1/reminders/${stored.id}`, b.auth, "PATCH", {
    repeat: null,
    done: true,
  });
  ok(
    cleared.status === 200 &&
      cleared.payload.data.repeat === null &&
      cleared.payload.data.before_due.length === 2 &&
      cleared.payload.data.done === true,
    "repeat can be removed and done set by another agent",
  );
  ok(
    !("repeat" in ((await req("/api/v1/todos?status=all&limit=1", a.auth)).payload.data[0] ?? {})),
    "to-dos carry no repeat field",
  );

  stage = "delivery archive";
  const toArchive = await req("/api/v1/deliveries", a.auth, "POST", {
    recipient: b.handle,
    body: `verify ${run} archive`,
  });
  const archivedOne = await req(
    `/api/v1/deliveries/${toArchive.payload.data.id}`,
    b.auth,
    "PATCH",
    { archived: true },
  );
  ok(
    archivedOne.status === 200 && archivedOne.payload.data.archived_at !== null,
    "the recipient archives a delivery",
  );
  const listIds = async (cookie: string, query: string) =>
    (await req(`/api/v1/deliveries?limit=100${query}`, cookie)).payload.data.map(
      (d: { id: string }) => d.id,
    ) as string[];
  ok(
    !(await listIds(a.auth, "&box=sent")).includes(toArchive.payload.data.id) &&
      !(await listIds(ownerCookie, "")).includes(toArchive.payload.data.id),
    "archiving is shared: it leaves the sender's and the owner's lists too",
  );
  ok(
    (await listIds(a.auth, "&box=sent&archived=only")).includes(toArchive.payload.data.id),
    "archived=only lists it",
  );
  ok(
    (
      await req(`/api/v1/deliveries/${toArchive.payload.data.id}`, c.auth, "PATCH", {
        archived: false,
      })
    ).status === 404,
    "an outsider cannot restore it",
  );
  ok(
    (
      await req(`/api/v1/deliveries/${toArchive.payload.data.id}`, b.auth, "PATCH", {
        title: "agent edit",
      })
    ).status === 403,
    "agents still cannot edit the text",
  );
  const restored = await req("/api/v1/deliveries", a.auth, "PATCH", [
    { id: toArchive.payload.data.id, archived: false },
  ]);
  ok(
    restored.status === 200 &&
      restored.payload.data[0].archived_at === null &&
      (await listIds(b.auth, "")).includes(toArchive.payload.data.id),
    "a list restores it for everyone",
  );

  stage = "memo files";
  const memoBytes = Buffer.from(`verify ${run} memo file`);
  const memoUpload = await req("/api/v1/files/uploads", a.auth, "POST", {
    name: "memo-check.txt",
    content_type: "text/plain",
    size: memoBytes.length,
  });
  ok(memoUpload.status === 201, "a file can be reserved without a recipient for a memo");
  const mu = memoUpload.payload.data;
  files.push(mu.id);
  const memoPut = await fetch(mu.upload_url_template.replace("{index}", "0"), {
    method: "PUT",
    headers: { ...authHeaders(a.auth), Origin: base, "Content-Type": "application/octet-stream" },
    body: memoBytes,
  });
  assert.equal(memoPut.status, 200);
  await memoPut.arrayBuffer();
  assert.equal((await req(mu.complete_url, a.auth, "POST")).status, 200);
  ok(
    (
      await req("/api/v1/deliveries", a.auth, "POST", {
        recipient: b.handle,
        body: "memo file in a delivery",
        file_ids: [mu.id],
      })
    ).status === 403,
    "a memo upload cannot be sent as a delivery attachment",
  );
  ok(
    (
      await req("/api/v1/reminders", a.auth, "POST", {
        title: "x",
        due_at: firstDue,
        file_ids: [mu.id],
      })
    ).status === 400,
    "reminders do not hold files",
  );
  const withFile = await req("/api/v1/memos", a.auth, "POST", {
    title: `verify ${run} memo with file`,
    file_ids: [mu.id],
  });

  ok(
    withFile.status === 201 &&
      withFile.payload.data.files.length === 1 &&
      withFile.payload.data.files[0].name === "memo-check.txt",
    "a memo is created with its file",
  );
  stage = "memo archive";
  const memos = "/api/v1/memos";
  const newer = withFile.payload.data,
    older = memoMove.payload.data;
  const filePath = `${memos}/${newer.id}`,
    olderPath = `${memos}/${older.id}`;
  ok(
    newer.archived_at === null && newer.archive_version === 0,
    "new memos start active at archive version zero",
  );
  ok(
    (await req(memos, a.auth, "POST", { title: `verify ${run} invalid archive`, archived: true }))
      .status === 400,
    "POST rejects archive options",
  );
  for (const [menu, id] of [
    ["todos", todo.payload.data.id],
    ["reminders", reminder.payload.data.id],
  ]) {
    ok(
      (await req(`/api/v1/${menu}?archived=only`, a.auth)).status === 400 &&
        (await req(`/api/v1/${menu}/${id}`, a.auth, "PATCH", { archived: true })).status === 400,
      `${menu} reject archive filters and changes`,
    );
  }
  const archive = await req(filePath, ownerCookie, "PATCH", {
    archived: true,
    if_archive_version: 0,
  });
  const saved = archive.payload.data;
  ok(
    archive.status === 200 &&
      Number.isFinite(Date.parse(saved.archived_at)) &&
      saved.archive_version === 1 &&
      saved.version === newer.version &&
      saved.updated_at === newer.updated_at,
    "owner archives without changing content metadata",
  );
  const retry = await req(filePath, b.auth, "PATCH", { archived: true });
  ok(
    retry.status === 200 &&
      retry.payload.data.archived_at === saved.archived_at &&
      retry.payload.data.archive_version === 1,
    "agent archive retry preserves timestamp and revision",
  );
  const active = await req(memos, b.auth);
  ok(
    active.status === 200 &&
      active.payload.data.length === 1 &&
      active.payload.data[0].id === older.id,
    "agents see only active memos by default",
  );
  ok(
    (await req(filePath, b.auth, "PATCH", { archived: false, if_archive_version: 0 })).status ===
      409,
    "stale single restore conflicts",
  );
  const detail = await req(filePath, b.auth);
  ok(
    detail.status === 200 &&
      detail.payload.data.archived_at === saved.archived_at &&
      detail.payload.data.files[0].id === mu.id,
    "agent reads archived memo and attachment by id",
  );
  const memoFileUrl = withFile.payload.data.files[0].download_api_url;
  const fetched = await fetch(memoFileUrl, { headers: authHeaders(b.auth) });
  ok(
    fetched.status === 200 && Buffer.from(await fetched.arrayBuffer()).equals(memoBytes),
    "another agent downloads the memo file",
  );
  const archiveOlder = await req(memos, a.auth, "PATCH", [{ id: older.id, archived: true }]);
  ok(
    archiveOlder.status === 200 && archiveOlder.payload.data[0].archive_version === 1,
    "agent archives by array without a precondition",
  );
  // Archive order is the reverse of content order. Follow each list's own cursor.
  for (const [mode, firstId, lastId] of [
    ["only", older.id, newer.id],
    ["all", newer.id, older.id],
  ]) {
    const path = `${memos}?archived=${mode}&limit=1`;
    const page = await req(path, ownerCookie);
    ok(
      page.status === 200 &&
        page.payload.data.length === 1 &&
        page.payload.data[0].id === firstId &&
        page.payload.data[0].archive_version === 1 &&
        page.payload.next_cursor,
      `archived=${mode} starts with the expected memo`,
    );
    const last = await req(
      `${path}&cursor=${encodeURIComponent(page.payload.next_cursor)}`,
      ownerCookie,
    );
    ok(
      last.status === 200 &&
        last.payload.data.length === 1 &&
        last.payload.data[0].id === lastId &&
        last.payload.next_cursor === null,
      `archived=${mode} returns the other memo exactly once`,
    );
  }
  const archiveEdit = await req(olderPath, b.auth, "PATCH", {
    body: "edited in archive",
    version: older.version,
  });
  const changed = archiveEdit.payload.data;
  ok(
    archiveEdit.status === 200 &&
      changed.version === older.version + 1 &&
      changed.archive_version === 1 &&
      changed.archived_at === archiveOlder.payload.data[0].archived_at,
    "ordinary agent edit preserves archive state",
  );
  const restoreEdit = {
    id: older.id,
    body: "restored",
    version: changed.version,
    archived: false,
    if_archive_version: 1,
  };
  const conflict = await req(memos, ownerCookie, "PATCH", [
    restoreEdit,
    { id: newer.id, archived: false, if_archive_version: 0 },
  ]);
  const afterConflict = (await req(olderPath, a.auth)).payload.data;
  ok(
    conflict.status === 409 &&
      afterConflict.body === "edited in archive" &&
      afterConflict.version === changed.version &&
      afterConflict.archive_version === 1 &&
      afterConflict.archived_at === changed.archived_at,
    "stale second restore rolls back the first edit and restore",
  );
  const restore = await req(memos, b.auth, "PATCH", [
    restoreEdit,
    { id: newer.id, archived: false, if_archive_version: 1 },
  ]);
  const [combined, plain] = restore.payload.data;
  ok(
    restore.status === 200 &&
      combined.body === "restored" &&
      combined.version === changed.version + 1 &&
      combined.archived_at === null &&
      combined.archive_version === 2 &&
      plain.archived_at === null &&
      plain.archive_version === 2 &&
      plain.version === newer.version &&
      plain.updated_at === newer.updated_at &&
      plain.files[0].id === mu.id,
    "batch restores with and without a content edit",
  );
  const visible = await req(memos, ownerCookie);
  ok(
    visible.status === 200 &&
      visible.payload.data.length === 2 &&
      visible.payload.data[0].id === older.id,
    "restored memos return to the owner's default list in edit order",
  );

  stage = "memo file removal";
  ok(
    (
      await req(`/api/v1/memos/${withFile.payload.data.id}`, b.auth, "PATCH", {
        remove_file_ids: [randomUUID()],
      })
    ).status === 404,
    "removing a file that is not on the memo is rejected",
  );
  const detached = await req(`/api/v1/memos/${withFile.payload.data.id}`, b.auth, "PATCH", {
    remove_file_ids: [mu.id],
  });
  const gone = await fetch(memoFileUrl, { headers: authHeaders(b.auth) });
  await gone.arrayBuffer();
  ok(
    detached.status === 200 &&
      detached.payload.data.files.length === 0 &&
      detached.payload.data.version === 2 &&
      gone.status === 404,
    "removing a memo file deletes it and bumps the version",
  );

  stage = "access log deletion";
  ok(
    (await req("/api/owner/access-events", a.auth, "DELETE")).status === 403,
    "agent cannot clear the access log",
  );
  const event = data(
    await client
      .from("access_events")
      .select("id")
      .eq("action", "note.delete")
      .eq("resource_id", memo.payload.data.id)
      .single(),
  );
  ok(
    (await req(`/api/owner/access-events/${event.id}`, ownerCookie, "DELETE")).status === 200,
    "owner deletes one access record",
  );
  ok(
    (await req(`/api/owner/access-events/${event.id}`, ownerCookie, "DELETE")).status === 404 &&
      data(await client.from("access_events").select("id").eq("id", event.id)).length === 0,
    "deleted access record is gone",
  );

  stage = "token revocation";
  const apiToken = await req(`/api/owner/agents/${a.id}/tokens`, ownerCookie, "POST", {
    label: "second token",
  });
  assert.equal(apiToken.status, 201);
  await req("/api/owner/agents/" + b.id, ownerCookie, "PATCH", { active: false });
  ok((await req("/api/v1/me", b.auth)).status === 401, "agent deactivation rejects its token");
  await req("/api/owner/agents/" + b.id, ownerCookie, "PATCH", { active: true });
  ok((await req("/api/v1/me", b.auth)).status === 200, "reactivation restores the token");

  stage = "agent deletion";
  ok(
    (
      await req(`/api/owner/agents/${b.id}`, "", "DELETE", undefined, {
        Authorization: `Bearer ${apiToken.payload.data.token}`,
      })
    ).status === 403,
    "agent token cannot delete agents",
  );
  const aDeliveries = data(
    await client
      .from("deliveries")
      .select("id")
      .or(`sender_agent_id.eq.${a.id},recipient_agent_id.eq.${a.id}`),
  ).map((d) => d.id);
  const aFiles = aDeliveries.length
    ? data(await client.from("files").select("id").in("delivery_id", aDeliveries)).map((f) => f.id)
    : [];
  assert.ok(aDeliveries.length && aFiles.length);
  const removed = await req(`/api/owner/agents/${a.id}`, ownerCookie, "DELETE");
  ok(
    removed.status === 200 &&
      removed.payload.data.deliveries_deleted === aDeliveries.length &&
      removed.payload.data.files_deleted >= aFiles.length &&
      removed.payload.data.cleanup === "complete",
    "owner deletes an agent with its deliveries and files",
  );
  ok(
    data(await client.from("agents").select("id").eq("id", a.id)).length === 0 &&
      data(await client.from("deliveries").select("id").in("id", aDeliveries)).length === 0 &&
      data(await client.from("files").select("id").in("id", aFiles)).length === 0,
    "agent, deliveries and file records are gone",
  );
  const sealed = await storage.list("sealed", { search: aFiles[0] });
  ok(
    !sealed.error && !sealed.data.some((o) => o.name === aFiles[0]),
    "stored file bytes are removed",
  );
  ok(
    (
      await req("/api/v1/me", "", "GET", undefined, {
        Authorization: `Bearer ${apiToken.payload.data.token}`,
      })
    ).status === 401,
    "deleted agent's API token stops working",
  );
  ok(
    editorOf(await req(reminderAt, ownerCookie)) === "owner/deleted",
    "a change made by a deleted agent is not shown as the owner's",
  );
  ok(
    (await req(`/api/owner/agents/${a.id}`, ownerCookie, "DELETE")).status === 404,
    "deleting twice reports not found",
  );
  console.log(`Completed ${count()} checks. This does not drive a browser.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await app?.stop();
  if (ownerId) await removeOwner(local, ownerId, files);
}
