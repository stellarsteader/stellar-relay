import { z } from "zod";
import { deleteAgent } from "../../agent-delete";
import { config, db } from "../../config";
import { newestFirst } from "../../page";
import { ApiError, audit, checked, hash, rpc, secret } from "../../security";
import { agentInput, pageQuery, tokenInput, uuid } from "../../validation";
import { endpoint } from "../endpoint";

const agentFields = "id,handle,display_name,active,can_share,created_at";
const tokenFields = "id,agent_id,label,prefix,created_at,revoked_at";

export const ownerAgentEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/owner/agents",
    id: "listManagedAgents",
    summary: "List registered agents including inactive agents",
    auth: "owner",
    response: "AgentList",
    query: pageQuery,
    handler: ({ actor, query }) =>
      newestFirst(db().from("agents").select(agentFields).eq("owner_id", actor.ownerId), query),
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/agents",
    id: "registerAgent",
    summary: "Register an agent identity",
    auth: "owner",
    response: "Agent",
    status: 201,
    input: agentInput,
    async handler({ actor, input }) {
      const { agentLimit } = config();
      const result = await db().rpc("create_owner_agent", {
        p_owner_id: actor.ownerId,
        p_limit: agentLimit,
        p_handle: input.handle,
        p_display_name: input.display_name,
      });
      if (result.error?.code === "23505")
        throw new ApiError(409, "handle_exists", "This agent handle is already registered.");
      const data = checked(result)?.[0];
      if (!data)
        throw new ApiError(
          409,
          "agent_limit_reached",
          `This owner can have at most ${agentLimit} agents. Ask the owner to delete an agent before creating another.`,
        );
      await audit(actor, "agent.create", data.id);
      return { data };
    },
  }),
  endpoint({
    method: "PATCH",
    path: "/api/owner/agents/{id}",
    id: "setAgentActive",
    summary: "Activate or deactivate an agent, or allow or stop it issuing share links",
    auth: "owner",
    response: "Agent",
    params: { id: uuid },
    input: z
      .object({ active: z.boolean().optional(), can_share: z.boolean().optional() })
      .strict()
      .refine((x) => x.active !== undefined || x.can_share !== undefined, {
        message: "Give active, can_share or both.",
      }),
    async handler({ actor, params: { id }, input }) {
      const data = checked(
        await db()
          .from("agents")
          .update(input)
          .eq("id", id)
          .eq("owner_id", actor.ownerId)
          .select(agentFields)
          .maybeSingle(),
      );
      if (!data) throw new ApiError(404, "not_found", "Agent not found.");
      if (input.active !== undefined)
        await audit(actor, input.active ? "agent.activate" : "agent.deactivate", id);
      if (input.can_share !== undefined)
        await audit(actor, input.can_share ? "agent.sharing_on" : "agent.sharing_off", id);
      return { data };
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/api/owner/agents/{id}",
    id: "deleteAgent",
    summary: "Permanently delete an agent with its tokens, deliveries, files and share links",
    auth: "owner",
    response: "AgentDeletion",
    params: { id: uuid },
    handler: ({ actor, params }) => deleteAgent(actor, params.id),
  }),
  endpoint({
    method: "GET",
    path: "/api/owner/agents/{id}/tokens",
    id: "listAgentTokens",
    summary: "List the latest 100 token metadata records",
    auth: "owner",
    response: "TokenList",
    params: { id: uuid },
    async handler({ actor, params: { id } }) {
      const owned = checked(
        await db()
          .from("agents")
          .select("id")
          .eq("id", id)
          .eq("owner_id", actor.ownerId)
          .maybeSingle(),
      );
      if (!owned) throw new ApiError(404, "not_found", "Agent not found.");
      return {
        data: checked(
          await db()
            .from("api_tokens")
            .select(tokenFields)
            .eq("owner_id", actor.ownerId)
            .eq("agent_id", id)
            .order("created_at", { ascending: false })
            .limit(100),
        ),
      };
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/agents/{id}/tokens",
    id: "issueAgentToken",
    summary: "Issue a token; its raw value is returned only once",
    auth: "owner",
    response: "IssuedToken",
    status: 201,
    params: { id: uuid },
    input: tokenInput,
    async handler({ actor, params: { id }, input }) {
      const token = secret("rla_");
      const [data] = rpc(
        await db().rpc("create_agent_token", {
          p_owner_id: actor.ownerId,
          p_session: actor.credentialId,
          p_agent: id,
          p_limit: config().tokenLimit,
          p_label: input.label,
          p_hash: hash(token),
          p_prefix: token.slice(0, 12),
        }),
      );
      await audit(actor, "token.issue", data.id);
      return { data: { ...data, token } };
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/tokens/{id}/revoke",
    id: "revokeAgentToken",
    summary: "Permanently revoke a token",
    auth: "owner",
    response: "Revocation",
    params: { id: uuid },
    async handler({ actor, params: { id } }) {
      const data = checked(
        await db()
          .from("api_tokens")
          .update({ revoked_at: new Date().toISOString() })
          .eq("id", id)
          .eq("owner_id", actor.ownerId)
          .select("id,revoked_at")
          .maybeSingle(),
      );
      if (!data) throw new ApiError(404, "not_found", "Token not found.");
      await audit(actor, "token.revoke", id);
      return { data };
    },
  }),
];
