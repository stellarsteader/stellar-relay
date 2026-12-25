import { db } from "../../config";
import { sharedData } from "../../deliveries";
import { streamFile } from "../../file-relay";
import { ApiError, audit, checked } from "../../security";
import { uuid } from "../../validation";
import { endpoint } from "../endpoint";

export const sharedEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/v1/shared",
    id: "getSharedMaterial",
    summary: "Read only the material covered by a share credential",
    auth: "share",
    response: "SharedMaterial",
    handler: ({ share }) => sharedData(share),
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/shared/files/{id}/content",
    id: "downloadSharedContent",
    summary: "Stream only the file allowed by the share credential",
    auth: "share",
    response: "FileBytes",
    binary: "response",
    params: { id: uuid },
    async handler({ share, params: { id }, request }) {
      const file = checked(
        await db()
          .from("files")
          .select("*")
          .eq("owner_id", share.owner_id)
          .eq("id", id)
          .eq("status", "attached")
          .maybeSingle(),
      );
      const reader = { kind: "share", id: share.id, ownerId: share.owner_id } as const;
      if (!file || (share.file_id !== id && share.delivery_id !== file.delivery_id)) {
        await audit(reader, "file.download", id, "denied");
        throw new ApiError(404, "not_found", "This share does not allow access to that file.");
      }
      await audit(reader, "file.download", id);
      return streamFile(file, request.method === "HEAD");
    },
  }),
];
