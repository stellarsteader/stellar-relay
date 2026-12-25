import { db } from "../../config";
import { removeDeliveries } from "../../delivery-delete";
import { deleteNotes } from "../../notes";
import { ApiError, auditMany, checked } from "../../security";
import { bulkIdsInput } from "../../validation";
import { endpoint } from "../endpoint";

// Bulk deletion is a person's tool: owner only, at most 200 ids per call.
export const ownerCleanupEndpoints = [
  endpoint({
    method: "POST",
    path: "/api/owner/notes/delete",
    id: "deleteNotes",
    summary: "Owner only: permanently delete up to 200 notes",
    auth: "owner",
    response: "BulkDeletion",
    input: bulkIdsInput,
    handler: async ({ actor, input }) => ({ data: await deleteNotes(actor, null, input.ids) }),
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/deliveries/delete",
    id: "deleteDeliveries",
    summary: "Owner only: permanently delete up to 200 deliveries with their files and share links",
    auth: "owner",
    response: "BulkDeletion",
    input: bulkIdsInput,
    async handler({ actor, input: { ids } }) {
      const owned =
        checked(
          await db().from("deliveries").select("id").eq("owner_id", actor.ownerId).in("id", ids),
        ) ?? [];
      if (owned.length !== ids.length) {
        throw new ApiError(
          404,
          "not_found",
          "One or more deliveries were not found or access is not permitted.",
        );
      }
      const removed = await removeDeliveries(actor.ownerId, ids);
      await auditMany(actor, "delivery.delete", ids);
      return {
        data: {
          deleted: removed.deliveries,
          files_deleted: removed.files,
          cleanup: removed.storageRemoved ? "complete" : "incomplete",
        },
      };
    },
  }),
];
