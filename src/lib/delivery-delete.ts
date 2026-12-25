import "server-only";
import { config, db } from "./config";
import { checked } from "./security";

const BATCH = 100;
export function batches<T>(items: T[]) {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH));
  return out;
}

/** Every Storage object a file may have, after checking the file's owner. */
export async function fileObjects(ownerId: string, fileIds: string[]) {
  const objects: string[] = [];
  for (const ids of batches(fileIds)) {
    const files =
      checked(
        await db().from("files").select("id,object_path").eq("owner_id", ownerId).in("id", ids),
      ) ?? [];
    for (const file of files)
      objects.push(file.object_path, `pending/${file.id}`, `sealed/${file.id}`);
    for (let start = 0; ; start += BATCH) {
      const chunks =
        checked(
          await db()
            .from("file_upload_chunks")
            .select("object_path")
            .eq("owner_id", ownerId)
            .in("file_id", ids)
            .order("object_path")
            .range(start, start + BATCH - 1),
        ) ?? [];
      for (const chunk of chunks) objects.push(chunk.object_path);
      if (chunks.length < BATCH) break;
    }
  }
  return [...new Set(objects)];
}
/** Removes Storage objects; reports false if any batch failed (rows are already gone). */
export async function removeObjects(objects: string[]) {
  let removed = true;
  const storage = db().storage.from(config().bucket);
  for (const paths of batches(objects)) if ((await storage.remove(paths)).error) removed = false;
  return removed;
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

  const objects = await fileObjects(ownerId, fileIds);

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

  const storageRemoved = await removeObjects(objects);
  return { deliveries: deleted, files: fileIds.length, storageRemoved };
}
