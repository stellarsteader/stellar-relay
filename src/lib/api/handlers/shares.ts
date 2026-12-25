import { z } from "zod";
import { config, db } from "../../config";
import { deliveryAccess, fileAccess } from "../../deliveries";
import { newestFirst } from "../../page";
import { ApiError, actorFields, audit, checked, hash, secret } from "../../security";
import { MAX_AGENT_SHARE_SECONDS, pageQuery, shareInput, uuid } from "../../validation";
import { endpoint } from "../endpoint";

const shareFields = "id,delivery_id,file_id,expires_at,created_at,revoked_at";

export const shareEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/v1/shares",
    id: "listShares",
    summary: "List issued share permissions without raw credentials",
    auth: "agent-or-owner",
    response: "ShareList",
    query: pageQuery,
    async handler({ actor, query }) {
      let q = db()
        .from("shares")
        .select(`${shareFields},creator:agents!shares_creator_agent_id_fkey(active)`)
        .eq("owner_id", actor.ownerId);
      if (actor.kind === "agent") q = q.eq("creator_agent_id", actor.id);
      const { data, next_cursor } = await newestFirst(q, query);
      // resolve_share refuses the links of an inactive agent.
      return {
        data: data.map(({ creator, ...share }) => ({
          ...share,
          suspended: (creator as unknown as { active: boolean } | null)?.active === false,
        })),
        next_cursor,
      };
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/v1/shares",
    id: "createShare",
    summary: "Issue read-only access to exactly one delivery or file",
    auth: "agent-or-owner",
    response: "IssuedShare",
    status: 201,
    input: shareInput,
    async handler({ actor, input }) {
      if (actor.kind === "agent" && input.expires_in_seconds > MAX_AGENT_SHARE_SECONDS)
        throw new z.ZodError([
          {
            code: "too_big",
            origin: "number",
            maximum: MAX_AGENT_SHARE_SECONDS,
            path: ["expires_in_seconds"],
            message: `An agent's share link lasts at most ${MAX_AGENT_SHARE_SECONDS} seconds (7 days).`,
          },
        ]);
      if (input.delivery_id) await deliveryAccess(actor, input.delivery_id);
      else if ((await fileAccess(actor, input.file_id!)).note_id)
        throw new ApiError(
          400,
          "invalid_input",
          "Share links cover deliveries and their files. Note files cannot be shared.",
        );
      const token = secret("rls_");
      const created = await db()
        .from("shares")
        .insert({
          owner_id: actor.ownerId,
          ...actorFields(actor, "creator"),
          // Revoking this token revokes the link too.
          created_by_token_id: actor.kind === "agent" ? actor.credentialId : null,
          delivery_id: input.delivery_id || null,
          file_id: input.file_id || null,
          token_hash: hash(token),
          expires_at: new Date(Date.now() + input.expires_in_seconds * 1000).toISOString(),
        })
        .select(shareFields)
        .single();
      if (created.error?.code === "RL401")
        throw new ApiError(
          401,
          "unauthenticated",
          "The credential was revoked before the link was created.",
        );
      if (created.error?.code === "RL403")
        throw new ApiError(
          403,
          "sharing_disabled",
          "Sharing is turned off for this agent. Ask the owner to turn it on under Agents & keys.",
        );
      const data = checked(created)!;
      await audit(actor, "share.create", data.id);
      return {
        data: {
          ...data,
          share_token: token,
          share_url: `${config().appUrl}/share#${token}`,
        },
      };
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/v1/shares/{id}/revoke",
    id: "revokeShare",
    summary: "Revoke an issued share",
    auth: "agent-or-owner",
    response: "Revocation",
    params: { id: uuid },
    async handler({ actor, params: { id } }) {
      let q = db()
        .from("shares")
        .update({ revoked_at: new Date().toISOString() })
        .eq("owner_id", actor.ownerId)
        .eq("id", id);
      if (actor.kind === "agent") q = q.eq("creator_agent_id", actor.id);
      const data = checked(await q.select("id,revoked_at").maybeSingle());
      if (!data)
        throw new ApiError(404, "not_found", "Share not found or access is not permitted.");
      await audit(actor, "share.revoke", id);
      return { data };
    },
  }),
];
