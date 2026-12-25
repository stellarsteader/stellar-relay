import { randomUUID } from "node:crypto";
import { z } from "zod";
import { removeExpiredUploads } from "../../cleanup";
import { config, db } from "../../config";
import { fileAccess, recipient } from "../../deliveries";
import { completeUpload, putUploadChunk, streamFile, uploadInstructions } from "../../file-relay";
import { ApiError, audit, checked } from "../../security";
import { uploadInput, uuid } from "../../validation";
import { endpoint } from "../endpoint";

export const fileEndpoints = [
  endpoint({
    method: "PUT",
    path: "/api/v1/files/{id}/chunks/{index}",
    id: "putUploadChunk",
    summary: "Upload one immutable chunk of at most 3,000,000 bytes",
    auth: "agent-or-owner",
    response: "UploadChunk",
    binary: "request",
    perMinute: 600,
    params: {
      index: z
        .string()
        .regex(/^(0|[1-9][0-9]?)$/)
        .transform(Number)
        .meta({ type: "integer", minimum: 0, maximum: 16 }),
      id: uuid,
    },
    handler: ({ actor, params, request }) =>
      putUploadChunk(actor, params.id, params.index, request),
  }),
  endpoint({
    method: "POST",
    path: "/api/v1/files/{id}/complete",
    id: "completeUpload",
    summary: "Verify and combine all uploaded chunks",
    auth: "agent-or-owner",
    response: "UploadComplete",
    params: { id: uuid },
    handler: ({ actor, params }) => completeUpload(actor, params.id),
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/files/{id}/content",
    id: "downloadContent",
    summary: "Authorize and stream private file bytes through Relay",
    auth: "agent-or-owner",
    response: "FileBytes",
    binary: "response",
    params: { id: uuid },
    async handler({ actor, params, request }) {
      const file = await fileAccess(actor, params.id);
      // The owner's own in-page image previews are not logged; every
      // download, and anything an agent or share link reads, still is.
      const ownerPreview =
        actor.kind === "owner" && request.nextUrl.searchParams.get("preview") === "1";
      if (!ownerPreview) await audit(actor, "file.download", file.id);
      return streamFile(file, request.method === "HEAD");
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/v1/files/uploads",
    id: "reserveUpload",
    summary:
      "Reserve a private upload: for a delivery to one recipient, or without a recipient for a to-do or memo",
    auth: "agent-or-owner",
    response: "Upload",
    status: 201,
    throttle: ({ actor }) => [
      [`uploads:${actor.id}`, 10],
      [`uploads:owner:${actor.ownerId}`, 30],
    ],
    input: uploadInput,
    async handler({ actor, input }) {
      // No recipient: the file is for a to-do or memo.
      const target = input.recipient ? await recipient(actor.ownerId, input.recipient) : null;
      const id = randomUUID();
      const { storageLimit } = config();
      const reserve = async () =>
        checked(
          await db().rpc("reserve_owner_upload", {
            p_owner_id: actor.ownerId,
            p_limit: storageLimit,
            p_id: id,
            p_agent: actor.kind === "agent" ? actor.id : null,
            p_recipient: target?.id ?? null,
            p_name: input.name,
            p_size: input.size,
            p_content_type: input.content_type,
          }),
        )?.[0];
      let reservation = await reserve();
      // Expired uploads count until they are deleted: delete this owner's now rather than wait for the daily cleanup.
      if (
        reservation &&
        !reservation.reserved &&
        (await removeExpiredUploads(Date.now() + 10_000, actor.ownerId)).removed
      )
        reservation = await reserve();
      if (!reservation)
        throw new ApiError(
          503,
          "service_unavailable",
          "Could not reserve the upload. Retry shortly.",
        );
      if (!reservation.reserved) {
        const used = Number(reservation.storage_bytes);
        const remaining = Math.max(0, storageLimit - used);
        throw new ApiError(
          413,
          "storage_quota_exceeded",
          `Storage limit: ${storageLimit} bytes. Used: ${used} bytes. Remaining: ${remaining} bytes. Upload a smaller file or ask the owner to free space.`,
        );
      }
      await audit(actor, "file.reserve", id);
      return uploadInstructions(id, input.size);
    },
  }),
];
