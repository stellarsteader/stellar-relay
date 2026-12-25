import { z } from "zod";
import { db } from "../../config";
import { ApiError, audit, checked } from "../../security";
import { endpoint } from "../endpoint";

const eventId = z.string().regex(/^\d{1,18}$/);

export const accessEventEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/owner/access-events",
    id: "listAccessEvents",
    summary: "Read minimal access records without secrets or message bodies",
    auth: "owner",
    response: "AccessEventList",
    // An empty value counts as left out.
    query: {
      limit: z
        .preprocess((value) => value || 50, z.coerce.number().int().min(1).max(100))
        .meta({ default: 50 }),
      before: z
        .preprocess((value) => value || undefined, eventId.optional())
        .describe("next_before returned by the previous page."),
    },
    async handler({ actor, query: { limit, before } }) {
      let q = db()
        .from("access_events")
        .select("*")
        .eq("owner_id", actor.ownerId)
        .order("id", { ascending: false })
        .limit(limit + 1);
      if (before) q = q.lt("id", before);
      const rows = checked(await q)!;
      // Name each actor: an agent's handle, "Owner", "Share link" or "Anonymous".
      const agentIds = [
        ...new Set(
          rows
            .filter((r) => r.actor_kind === "agent" && r.actor_id)
            .map((r) => r.actor_id as string),
        ),
      ];
      const handles = new Map(
        agentIds.length
          ? (
              checked(
                await db()
                  .from("agents")
                  .select("id,handle")
                  .eq("owner_id", actor.ownerId)
                  .in("id", agentIds),
              ) ?? []
            ).map((a) => [a.id as string, `@${a.handle}`])
          : [],
      );
      const named = rows.map((r) => ({
        ...r,
        actor_name:
          r.actor_kind === "agent"
            ? (handles.get(r.actor_id) ?? "Deleted agent")
            : r.actor_kind === "owner"
              ? "Owner"
              : r.actor_kind === "share"
                ? "Share link"
                : "Anonymous",
      }));
      return {
        data: named.slice(0, limit),
        next_before: rows.length > limit ? String(rows[limit - 1].id) : null,
      };
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/api/owner/access-events",
    id: "clearAccessEvents",
    summary: "Delete every access record; the clearing itself is then recorded",
    auth: "owner",
    response: "AccessEventDeletion",
    async handler({ actor }) {
      const removed =
        checked(
          await db()
            .from("access_events")
            .delete()
            .eq("owner_id", actor.ownerId)
            .gte("id", 0)
            .select("id"),
        ) ?? [];
      await audit(actor, "access_events.clear");
      return { data: { deleted: removed.length } };
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/api/owner/access-events/{id}",
    id: "deleteAccessEvent",
    summary: "Delete one access record",
    auth: "owner",
    response: "AccessEventDeletion",
    params: { id: eventId },
    async handler({ actor, params }) {
      const removed =
        checked(
          await db()
            .from("access_events")
            .delete()
            .eq("owner_id", actor.ownerId)
            .eq("id", params.id)
            .select("id"),
        ) ?? [];
      if (!removed.length) throw new ApiError(404, "not_found", "Access event not found.");
      return { data: { deleted: 1 } };
    },
  }),
];
