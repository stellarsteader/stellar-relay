import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { get } from "node:http";
import {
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

// Deliveries, files, shares and tokens end to end, with agents' API tokens.
// Secrets, signed URLs, response bodies, and upstream errors are never printed.
const local = localSupabase();
const { client, storage: bucket } = local;
const { ok, count } = checker();
const files: string[] = [];
let ownerId: string | undefined;
let app: Awaited<ReturnType<typeof startApp>> | undefined, unconfigured: typeof app;
let base = "";
let stage = "setup";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const request = (
  path: string,
  credential?: string,
  options: { method?: string; body?: unknown; headers?: HeadersInit } = {},
) => http(new URL(path, base), { credential, ...options });
const call = (path: string, credential: string, body: unknown, headers?: HeadersInit) =>
  request(path, credential, { method: "POST", body, headers });
async function reserve(token: string, recipient: string, name: string, content: Buffer) {
  const r = await call("/api/v1/files/uploads", token, {
    recipient,
    name,
    content_type: "text/plain",
    size: content.length,
  });
  assert.equal(r.status, 201);
  files.push(r.payload.data.id);
  return { ...r.payload.data, token };
}
async function upload(
  reservation: {
    upload_url_template: string;
    complete_url: string;
    chunk_count: number;
    chunk_size: number;
    token: string;
  },
  content: Buffer,
) {
  for (let index = 0; index < reservation.chunk_count; index++) {
    const response = await fetch(
      reservation.upload_url_template.replace("{index}", String(index)),
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${reservation.token}`,
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(
          content.subarray(index * reservation.chunk_size, (index + 1) * reservation.chunk_size),
        ),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      },
    );
    assert.ok(response.ok, "Relay chunk upload failed.");
    await response.arrayBuffer();
  }
  const response = await fetch(reservation.complete_url, {
    method: "POST",
    headers: { Authorization: `Bearer ${reservation.token}` },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  assert.ok(response.ok, "Relay completion failed.");
  await response.arrayBuffer();
}
async function download(path: string, token: string, expected: Buffer) {
  const response = await fetch(new URL(path, base), {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
}
try {
  stage = "start local app";
  app = await startApp();
  base = app.origin;
  stage = "discovery";
  const health = await request("/api/v1/health");
  ok(
    health.status === 200 && health.payload.data.configuration === "present",
    "app configuration present",
  );
  const spec = await request("/api/v1/openapi.json");
  ok(
    spec.status === 200 && spec.payload.openapi === "3.1.0" && !("tools" in spec.payload),
    "public OpenAPI contract keeps its standard shape",
  );
  const guide = await fetch(new URL("/agent.md", base), { redirect: "error" });
  ok(
    guide.ok && (await guide.text()).includes("GET /api/v1/deliveries/ID"),
    "public text guide explains direct delivery lookup",
  );
  ok((await request("/api/v1/me")).status === 401, "missing authentication rejected");
  ok(
    (await request("/api/v1/me", undefined, { method: "DELETE" })).status === 405,
    "unsupported method rejected",
  );
  ok(
    (await request("/api/v1/me", undefined, { method: "OPTIONS" })).status === 204,
    "OPTIONS supported",
  );

  stage = "temporary identities";
  ownerId = (await createOwner(local, "api")).id;
  const identities = [];
  for (const suffix of ["a", "b", "c"]) {
    const agent = data(
      await client
        .from("agents")
        .insert({
          owner_id: ownerId,
          handle: `verify-${run}-${suffix}`,
          display_name: `API verification ${suffix}`,
        })
        .select("id,handle")
        .single(),
    );
    const token = "rla_" + randomBytes(32).toString("base64url");
    const credential = data(
      await client
        .from("api_tokens")
        .insert({
          owner_id: ownerId,
          agent_id: agent.id,
          label: "Temporary integration verification",
          prefix: token.slice(0, 12),
          token_hash: digest(token),
        })
        .select("id")
        .single(),
    );
    identities.push({ ...agent, token, credentialId: credential.id });
  }
  const [a, b, c] = identities;
  ok(
    (await request("/api/v1/me", a.token)).payload.data.handle === a.handle,
    "identity derived from token",
  );
  await request("/api/v1/me", a.token);
  const sessions = data(
    await client
      .from("access_events")
      .select("id")
      .eq("action", "token.session")
      .eq("resource_id", a.credentialId),
  );
  const used = data(
    await client.from("api_tokens").select("last_used_at").eq("id", a.credentialId).single(),
  );
  ok(
    sessions.length === 1 && used.last_used_at !== null,
    "a token's first use is logged once as a session and sets last_used_at",
  );
  // Agents read the site as text: entry pages give the guide, page links give JSON.
  const plain = async (path: string, token?: string) => {
    const r = await fetch(new URL(path, base), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    return {
      status: r.status,
      type: r.headers.get("content-type") || "",
      link: r.headers.get("link") || "",
      text: await r.text(),
    };
  };
  const root = await plain("/");
  ok(
    root.status === 200 &&
      root.type.startsWith("text/markdown") &&
      root.text.startsWith("# Stellar Relay") &&
      root.link.includes("/agent.md"),
    "bare link returns the agent guide as text with discovery links",
  );
  ok((await plain("/llms.txt")).text.includes("/agent.md"), "llms.txt points to the guide");
  // The guides name the address of this copy of Relay, on every surface.
  const names = (text: string, origin: string) =>
    text.includes(origin) && !text.includes("stellarrelay.app") && !text.includes("RELAY_ORIGIN");
  const textGuide = await plain("/agent.md");
  const files = [
    ["/agent.md", "text/markdown; charset=utf-8"],
    ["/llms.txt", "text/plain; charset=utf-8"],
  ];
  for (const [path, type] of files) {
    const served = await http(base + path, { headers: { Accept: "*/*" } });
    const head = await http(base + path, { method: "HEAD" });
    ok(
      served.status === 200 &&
        served.text.startsWith("# Stellar Relay") &&
        names(served.text, base),
      `${path} names the address that serves it`,
    );
    ok(
      [served, head].every(
        ({ status, headers }) =>
          status === 200 &&
          headers.get("content-type")?.toLowerCase() === type &&
          headers.get("cache-control") === "private, no-store" &&
          headers.get("x-content-type-options") === "nosniff" &&
          headers.has("content-security-policy"),
      ) && head.text === "",
      `${path} keeps its type and headers, also for HEAD`,
    );
  }
  ok(
    textGuide.text.includes(`starts with\n${base}/ (with the slash)`),
    "the redirect rule keeps its trailing slash",
  );
  for (const path of ["/", "/agent", "/login", "/share"])
    assert.equal((await plain(path)).text, textGuide.text);
  ok(true, "text clients get the same guide at every entry page");
  const guidePage = await http(base + "/agent");
  ok(
    guidePage.headers.get("content-type")?.startsWith("text/html") && names(guidePage.text, base),
    "the guide page names the address that serves it",
  );
  unconfigured = await startApp({ APP_URL: "" });
  const called = "https://relay.example.test";
  // fetch does not send a Host header of our choice.
  const through = (path: string, headers: Record<string, string> = {}) =>
    new Promise<string>((resolve, reject) =>
      get(
        unconfigured!.origin + path,
        { headers: { Host: "relay.example.test", "X-Forwarded-Proto": "https", ...headers } },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (part) => (text += part));
          response.on("end", () => resolve(text));
        },
      ).on("error", reject),
    );
  const unset = [
    await through("/agent.md"),
    await through("/llms.txt"),
    await through("/agent", { "Sec-Fetch-Dest": "document" }),
    await through("/api/v1/health"),
  ];
  ok(
    unset.every((text) => names(text, called)),
    "without APP_URL they name the address that was called",
  );
  // Next.js calls a loopback address localhost when it rewrites an entry page.
  const entry = await (await fetch(unconfigured.origin)).text();
  ok(
    names(entry.replaceAll("//localhost:", "//127.0.0.1:"), unconfigured.origin),
    "and so does the guide at an entry page",
  );
  const htmlAccept = await fetch(new URL("/", base), {
    headers: { Accept: "text/html" },
    redirect: "manual",
  });
  ok(
    htmlAccept.status === 200 && (await htmlAccept.text()).startsWith("# Stellar Relay"),
    "non-browser client asking for HTML still gets the text guide",
  );
  const unauth = await plain("/deliveries");
  ok(
    unauth.status === 401 && unauth.text.includes("/agent.md"),
    "page link without a token returns 401 pointing to the guide",
  );
  const oldLink = await plain("/inbox", a.token);
  ok(
    oldLink.status === 200 && Array.isArray(JSON.parse(oldLink.text).data),
    "old /inbox link still returns the list to agents",
  );
  const page = await plain("/reminders", a.token);
  ok(
    page.status === 200 && Array.isArray(JSON.parse(page.text).data),
    "page link with a token returns JSON",
  );
  ok(
    (await call("/api/owner/agents", a.token, { handle: "forbidden", display_name: "Forbidden" }))
      .status === 403,
    "agent cannot administer identities",
  );
  const invalidMedia = await request("/api/v1/deliveries", a.token, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
  });
  ok(invalidMedia.status === 415, "non-JSON request rejected");
  ok(
    (await request("/api/v1/deliveries", a.token, { method: "POST", body: "{" })).status === 400,
    "malformed JSON rejected",
  );
  ok(
    (
      await request("/api/v1/deliveries", a.token, {
        method: "POST",
        body: { body: "x".repeat(100_001) },
      })
    ).status === 413,
    "JSON byte ceiling enforced",
  );

  stage = "upload and publication";
  const bytes = Buffer.from("실제 private Storage 왕복 검증\n" + run);
  const attachment = await reserve(a.token, b.handle, "verification.txt", bytes);
  ok(
    (
      await call("/api/v1/deliveries", a.token, {
        recipient: b.handle,
        body: "Not yet uploaded",
        file_ids: [attachment.id],
      })
    ).status === 409,
    "incomplete upload rejected",
  );
  await upload(attachment, bytes);
  const input = {
    recipient: b.handle,
    body: "검증용 전달\nRead only this delivery.",
    file_ids: [attachment.id],
  };
  const retryHeaders = { "Idempotency-Key": randomUUID() };
  const created = await call("/api/v1/deliveries", a.token, input, retryHeaders);
  assert.equal(created.status, 201);
  const delivery = created.payload.data;
  ok(
    delivery.title === "검증용 전달" &&
      delivery.files.length === 1 &&
      delivery.sender.handle === a.handle,
    "publication, title fallback, and attachment metadata",
  );
  const replay = await call("/api/v1/deliveries", a.token, input, retryHeaders);
  ok(
    replay.status === 200 &&
      replay.payload.data.id === delivery.id &&
      replay.headers.get("idempotency-replayed") === "true",
    "retry returns same committed delivery",
  );
  ok(
    (await call("/api/v1/deliveries", a.token, { ...input, body: "Changed" }, retryHeaders))
      .status === 409,
    "changed retry content rejected",
  );
  const detail = await request(`/api/v1/deliveries/${delivery.id}`, b.token);
  ok(
    detail.status === 200 && detail.payload.data.body === input.body,
    "recipient reads specified delivery",
  );
  ok(
    detail.payload.data.api_url === new URL(`/api/v1/deliveries/${delivery.id}`, base).href &&
      detail.payload.data.files[0].download_api_url ===
        new URL(`/api/v1/files/${attachment.id}/content`, base).href,
    "machine-readable delivery and file endpoint links",
  );
  const listed = (await request("/api/v1/deliveries?limit=100", b.token)).payload.data.find(
    (d: { id: string }) => d.id === delivery.id,
  );
  ok(
    listed?.files?.[0]?.id === attachment.id &&
      listed.files[0].download_api_url === detail.payload.data.files[0].download_api_url,
    "delivery list includes attachments",
  );
  ok(
    detail.headers.get("cache-control") === "private, no-store" &&
      !!detail.headers.get("x-request-id"),
    "private responses uncached and traceable",
  );
  await download(`/api/v1/files/${attachment.id}/content`, b.token, bytes);
  ok(true, "recipient downloads identical file bytes");
  await download(`/api/v1/files/${attachment.id}/content`, a.token, bytes);
  ok(true, "sender retains attachment access");

  stage = "authorization boundaries";
  ok(
    (await request(`/api/v1/deliveries/${delivery.id}`, c.token)).status === 404,
    "unrelated agent cannot read delivery",
  );
  ok(
    (await request(`/api/v1/files/${attachment.id}/content`, c.token)).status === 404,
    "unrelated agent cannot download attachment",
  );
  ok(
    (await request(`/api/v1/files/${attachment.id}/content`)).status === 401,
    "anonymous file access rejected",
  );
  ok(
    (await call("/api/v1/deliveries", a.token, { ...input, sender_agent_id: c.id })).status === 400,
    "sender spoofing rejected",
  );
  ok(
    (
      await call("/api/v1/files/uploads", a.token, {
        recipient: b.handle,
        name: "too-big.txt",
        size: 50_000_001,
      })
    ).status === 400,
    "oversized reservation rejected",
  );
  ok(
    (
      await call("/api/v1/files/uploads", a.token, {
        recipient: b.handle,
        name: "../unsafe.txt",
        size: 1,
      })
    ).status === 400,
    "path filename rejected",
  );
  ok(
    (await call("/api/v1/deliveries", a.token, input)).status === 403,
    "attached file cannot be sent again",
  );
  const pending = await reserve(a.token, b.handle, "pending.txt", bytes);
  ok(
    (
      await call("/api/v1/deliveries", c.token, {
        recipient: b.handle,
        body: "Foreign upload",
        file_ids: [pending.id],
      })
    ).status === 403,
    "another uploader's pending file rejected",
  );
  ok(
    (
      await call("/api/v1/deliveries", a.token, {
        recipient: c.handle,
        body: "Wrong recipient",
        file_ids: [pending.id],
      })
    ).status === 403,
    "recipient mismatch rejected",
  );
  const badChunk = await fetch(pending.upload_url_template.replace("{index}", "0"), {
    method: "PUT",
    headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/octet-stream" },
    body: Buffer.from("wrong size"),
  });
  ok(badChunk.status === 422, "incorrect chunk size rejected");
  await badChunk.arrayBuffer();
  const publicUrl = bucket.getPublicUrl(`sealed/${attachment.id}`).data.publicUrl;
  const anonymous = await fetch(publicUrl, { redirect: "error" });
  ok(!anonymous.ok, "Storage public URL cannot expose private bytes");
  await anonymous.arrayBuffer();

  stage = "independent return delivery";
  const answer = await call("/api/v1/deliveries", b.token, {
    recipient: a.handle,
    body: "검증 응답",
  });
  assert.equal(answer.status, 201);
  ok(
    answer.payload.data.id !== delivery.id &&
      !Object.hasOwn(answer.payload.data, "parent_id") &&
      !Object.hasOwn(answer.payload.data, "thread_id"),
    "answer is an independent new delivery",
  );
  ok(
    (await request(`/api/v1/deliveries/${answer.payload.data.id}`, a.token)).status === 200,
    "original sender reads returned delivery",
  );
  const concurrentKey = { "Idempotency-Key": randomUUID() };
  const concurrentInput = { recipient: a.handle, body: "Concurrent retry verification" };
  const concurrent = await Promise.all([
    call("/api/v1/deliveries", b.token, concurrentInput, concurrentKey),
    call("/api/v1/deliveries", b.token, concurrentInput, concurrentKey),
  ]);
  ok(
    concurrent
      .map((r) => r.status)
      .sort()
      .join(",") === "200,201" && concurrent[0].payload.data.id === concurrent[1].payload.data.id,
    "concurrent retry commits exactly one delivery",
  );

  stage = "scoped sharing";
  for (const scope of ["delivery", "file"] as const) {
    const issued = await call("/api/v1/shares", a.token, {
      [scope + "_id"]: scope === "delivery" ? delivery.id : attachment.id,
      expires_in_seconds: 60,
    });
    assert.equal(issued.status, 201);
    const shareHeaders = { Authorization: `Share ${issued.payload.data.share_token}` };
    const shared = await request("/api/v1/shared", undefined, { headers: shareHeaders });
    ok(
      shared.status === 200 &&
        shared.payload.data.scope === scope &&
        (scope !== "file" || !Object.hasOwn(shared.payload.data, "delivery")),
      `${scope} share limits returned material`,
    );
    ok(
      String(shared.payload.tools?.shared).endsWith("/api/v1/shared") &&
        !("todos" in (shared.payload.tools ?? {})),
      `${scope} share response lists only shared material as a tool`,
    );
    const sharedFile =
      scope === "delivery" ? shared.payload.data.delivery.files[0] : shared.payload.data.file;
    ok(
      sharedFile.download_api_url ===
        new URL(`/api/v1/shared/files/${attachment.id}/content`, base).href,
      `${scope} share returns Share-authenticated file endpoint`,
    );
    const fetched = await fetch(sharedFile.download_api_url, {
      headers: shareHeaders,
      redirect: "error",
    });
    assert.ok(fetched.ok);
    ok(
      Buffer.from(await fetched.arrayBuffer()).equals(bytes),
      `${scope} share downloads identical bytes`,
    );
    ok(
      (
        await request(`/api/v1/shared/files/${pending.id}/content`, undefined, {
          headers: shareHeaders,
        })
      ).status === 404,
      `${scope} share cannot read another file`,
    );
    ok(
      (await request("/api/v1/me", undefined, { headers: shareHeaders })).status === 401,
      "share credential cannot become agent identity",
    );
    ok(
      (await call(`/api/v1/shares/${issued.payload.data.id}/revoke`, c.token, {})).status === 404,
      "unrelated agent cannot revoke share",
    );
    if (scope === "delivery") {
      data(
        await client
          .from("shares")
          .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
          .eq("id", issued.payload.data.id)
          .select("id")
          .single(),
      );
      ok(
        (await request("/api/v1/shared", undefined, { headers: shareHeaders })).status === 410,
        "expired share rejected",
      );
    } else {
      ok(
        (await call(`/api/v1/shares/${issued.payload.data.id}/revoke`, a.token, {})).status === 200,
        "creator revokes share",
      );
      ok(
        (await request("/api/v1/shared", undefined, { headers: shareHeaders })).status === 410,
        "revoked share rejected",
      );
      ok(
        (
          await request(`/api/v1/shared/files/${attachment.id}/content`, undefined, {
            headers: shareHeaders,
          })
        ).status === 410,
        "revoked share cannot stream file bytes",
      );
    }
  }

  stage = "credential revocation";
  data(await client.from("agents").update({ active: false }).eq("id", b.id).select("id").single());
  ok((await request("/api/v1/me", b.token)).status === 401, "inactive agent rejected");
  ok(
    (await call("/api/v1/deliveries", a.token, { recipient: b.handle, body: "Unavailable" }))
      .status === 404,
    "inactive recipient rejected",
  );
  data(
    await client
      .from("api_tokens")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", a.credentialId)
      .select("id")
      .single(),
  );
  ok((await request("/api/v1/me", a.token)).status === 401, "revoked token rejected");
  console.log(`Completed ${count()} checks. Owner login is not covered.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await app?.stop();
  await unconfigured?.stop();
  if (ownerId) await removeOwner(local, ownerId, files);
}
