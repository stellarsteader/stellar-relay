import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, request as forward } from "node:http";
import type { AddressInfo } from "node:net";
import {
  checker,
  createOwner,
  data,
  localSupabase,
  removeOwner,
  reportFailure,
  storedObjects,
} from "./helpers";

// Completing an upload while Storage stalls. The server code runs in this process, with a
// short time budget (the tries that must succeed have the usual one), and reaches local Supabase through a proxy that can stop answering.
const local = localSupabase();
const { client, storage } = local;
const { ok, count } = checker();
const CHUNK = 3_000_000,
  BUDGET = 4000;
type Stall = "chunk read" | "upload body" | "upload answer" | "check of the stored file";
let stalls: Stall[] = [],
  delay = 0;
/** The stalls that calls have run into. */
const reached = new Set<Stall>();

const target = new URL(process.env.SUPABASE_URL!);
const proxy = createServer((incoming, outgoing) => {
  const object = incoming.url!.startsWith("/storage/v1/object/");
  const reading = object && incoming.method === "GET";
  const uploading = object && incoming.method === "POST";
  const chunk = incoming.url!.includes("/chunks/");
  const stalled = (stall: Stall) => stalls.includes(stall) && Boolean(reached.add(stall));
  if (reading && stalled(chunk ? "chunk read" : "check of the stored file")) return;
  const upstream = forward(
    {
      host: target.hostname,
      port: target.port,
      method: incoming.method,
      path: incoming.url,
      headers: incoming.headers,
    },
    (answer) => {
      if (uploading && stalled("upload answer")) return void answer.resume();
      outgoing.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(outgoing);
    },
  );
  upstream.on("error", () => outgoing.destroy());
  outgoing.on("close", () => upstream.destroy());
  if (uploading && stalled("upload body")) {
    // Storage takes the first bytes, then nothing more.
    incoming.once("data", (bytes) => {
      upstream.write(bytes);
      incoming.pause();
    });
    return;
  }
  setTimeout(() => incoming.pipe(upstream), reading && chunk ? delay : 0);
});

let stage = "start",
  ownerId = "";
const files: string[] = [];
try {
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  process.env.SUPABASE_URL = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const { completeUpload } = await import("../../src/lib/file-relay");
  const { ApiError } = await import("../../src/lib/security");
  ownerId = (await createOwner(local, "deadline")).id;
  const actor = {
    kind: "owner",
    id: ownerId,
    ownerId,
    credentialId: ownerId,
    handle: "owner",
    timeZone: "UTC",
  } as const;
  /** An upload whose chunks have all arrived. */
  const uploaded = async () => {
    const id = randomUUID(),
      bytes = randomBytes(2 * CHUNK + 5);
    const [reserved] = data(
      await client.rpc("reserve_owner_upload", {
        p_owner_id: ownerId,
        p_limit: 1_000_000_000,
        p_id: id,
        p_agent: null,
        p_recipient: null,
        p_name: "deadline.bin",
        p_size: bytes.length,
        p_content_type: "application/octet-stream",
      }),
    ) as { reserved: boolean }[];
    assert.ok(reserved.reserved);
    files.push(id);
    for (let index = 0; index * CHUNK < bytes.length; index++) {
      const part = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
      const sha256 = createHash("sha256").update(part).digest("hex");
      const object_path = `chunks/${id}/${index}-${sha256}`;
      data(await storage.upload(object_path, part, { contentType: "application/octet-stream" }));
      const { error } = await client.from("file_upload_chunks").insert({
        owner_id: ownerId,
        file_id: id,
        part_index: index,
        object_path,
        size: part.length,
        sha256,
      });
      assert.ok(!error);
    }
    return { id, bytes };
  };
  const attempt = async (id: string, budget?: number) => {
    reached.clear();
    const began = performance.now();
    const error = await completeUpload(actor, id, budget).then(
      () => null,
      (error) => error,
    );
    return { error, ms: performance.now() - began };
  };
  /** Whether the call met the stall and its budget ended it; two budgets in a row would take longer. */
  const refused = ({ error, ms }: Awaited<ReturnType<typeof attempt>>) =>
    reached.has(stalls[0]) &&
    error instanceof ApiError &&
    error.status === 503 &&
    error.code === "storage_unavailable" &&
    ms >= BUDGET - 50 &&
    ms < BUDGET + 3000;
  const state = async (id: string) => ({
    stored: (await storedObjects(local, id)).includes(`pending/${id}`),
    completed: data(await client.from("files").select("upload_completed_at").eq("id", id).single())
      .upload_completed_at,
  });
  const finishes = async ({ id, bytes }: Awaited<ReturnType<typeof uploaded>>) => {
    stalls = [];
    delay = 0;
    const { error } = await attempt(id);
    const stored = data(await storage.download(`pending/${id}`));
    return !error && bytes.equals(Buffer.from(await stored.arrayBuffer()));
  };

  for (stage of ["chunk read", "upload body"] as const) {
    const file = await uploaded();
    stalls = [stage as Stall];
    ok(
      refused(await attempt(file.id, BUDGET)),
      `a stalled ${stage} ends as storage_unavailable in time`,
    );
    const { stored, completed } = await state(file.id);
    ok(!stored && !completed, `a stalled ${stage} leaves no final object`);
    ok(await finishes(file), `completion works once the ${stage} no longer stalls`);
  }

  stage = "upload answer";
  const file = await uploaded();
  // Three chunk reads use up most of the budget; the upload gets only what is left.
  delay = 900;
  stalls = ["upload answer", "check of the stored file"];
  ok(refused(await attempt(file.id, BUDGET)), "every phase shares one budget");
  ok(!(await state(file.id)).completed, "an upload that is never confirmed is not completed");
  ok(await finishes(file), "a retry recognizes the file that Storage did keep");

  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  if (ownerId) await removeOwner(local, ownerId, files);
  proxy.closeAllConnections();
  proxy.close();
}
