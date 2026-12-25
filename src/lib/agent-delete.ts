import "server-only";
import { db } from "./config";
import { Actor, ApiError, audit, checked } from "./security";
import { removeDeliveries } from "./delivery-delete";

async function agentRelatedIds(ownerId: string, id: string, table: "deliveries" | "files") {
  const ids: string[] = [];
  const filter =
    table === "deliveries"
      ? `sender_agent_id.eq.${id},recipient_agent_id.eq.${id}`
      : `uploader_agent_id.eq.${id},recipient_agent_id.eq.${id}`;
  for (let offset = 0; ; offset += 100) {
    let query = db().from(table).select("id").eq("owner_id", ownerId).or(filter);
    if (table === "files") query = query.is("note_id", null);
    const rows = checked(await query.order("id").range(offset, offset + 99)) ?? [];
    ids.push(...rows.map((row) => row.id));
    if (rows.length < 100) return ids;
  }
}

// Permanently removes an agent with everything only it could reach: its tokens,
// every delivery it sent or received, those deliveries'
// files and share links, and the private Storage objects. Access records stay.
// Steps are ordered so a failed run can simply be retried.
export async function deleteAgent(actor: Actor, id: string) {
  const { ownerId } = actor;
  const agent = checked(
    await db().from("agents").select("id").eq("owner_id", ownerId).eq("id", id).maybeSingle(),
  );
  if (!agent) throw new ApiError(404, "not_found", "Agent not found.");

  // Stop new deliveries and token use before collecting rows.
  checked(await db().from("agents").update({ active: false }).eq("owner_id", ownerId).eq("id", id));

  // Files attached to notes stay on the note when their uploader is deleted.
  const [deliveries, ownFiles] = await Promise.all([
    agentRelatedIds(ownerId, id, "deliveries"),
    agentRelatedIds(ownerId, id, "files"),
  ]);
  checked(await db().from("shares").delete().eq("owner_id", ownerId).eq("creator_agent_id", id));
  checked(
    await db()
      .from("delivery_keys")
      .delete()
      .eq("owner_id", ownerId)
      .eq("actor_kind", "agent")
      .eq("actor_id", id),
  );
  const removed = await removeDeliveries(ownerId, deliveries, ownFiles);
  checked(await db().from("api_tokens").delete().eq("owner_id", ownerId).eq("agent_id", id));
  const gone = await db().from("agents").delete().eq("owner_id", ownerId).eq("id", id);
  if (gone.error)
    throw new ApiError(
      409,
      "agent_in_use",
      "New material arrived while deleting. Retry the deletion.",
    );

  await audit(actor, "agent.delete", id);
  return {
    data: {
      deleted: true,
      deliveries_deleted: removed.deliveries,
      files_deleted: removed.files,
      cleanup: removed.storageRemoved ? "complete" : "incomplete",
    },
  };
}
