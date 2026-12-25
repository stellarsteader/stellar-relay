import "server-only";
import { config, db } from "./config";
import { batches, removeDeletedObjects, removeObjects } from "./delivery-delete";
import { ApiError, checked } from "./security";

const BATCH = 100,
  NAMES = 500,
  ROWS = 1000;
/** Requests run for at most 5 minutes (maxDuration), so by then nothing is still writing to an expired upload. */
const GRACE_MS = 6 * 60_000;

async function removeStored(names: string[]) {
  if (!(await removeObjects(names)))
    throw new ApiError(
      503,
      "storage_unavailable",
      "Could not remove stored files. Try again shortly.",
    );
}

/**
 * Deletes uploads that expired without being attached, of one owner or of all.
 * A row counts toward its owner's quota, so it goes only once Storage holds
 * nothing of that upload. Stops at the deadline; `more` says whether any may be left.
 */
export async function removeExpiredUploads(deadline: number, ownerId?: string) {
  const before = new Date(Date.now() - GRACE_MS).toISOString();
  let removed = 0;
  while (Date.now() < deadline) {
    let expired = db().from("files").select("id").eq("status", "pending").lt("expires_at", before);
    if (ownerId) expired = expired.eq("owner_id", ownerId);
    const ids = (checked(await expired.order("expires_at").limit(BATCH)) ?? []).map(
      (file) => file.id as string,
    );
    if (!ids.length) return { removed, more: false };
    for (;;) {
      const names = checked(
        await db().rpc("upload_objects", {
          p_bucket: config().bucket,
          p_files: ids,
          p_limit: NAMES,
        }),
      ) as string[];
      if (!names.length) break;
      if (Date.now() >= deadline) return { removed, more: true };
      await removeStored(names);
    }
    removed += (
      checked(
        await db()
          .from("files")
          .delete()
          .in("id", ids)
          .eq("status", "pending")
          .lt("expires_at", before)
          .select("id"),
      ) ?? []
    ).length;
  }
  return { removed, more: true };
}

/** Deletes the staging copies left beside attached files; their sealed objects stay. */
async function removeStagingLeftovers(deadline: number) {
  const files = new Set<string>();
  while (Date.now() < deadline) {
    const rows = checked(
      await db().rpc("staging_leftovers", { p_bucket: config().bucket, p_limit: NAMES }),
    ) as { file_id: string; object_name: string }[];
    if (!rows.length) return { files: files.size, more: false };
    await removeStored(rows.map((row) => row.object_name));
    const ids = [...new Set(rows.map((row) => row.file_id))];
    for (const page of batches(ids))
      checked(await db().from("file_upload_chunks").delete().in("file_id", page));
    for (const id of ids) files.add(id);
  }
  return { files: files.size, more: true };
}

async function purgeExpiredRows(deadline: number) {
  const total = { sessions: 0, rate_limits: 0, delivery_keys: 0, known_networks: 0 };
  while (Date.now() < deadline) {
    const row = checked(await db().rpc("purge_expired", { p_limit: ROWS }))[0] as typeof total;
    for (const kind of Object.keys(total) as (keyof typeof total)[]) total[kind] += row[kind];
    if (Math.max(...Object.values(row)) < ROWS) return { ...total, more: false };
  }
  return { ...total, more: true };
}

/** One bounded cleanup run. Reports counts only; with `more`, the next run continues. */
export async function runCleanup(deadline = Date.now() + 45_000) {
  const rows = await purgeExpiredRows(deadline);
  const uploads = await removeExpiredUploads(deadline);
  const staging = await removeStagingLeftovers(deadline);
  const deletions = await removeDeletedObjects(null, deadline);
  return {
    expired_uploads: uploads.removed,
    staged_files: staging.files,
    deleted_objects: deletions.removed,
    expired_sessions: rows.sessions,
    expired_rate_limits: rows.rate_limits,
    expired_delivery_keys: rows.delivery_keys,
    expired_known_networks: rows.known_networks,
    more: rows.more || uploads.more || staging.more || !deletions.complete,
  };
}
