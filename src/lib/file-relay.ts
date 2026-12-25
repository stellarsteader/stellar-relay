import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { config, db } from "./config";
import { Actor, ApiError, checked, audit } from "./security";
import { visibleName } from "./file-name";
import { UPLOAD_CHUNK_BYTES } from "./validation";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function uploadInstructions(id: string, size: number) {
  return {
    data: {
      id,
      upload_url_template: `${config().appUrl}/api/v1/files/${id}/chunks/{index}`,
      complete_url: `${config().appUrl}/api/v1/files/${id}/complete`,
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      chunk_size: UPLOAD_CHUNK_BYTES,
      chunk_count: Math.ceil(size / UPLOAD_CHUNK_BYTES),
      expires_in_seconds: 7200,
      max_bytes: 50_000_000,
    },
  };
}
async function pendingFile(actor: Actor, id: string, client = db()) {
  const file = checked(
    await client.from("files").select("*").eq("owner_id", actor.ownerId).eq("id", id).maybeSingle(),
  );
  if (
    !file ||
    file.owner_id !== actor.ownerId ||
    file.status !== "pending" ||
    file.upload_mode !== "relay" ||
    Date.parse(file.expires_at) <= Date.now() ||
    file.uploader_agent_id !== (actor.kind === "agent" ? actor.id : null) ||
    file.uploader_owner_id !== (actor.kind === "owner" ? actor.id : null)
  )
    throw new ApiError(404, "not_found", "Pending upload not found or access is not permitted.");
  return file;
}
export async function ensureStorageFileActive(ownerId: string, id: string, path: string) {
  const [deletion, file] = await Promise.all([
    db()
      .from("owner_deletions")
      .select("owner_id")
      .eq("owner_id", ownerId)
      .maybeSingle()
      .then(checked),
    db()
      .from("files")
      .select("id")
      .eq("owner_id", ownerId)
      .eq("id", id)
      .maybeSingle()
      .then(checked),
  ]);
  if (!deletion && file) return;
  checked(await db().storage.from(config().bucket).remove([path]));
  throw new ApiError(404, "not_found", "The file is no longer available.");
}
async function readChunk(request: Request, expected: number) {
  if (
    request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !==
    "application/octet-stream"
  )
    throw new ApiError(
      415,
      "unsupported_media_type",
      "Send raw chunk bytes as application/octet-stream.",
    );
  if (Number(request.headers.get("content-length") || 0) > UPLOAD_CHUNK_BYTES)
    throw new ApiError(413, "chunk_too_large", "Each chunk may contain at most 3,000,000 bytes.");
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, "missing_body", "Chunk bytes are required.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > expected || size > UPLOAD_CHUNK_BYTES) {
      await reader.cancel();
      throw new ApiError(413, "chunk_too_large", "The chunk exceeds its reserved size.");
    }
    chunks.push(value);
  }
  if (size !== expected)
    throw new ApiError(
      422,
      "chunk_size_mismatch",
      "Send the exact reserved byte range for this chunk.",
    );
  return Buffer.concat(chunks);
}
export async function putUploadChunk(actor: Actor, id: string, index: number, request: Request) {
  const file = await pendingFile(actor, id);
  const count = Math.ceil(file.size / UPLOAD_CHUNK_BYTES);
  if (!Number.isInteger(index) || index < 0 || index >= count)
    throw new ApiError(400, "invalid_chunk", "Chunk index is outside this upload.");
  const expected = Math.min(UPLOAD_CHUNK_BYTES, file.size - index * UPLOAD_CHUNK_BYTES);
  const bytes = await readChunk(request, expected);
  const sha256 = digest(bytes);
  const previous = checked(
    await db()
      .from("file_upload_chunks")
      .select("sha256")
      .eq("owner_id", actor.ownerId)
      .eq("file_id", id)
      .eq("part_index", index)
      .maybeSingle(),
  );
  if (previous) {
    if (previous.sha256 !== sha256)
      throw new ApiError(
        409,
        "chunk_conflict",
        "This chunk was already uploaded with different bytes.",
      );
    return { data: { id, index, received_bytes: expected } };
  }
  if (file.upload_completed_at)
    throw new ApiError(409, "upload_complete", "This upload is already complete.");
  // Content-addressed, immutable candidates prevent concurrent retries from replacing accepted bytes.
  const path = `chunks/${id}/${index}-${sha256}`;
  const storage = db().storage.from(config().bucket);
  const stored = await storage.upload(path, bytes, {
    contentType: "application/octet-stream",
    upsert: false,
  });
  if (stored.error) {
    const info = await storage.info(path);
    if (!info.data || Number(info.data.size ?? info.data.metadata?.size) !== expected)
      throw new ApiError(
        503,
        "storage_unavailable",
        "Could not store the chunk. Retry with the same bytes.",
      );
  }
  const inserted = await db().from("file_upload_chunks").insert({
    owner_id: actor.ownerId,
    file_id: id,
    part_index: index,
    size: expected,
    sha256,
    object_path: path,
  });
  if (inserted.error) {
    const accepted = checked(
      await db()
        .from("file_upload_chunks")
        .select("sha256")
        .eq("owner_id", actor.ownerId)
        .eq("file_id", id)
        .eq("part_index", index)
        .maybeSingle(),
    );
    if (!accepted) {
      await ensureStorageFileActive(actor.ownerId, id, path);
      throw new ApiError(
        503,
        "service_unavailable",
        "Could not confirm the chunk. Retry with the same bytes.",
      );
    }
    if (accepted.sha256 !== sha256) {
      await storage.remove([path]);
      throw new ApiError(
        409,
        "chunk_conflict",
        "This chunk was already uploaded with different bytes.",
      );
    }
  }
  return { data: { id, index, received_bytes: expected } };
}
/** Time for one whole completion: just under the route's maxDuration, which only some hosts enforce. */
const COMPLETION_MS = 290_000;
type Part = { object_path: string; size: number; sha256: string };
type Storage = ReturnType<ReturnType<typeof db>["storage"]["from"]>;
/**
 * The chunks' bytes in order as one stream, which holds one chunk at a time:
 * each is read when Storage is ready for it, and checked before it is passed
 * on. failure() is what stopped the stream, if anything did.
 */
function joinParts(storage: Storage, parts: Part[]) {
  let index = 0,
    failure: unknown;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const part = parts[index++];
        if (!part) return controller.close();
        try {
          const object = await storage.download(part.object_path);
          if (object.error || !object.data)
            throw new ApiError(
              503,
              "storage_unavailable",
              "A chunk could not be read. Retry completion.",
            );
          const bytes = new Uint8Array(await object.data.arrayBuffer());
          if (bytes.length !== part.size || digest(bytes) !== part.sha256)
            throw new ApiError(
              422,
              "chunk_integrity_error",
              "A chunk failed verification. Start a new upload.",
            );
          controller.enqueue(bytes);
        } catch (error) {
          controller.error((failure = error));
        }
      },
    },
    { highWaterMark: 0 },
  );
  return { body, failure: () => failure };
}
/** Whether the object at path consists of exactly these chunks: an earlier attempt already stored it. */
async function holdsParts(storage: Storage, path: string, parts: Part[]) {
  const { data } = await storage.download(path).asStream();
  if (!data) return false;
  let index = 0,
    left = parts[0].size,
    hash = createHash("sha256");
  for await (let bytes of data as unknown as AsyncIterable<Uint8Array>) {
    while (bytes.length) {
      if (index === parts.length) return false;
      hash.update(bytes.subarray(0, left));
      const used = Math.min(left, bytes.length);
      bytes = bytes.subarray(used);
      if ((left -= used)) continue;
      if (hash.digest("hex") !== parts[index].sha256) return false;
      hash = createHash("sha256");
      left = parts[++index]?.size ?? 0;
    }
  }
  return index === parts.length;
}
export async function completeUpload(actor: Actor, id: string, budget = COMPLETION_MS) {
  // One signal for every call, so that a stalled one cannot hold the request. The reads need
  // one anyway: Next.js copies the body of a GET without a signal, which would keep the bytes
  // in memory and leave a read that stops early waiting.
  const client = db(AbortSignal.timeout(budget));
  const file = await pendingFile(actor, id, client);
  if (file.upload_completed_at) return { data: { id, complete: true } };
  const parts =
    checked(
      await client
        .from("file_upload_chunks")
        .select("*")
        .eq("owner_id", actor.ownerId)
        .eq("file_id", id)
        .order("part_index"),
    ) ?? [];
  if (
    parts.length !== Math.ceil(file.size / UPLOAD_CHUNK_BYTES) ||
    parts.some((p, i) => p.part_index !== i)
  )
    throw new ApiError(409, "upload_incomplete", "Upload every chunk before completing this file.");
  if (parts.reduce((total, part) => total + part.size, 0) !== file.size)
    throw new ApiError(422, "file_size_mismatch", "Uploaded bytes do not match the reservation.");
  const storage = client.storage.from(config().bucket);
  const joined = joinParts(storage, parts);
  // With the length declared, Storage keeps nothing of a body that stops early.
  const uploaded = await storage.upload(file.object_path, joined.body, {
    contentType: file.content_type,
    upsert: false,
    duplex: "half",
    headers: { "content-length": String(file.size) },
  });
  if (joined.failure()) throw joined.failure();
  if (uploaded.error && !(await holdsParts(storage, file.object_path, parts).catch(() => false)))
    throw new ApiError(
      503,
      "storage_unavailable",
      "Could not finalize the file. Retry completion.",
    );
  const updated = await client
    .from("files")
    .update({ upload_completed_at: new Date().toISOString() })
    .eq("owner_id", actor.ownerId)
    .eq("id", id)
    .eq("status", "pending")
    .select("id");
  if (!updated.data?.length) await ensureStorageFileActive(actor.ownerId, id, file.object_path);
  checked(updated);
  await audit(actor, "file.complete", id);
  return { data: { id, complete: true } };
}
/** Drops the staging copies of files that were just attached. Best effort: the daily cleanup takes what is left. */
export async function clearStaging(ownerId: string, files: { id: string; object_path: string }[]) {
  if (!files.length) return;
  try {
    await db()
      .storage.from(config().bucket)
      .remove(files.map((file) => file.object_path));
    await cleanupUploadChunks(
      ownerId,
      files.map((file) => file.id),
    );
  } catch {
    /* the attachment itself is already committed */
  }
}
async function cleanupUploadChunks(ownerId: string, ids: string[]) {
  const rows =
    checked(
      await db()
        .from("file_upload_chunks")
        .select("object_path")
        .eq("owner_id", ownerId)
        .in("file_id", ids),
    ) ?? [];
  if (rows.length)
    checked(
      await db()
        .storage.from(config().bucket)
        .remove(rows.map((r) => r.object_path)),
    );
  checked(
    await db().from("file_upload_chunks").delete().eq("owner_id", ownerId).in("file_id", ids),
  );
}
export async function streamFile(
  file: { id: string; object_path: string; name: string; size: number },
  head = false,
) {
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(visibleName(file.name)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`,
    "Content-Length": String(file.size),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  });
  if (head) return new NextResponse(null, { headers });
  const signed = checked(
    await db().storage.from(config().bucket).createSignedUrl(file.object_path, 60),
  );
  if (!signed) throw new ApiError(503, "storage_unavailable", "The file could not be opened.");
  const upstream = await fetch(signed.signedUrl, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(290_000),
  });
  if (!upstream.ok || !upstream.body)
    throw new ApiError(503, "storage_unavailable", "The file could not be opened.");
  return new NextResponse(upstream.body, { headers });
}
