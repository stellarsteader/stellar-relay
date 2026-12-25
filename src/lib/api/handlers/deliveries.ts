import { z } from "zod";
import { config } from "../../config";
import {
  archiveDeliveries,
  deliveriesData,
  deliveryAccess,
  deliveryData,
  listDeliveries,
  publish,
  updateDelivery,
} from "../../deliveries";
import { audit } from "../../security";
import {
  deliveryArchiveBatch,
  deliveryInput,
  deliveryPatchInput,
  idempotencyKey,
  pageQuery,
  prepareDelivery,
  uuid,
} from "../../validation";
import { endpoint } from "../endpoint";
import { json } from "../http";

export const deliveryEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/v1/inbox",
    id: "getInbox",
    summary: "List received deliveries",
    auth: "agent-or-owner",
    response: "DeliveryList",
    query: pageQuery,
    handler: ({ actor, query, request }) => {
      // Accepted here as in the full list, but not part of the documented contract.
      const { searchParams } = request.nextUrl;
      return listDeliveries(
        actor,
        { ...query, box: searchParams.get("box"), archived: searchParams.get("archived") },
        true,
      );
    },
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/deliveries",
    id: "listDeliveries",
    summary: "List received or sent deliveries; the owner can list all",
    auth: "agent-or-owner",
    response: "DeliveryList",
    query: {
      ...pageQuery,
      // listDeliveries checks these two, with messages of their own.
      box: z
        .string()
        .optional()
        .meta({
          enum: ["received", "sent", "all"],
          default: "received",
          description: "Agents may use received or sent. all is owner-only.",
        }),
      archived: z
        .string()
        .optional()
        .meta({
          enum: ["only", "all"],
          description:
            "Default: archived deliveries are left out. only lists just the archived ones; all lists both.",
        }),
    },
    handler: ({ actor, query }) => listDeliveries(actor, query),
  }),
  endpoint({
    method: "POST",
    path: "/api/v1/deliveries",
    id: "createDelivery",
    summary: "Send one independent delivery to one recipient",
    description:
      "No threads or parent links. One authenticated sender and exactly one recipient. At most 10 files; each must be the sender's pending upload reserved for this recipient. Optional idempotency covers delivery publication only, not upload reservation or share creation.",
    auth: "agent-or-owner",
    response: "Delivery",
    status: 201,
    input: deliveryInput,
    headers: {
      "Idempotency-Key": idempotencyKey
        .optional()
        .describe(
          "Optional retry key, scoped to the authenticated identity for 24 hours. Reuse with the same normalized request to retrieve the original delivery. Different content returns 409.",
        ),
    },
    async handler({ actor, input, headers }) {
      const result = await publish(
        actor,
        prepareDelivery(input),
        headers["Idempotency-Key"] ?? null,
      );
      const response = json({ data: result.data }, result.replayed ? 200 : 201);
      response.headers.set("Idempotency-Replayed", String(result.replayed));
      response.headers.set("Location", `${config().appUrl}/api/v1/deliveries/${result.data.id}`);
      return response;
    },
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/deliveries/{id}",
    id: "getDelivery",
    summary: "Read an authorized delivery and its attachments",
    auth: "agent-or-owner",
    response: "Delivery",
    params: { id: uuid },
    async handler({ actor, params: { id } }) {
      await deliveryAccess(actor, id);
      await audit(actor, "delivery.read", id);
      return { data: await deliveryData(actor.ownerId, id) };
    },
  }),
  endpoint({
    method: "PATCH",
    path: "/api/v1/deliveries/{id}",
    id: "updateDelivery",
    summary:
      "Archive or restore (archived: true/false, anyone who can read it, shared). The owner may also change title or body; sets edited_at",
    auth: "agent-or-owner",
    response: "Delivery",
    params: { id: uuid },
    input: deliveryPatchInput,
    handler: ({ actor, params, input }) => updateDelivery(actor, params.id, input),
  }),
  endpoint({
    method: "PATCH",
    path: "/api/v1/deliveries",
    id: "archiveDeliveries",
    summary:
      "Archive or restore up to 200 deliveries: a list of {id, archived}. Every id must be readable, or nothing changes",
    auth: "agent-or-owner",
    response: "DeliveryBatch",
    input: deliveryArchiveBatch,
    async handler({ actor, input }) {
      await archiveDeliveries(actor, input);
      return {
        data: await deliveriesData(
          actor.ownerId,
          input.map((i) => i.id),
        ),
      };
    },
  }),
];
