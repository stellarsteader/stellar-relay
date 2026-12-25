import "server-only";
import { randomUUID } from "node:crypto";
import { db, config } from "./config";
import { Actor, ApiError, audit, auditMany, checked, hash } from "./security";
import { batches } from "./delivery-delete";
import { clearStaging, ensureStorageFileActive } from "./file-relay";
import { newestFirst } from "./page";
import { uuid, type PageQuery, type PreparedDelivery } from "./validation";

const deliverySelect =
  "id,title,body,created_at,edited_at,archived_at,sender_agent_id,sender_owner_id,recipient_agent_id,sender:agents!deliveries_sender_agent_id_fkey(handle,display_name),recipient:agents!deliveries_recipient_agent_id_fkey(handle,display_name)";
const fileSelect = "id,name,size,content_type,created_at,delivery_id";
function fileData<T extends { id: string }>(file: T) {
  return {
    ...file,
    download_api_url: `${config().appUrl}/api/v1/files/${file.id}/content`,
  };
}
export async function recipient(ownerId: string, handle: string) {
  const row = checked(
    await db()
      .from("agents")
      .select("id,handle,display_name")
      .eq("owner_id", ownerId)
      .eq("handle", handle)
      .eq("active", true)
      .maybeSingle(),
  );
  if (!row) throw new ApiError(404, "recipient_not_found", "No active recipient has that handle.");
  return row;
}
export async function deliveryAccess(actor: Actor, id: string) {
  uuid.parse(id);
  const row = checked(
    await db()
      .from("deliveries")
      .select(deliverySelect)
      .eq("owner_id", actor.ownerId)
      .eq("sender.owner_id", actor.ownerId)
      .eq("recipient.owner_id", actor.ownerId)
      .eq("id", id)
      .maybeSingle(),
  );
  return permitted(actor, id, row);
}
/** The row, if the actor may read it: the owner, its sender or its recipient. Otherwise logs the denial and answers 404. */
async function permitted<T extends { sender_agent_id: string | null; recipient_agent_id: string }>(
  actor: Actor,
  id: string,
  row: T | null | undefined,
): Promise<T> {
  if (
    !row ||
    (actor.kind !== "owner" &&
      row.sender_agent_id !== actor.id &&
      row.recipient_agent_id !== actor.id)
  ) {
    await audit(actor, "delivery.read", id, "denied");
    throw new ApiError(404, "not_found", "Delivery not found or access is not permitted.");
  }
  return row;
}
// Only the owner edits a delivery's text. Attachments, sender and recipient
// never change. Archiving is shared and open to anyone who can read it.
export async function updateDelivery(
  actor: Actor,
  id: string,
  input: { title?: string; body?: string; archived?: boolean },
) {
  const { archived, ...text } = input;
  if (Object.keys(text).length && actor.kind !== "owner")
    throw new ApiError(
      403,
      "forbidden",
      "Only the owner can edit a delivery's title or body. Anyone who can read it may set archived.",
    );
  await deliveryAccess(actor, id);
  if (Object.keys(text).length) {
    checked(
      await db()
        .from("deliveries")
        .update({ ...text, edited_at: new Date().toISOString() })
        .eq("owner_id", actor.ownerId)
        .eq("id", id),
    );
    await audit(actor, "delivery.update", id);
  }
  if (archived !== undefined) await archiveDeliveries(actor, [{ id, archived }]);
  return { data: await deliveryData(actor.ownerId, id) };
}
/** Archives or restores deliveries for everyone. Every id must be readable by the caller, or nothing changes. */
export async function archiveDeliveries(actor: Actor, items: { id: string; archived: boolean }[]) {
  // Batches stay under the data service's URL length limit.
  for (const ids of batches(items.map((i) => i.id))) {
    const rows =
      checked(
        await db()
          .from("deliveries")
          .select("id,sender_agent_id,recipient_agent_id")
          .eq("owner_id", actor.ownerId)
          .in("id", ids),
      ) ?? [];
    const found = new Map(rows.map((row) => [row.id, row]));
    for (const id of ids) await permitted(actor, id, found.get(id.toLowerCase()));
  }
  const now = new Date().toISOString();
  const on = items.filter((i) => i.archived).map((i) => i.id),
    off = items.filter((i) => !i.archived).map((i) => i.id);
  // Already archived deliveries keep their original archived_at.
  if (on.length)
    checked(
      await db()
        .from("deliveries")
        .update({ archived_at: now })
        .eq("owner_id", actor.ownerId)
        .in("id", on)
        .is("archived_at", null),
    );
  if (off.length)
    checked(
      await db()
        .from("deliveries")
        .update({ archived_at: null })
        .eq("owner_id", actor.ownerId)
        .in("id", off),
    );
  if (on.length) await auditMany(actor, "delivery.archive", on);
  if (off.length) await auditMany(actor, "delivery.unarchive", off);
  return items.map((i) => i.id);
}
export async function deliveryData(ownerId: string, id: string) {
  const row = checked(
    await db()
      .from("deliveries")
      .select(deliverySelect)
      .eq("owner_id", ownerId)
      .eq("sender.owner_id", ownerId)
      .eq("recipient.owner_id", ownerId)
      .eq("id", id)
      .single(),
  );
  const files = checked(
    await db()
      .from("files")
      .select(fileSelect)
      .eq("owner_id", ownerId)
      .eq("delivery_id", id)
      .eq("status", "attached")
      .order("created_at")
      .order("id"),
  );
  return {
    ...row,
    files: (files ?? []).map(fileData),
    web_url: `${config().appUrl}/deliveries/${id}`,
    api_url: `${config().appUrl}/api/v1/deliveries/${id}`,
  };
}
/** deliveryData for many ids, in the given order. A batch's attachments (at most 10 each) fit the data service's 1000-row limit. */
export async function deliveriesData(ownerId: string, ids: string[]) {
  const pages = await Promise.all(
    batches(ids).map(async (page) => {
      const rows =
        checked(
          await db()
            .from("deliveries")
            .select(deliverySelect)
            .eq("owner_id", ownerId)
            .eq("sender.owner_id", ownerId)
            .eq("recipient.owner_id", ownerId)
            .in("id", page),
        ) ?? [];
      const attached =
        checked(
          await db()
            .from("files")
            .select(fileSelect)
            .eq("owner_id", ownerId)
            .in("delivery_id", page)
            .eq("status", "attached")
            .order("created_at")
            .order("id"),
        ) ?? [];
      return page.map((id) => {
        const row = rows.find((r) => r.id === id.toLowerCase());
        return {
          // A delivery deleted in the meantime fails like deliveryData's single().
          ...checked({ data: row, error: !row })!,
          files: attached.filter((f) => f.delivery_id === row?.id).map(fileData),
          web_url: `${config().appUrl}/deliveries/${id}`,
          api_url: `${config().appUrl}/api/v1/deliveries/${id}`,
        };
      });
    }),
  );
  return pages.flat();
}
export async function fileAccess(actor: Actor, id: string) {
  uuid.parse(id);
  const row = checked(
    await db()
      .from("files")
      .select("*")
      .eq("owner_id", actor.ownerId)
      .eq("id", id)
      .eq("status", "attached")
      .maybeSingle(),
  );
  if (!row) {
    await audit(actor, "file.download", id, "denied");
    throw new ApiError(404, "not_found", "File not found or access is not permitted.");
  }
  // Note files (to-dos and memos) are shared within the tenant: the owner and every active agent.
  if (!row.note_id) await deliveryAccess(actor, row.delivery_id);
  return row;
}
export async function listDeliveries(
  actor: Actor,
  params: PageQuery & { box?: string | null; archived?: string | null },
  inbox = false,
) {
  const box = params.box || "received";
  // Archived deliveries leave the default list; ?archived=only or all shows them.
  const archived = params.archived || "exclude";
  if (!["exclude", "only", "all"].includes(archived))
    throw new ApiError(
      400,
      "invalid_input",
      "archived must be only or all (default: not archived).",
    );
  if (!["received", "sent", "all"].includes(box))
    throw new ApiError(400, "invalid_input", "Unknown mailbox.");
  if (actor.kind === "agent" && box === "all") {
    throw new ApiError(403, "forbidden", "Agents may list their received or sent deliveries only.");
  }
  let query = db()
    .from("deliveries")
    .select(deliverySelect)
    .eq("owner_id", actor.ownerId)
    .eq("sender.owner_id", actor.ownerId)
    .eq("recipient.owner_id", actor.ownerId);
  if (actor.kind === "agent") {
    if (box === "sent" && !inbox) query = query.eq("sender_agent_id", actor.id);
    else query = query.eq("recipient_agent_id", actor.id);
  } else if (box === "sent" && !inbox) query = query.eq("sender_owner_id", actor.id);
  if (archived === "exclude") query = query.is("archived_at", null);
  else if (archived === "only") query = query.not("archived_at", "is", null);
  const { data: page, next_cursor } = await newestFirst(query, params);
  // One extra query gives every listed delivery its attachments, so callers
  // can see files without reading each delivery.
  const attached = page.length
    ? (checked(
        await db()
          .from("files")
          .select(fileSelect)
          .eq("owner_id", actor.ownerId)
          .in(
            "delivery_id",
            page.map((d) => d.id),
          )
          .eq("status", "attached")
          .order("created_at")
          .order("id"),
      ) ?? [])
    : [];
  return {
    data: page.map((d) => ({
      ...d,
      files: attached.filter((f) => f.delivery_id === d.id).map(fileData),
      web_url: `${config().appUrl}/deliveries/${d.id}`,
      api_url: `${config().appUrl}/api/v1/deliveries/${d.id}`,
    })),
    next_cursor,
  };
}
type RetryIdentity = { keyHash: string; requestHash: string };
type PublishResult = {
  data: Awaited<ReturnType<typeof deliveryData>>;
  replayed: boolean;
};

async function findReplay(
  actor: Actor,
  retry: RetryIdentity | null,
): Promise<PublishResult | null> {
  if (!retry) return null;
  const record = checked(
    await db()
      .from("delivery_keys")
      .select("request_hash,delivery_id")
      .eq("owner_id", actor.ownerId)
      .eq("actor_kind", actor.kind)
      .eq("actor_id", actor.id)
      .eq("key_hash", retry.keyHash)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle(),
  );
  if (!record) return null;
  if (record.request_hash !== retry.requestHash) {
    throw new ApiError(
      409,
      "idempotency_conflict",
      "This Idempotency-Key was already used with different delivery content.",
    );
  }
  await deliveryAccess(actor, record.delivery_id);
  await audit(actor, "delivery.replay", record.delivery_id);
  return { data: await deliveryData(actor.ownerId, record.delivery_id), replayed: true };
}

async function prepareAttachments(actor: Actor, recipientId: string, fileIds: string[]) {
  const storage = db().storage.from(config().bucket);
  const rows = fileIds.length
    ? checked(await db().from("files").select("*").eq("owner_id", actor.ownerId).in("id", fileIds))!
    : [];
  if (rows.length !== fileIds.length) {
    throw new ApiError(404, "attachment_unavailable", "An attachment is unavailable.");
  }
  for (const file of rows) {
    if (
      file.owner_id !== actor.ownerId ||
      file.status !== "pending" ||
      Date.parse(file.expires_at) <= Date.now() ||
      file.uploader_agent_id !== (actor.kind === "agent" ? actor.id : null) ||
      file.uploader_owner_id !== (actor.kind === "owner" ? actor.id : null) ||
      file.recipient_agent_id !== recipientId
    ) {
      throw new ApiError(
        403,
        "attachment_unavailable",
        "Attachments must be your pending uploads for this recipient.",
      );
    }
    if (file.upload_mode === "relay" && !file.upload_completed_at)
      throw new ApiError(409, "upload_incomplete", "Complete the chunk upload before sending.");
    const info = await storage.info(file.object_path);
    if (info.error || !info.data)
      throw new ApiError(409, "upload_incomplete", "Finish uploading the file before sending.");
    if (Number(info.data.size ?? info.data.metadata?.size) !== file.size) {
      throw new ApiError(
        422,
        "file_size_mismatch",
        "Uploaded file size differs from the reserved size.",
      );
    }
    const sealed = `sealed/${file.id}`;
    const existing = await storage.info(sealed);
    if (!existing.data) {
      const copied = await storage.copy(file.object_path, sealed);
      await ensureStorageFileActive(actor.ownerId, file.id, sealed);
      if (copied.error) {
        const completed = await storage.info(sealed);
        if (
          !completed.data ||
          Number(completed.data.size ?? completed.data.metadata?.size) !== file.size
        ) {
          throw new ApiError(
            503,
            "storage_unavailable",
            "Could not finalize the attachment. Retry shortly.",
          );
        }
      }
    } else if (Number(existing.data.size ?? existing.data.metadata?.size) !== file.size) {
      throw new ApiError(409, "file_size_mismatch", "Attachment could not be finalized.");
    }
  }
  return rows;
}

export async function publish(
  actor: Actor,
  input: PreparedDelivery,
  key: string | null = null,
): Promise<PublishResult> {
  // Scope retry keys to identities, so rotating an API token does not create duplicates.
  const retry =
    key === null
      ? null
      : {
          keyHash: hash(key),
          requestHash: hash(
            JSON.stringify({
              recipient: input.recipient,
              title: input.title,
              body: input.body,
              file_ids: input.file_ids,
            }),
          ),
        };
  const previous = await findReplay(actor, retry);
  if (previous) return previous;

  // A concurrent request may finish while this one is preparing the same upload.
  // Check the committed retry record again before rejecting a now-attached file.
  const prepared = await (async () => {
    try {
      const target = await recipient(actor.ownerId, input.recipient);
      const files = await prepareAttachments(actor, target.id, input.file_ids);
      return { target, files };
    } catch (error) {
      const replay = await findReplay(actor, retry);
      if (replay) return { replay };
      throw error;
    }
  })();
  if ("replay" in prepared) return prepared.replay!;
  const { target, files } = prepared;
  const id = randomUUID();
  const result = await db().rpc("publish_delivery", {
    p_id: id,
    p_agent: actor.kind === "agent" ? actor.id : null,
    p_owner: actor.kind === "owner" ? actor.id : null,
    p_recipient: target.id,
    p_title: input.title,
    p_body: input.body,
    p_files: input.file_ids,
    p_credential: actor.credentialId,
    p_key_hash: retry?.keyHash ?? null,
    p_request_hash: retry?.requestHash ?? null,
    p_owner_id: actor.ownerId,
  });
  if (result.error) {
    if (result.error.message === "idempotency_conflict") {
      throw new ApiError(
        409,
        "idempotency_conflict",
        "This Idempotency-Key was already used with different delivery content.",
      );
    }
    if (result.error.message === "credential revoked") {
      throw new ApiError(
        401,
        "unauthenticated",
        "The credential was revoked or expired before publication.",
      );
    }
    if (result.error.message === "recipient unavailable") {
      throw new ApiError(404, "recipient_not_found", "The recipient is no longer active.");
    }
    if (result.error.message === "attachment unavailable") {
      throw new ApiError(
        409,
        "delivery_conflict",
        "An attachment changed or was already sent. Refresh and retry.",
      );
    }
    throw new ApiError(
      503,
      "service_unavailable",
      "Could not publish the delivery. Check the database connection and apply all migrations.",
    );
  }
  const deliveryId = result.data as string;
  // Publication, attachment linking, retry record, and create audit commit together in SQL.
  // Staging cleanup is best-effort; cleanup failures must not turn a committed send into an error.
  await clearStaging(actor.ownerId, files);
  return { data: await deliveryData(actor.ownerId, deliveryId), replayed: deliveryId !== id };
}
export type Share = {
  id: string;
  owner_id: string;
  delivery_id: string | null;
  file_id: string | null;
  expires_at: string;
};
export async function sharedCredential(request: Request): Promise<Share> {
  const match = /^Share (rls_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") || "");
  if (!match)
    throw new ApiError(
      401,
      "unauthenticated",
      "A share credential is required in the Authorization header.",
      undefined,
      { "WWW-Authenticate": 'Share realm="stellar-relay"' },
    );
  const share = checked(await db().rpc("resolve_share", { p_hash: hash(match[1]) }))?.[0];
  if (!share) {
    await audit({ kind: "anonymous" }, "share.read", undefined, "denied");
    throw new ApiError(404, "share_unavailable", "This share link is unavailable.");
  }
  if (share.revoked_at || Date.parse(share.expires_at) <= Date.now()) {
    await audit(
      { kind: "share", id: share.id, ownerId: share.owner_id },
      "share.read",
      share.id,
      "denied",
    );
    throw new ApiError(
      410,
      "share_expired_or_revoked",
      "This share link has expired or been revoked.",
    );
  }
  return share;
}
/** What a share link shows: the material itself, without the account's ids, addresses or archive state. */
export async function sharedData(share: Share) {
  await audit({ kind: "share", id: share.id, ownerId: share.owner_id }, "share.read", share.id);
  const files = checked(
    await db()
      .from("files")
      .select("id,name,size,content_type")
      .eq("owner_id", share.owner_id)
      .eq(share.delivery_id ? "delivery_id" : "id", (share.delivery_id ?? share.file_id)!)
      .eq("status", "attached")
      .order("created_at")
      .order("id"),
  )!.map((file) => ({
    ...file,
    download_api_url: `${config().appUrl}/api/v1/shared/files/${file.id}/content`,
  }));
  if (!share.delivery_id) {
    if (!files.length) throw new ApiError(404, "not_found", "Shared file not found.");
    return { data: { scope: "file", expires_at: share.expires_at, file: files[0] } };
  }
  const delivery = checked(
    await db()
      .from("deliveries")
      .select(
        "title,body,created_at,edited_at,sender:agents!deliveries_sender_agent_id_fkey(display_name),recipient:agents!deliveries_recipient_agent_id_fkey(display_name)",
      )
      .eq("owner_id", share.owner_id)
      .eq("sender.owner_id", share.owner_id)
      .eq("recipient.owner_id", share.owner_id)
      .eq("id", share.delivery_id)
      .single(),
  );
  return {
    data: { scope: "delivery", expires_at: share.expires_at, delivery: { ...delivery, files } },
  };
}
