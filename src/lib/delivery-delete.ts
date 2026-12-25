import "server-only";
import { config, db } from "./config";
import { checked } from "./security";

const BATCH = 100;
export function batches<T>(items: T[]) {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH));
  return out;
}

/** Removes Storage objects; reports false if any batch failed. */
export async function removeObjects(objects: string[]) {
  let removed = true;
  const storage = db().storage.from(config().bucket);
  for (const paths of batches(objects)) if ((await storage.remove(paths)).error) removed = false;
  return removed;
}

/**
 * Deletes from Storage the objects of deleted files, which the database recorded
 * when it deleted their rows: of these files, or of all. What fails stays
 * recorded, and each run tries it once.
 */
export async function removeDeletedObjects(fileIds: string[] | null, deadline = Infinity) {
  const started = new Date().toISOString();
  let removed = 0,
    complete = true;
  for (;;) {
    const names = checked(
      await db().rpc("due_storage_deletions", {
        p_files: fileIds,
        p_before: started,
        p_limit: BATCH,
      }),
    ) as string[];
    if (!names.length) return { removed, complete };
    if (Date.now() >= deadline) return { removed, complete: false };
    const gone = await removeObjects(names);
    checked(
      await db().rpc("settle_storage_deletions", {
        p_names: names,
        p_removed: gone,
        p_tried_at: started,
      }),
    );
    if (gone) removed += names.length;
    else complete = false;
  }
}
/** The same for files a request just deleted. That is done either way; the daily cleanup retries what fails here. */
export async function cleanUpFiles(fileIds: string[]): Promise<"complete" | "incomplete"> {
  if (!fileIds.length) return "complete";
  const { complete } = await removeDeletedObjects(fileIds).catch(() => ({ complete: false }));
  return complete ? "complete" : "incomplete";
}

export async function removeDeliveries(
  ownerId: string,
  deliveryIds: string[],
  extraFiles: string[] = [],
) {
  const files = new Set<string>();
  for (const ids of batches(extraFiles))
    for (const file of checked(
      await db().from("files").select("id").eq("owner_id", ownerId).in("id", ids),
    ) ?? [])
      files.add(file.id);
  for (const ids of batches(deliveryIds)) {
    for (let start = 0; ; start += BATCH) {
      const rows =
        checked(
          await db()
            .from("files")
            .select("id")
            .eq("owner_id", ownerId)
            .in("delivery_id", ids)
            .order("id")
            .range(start, start + BATCH - 1),
        ) ?? [];
      for (const row of rows) files.add(row.id);
      if (rows.length < BATCH) break;
    }
  }
  const fileIds = [...files];

  for (const ids of batches(deliveryIds)) {
    checked(await db().from("shares").delete().eq("owner_id", ownerId).in("delivery_id", ids));
    checked(
      await db().from("delivery_keys").delete().eq("owner_id", ownerId).in("delivery_id", ids),
    );
  }
  for (const ids of batches(fileIds))
    checked(await db().from("shares").delete().eq("owner_id", ownerId).in("file_id", ids));
  for (const ids of batches(fileIds))
    checked(await db().from("files").delete().eq("owner_id", ownerId).in("id", ids));
  let deleted = 0;
  for (const ids of batches(deliveryIds))
    deleted += (
      checked(
        await db().from("deliveries").delete().eq("owner_id", ownerId).in("id", ids).select("id"),
      ) ?? []
    ).length;

  return { deliveries: deleted, files: fileIds.length, cleanup: await cleanUpFiles(fileIds) };
}
