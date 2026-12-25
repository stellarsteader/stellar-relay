import { db } from "../../config";
import { newestFirst } from "../../page";
import { audit, checked } from "../../security";
import { pageQuery } from "../../validation";
import { setSessionCookie } from "../../web-auth";
import { endpoint } from "../endpoint";
import { json } from "../http";

export const identityEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/auth/session",
    id: "getBrowserSession",
    summary: "Read the current authenticated identity",
    auth: "agent-or-owner",
    response: "BrowserSession",
    handler: ({ actor }) => ({ data: { kind: actor.kind, handle: actor.handle } }),
  }),
  endpoint({
    method: "POST",
    path: "/api/auth/logout",
    id: "browserLogout",
    summary: "Revoke the current browser session",
    auth: "browser-session",
    response: "SignOut",
    async handler({ actor }) {
      checked(
        await db()
          .from("owner_sessions")
          .update({ revoked_at: new Date().toISOString(), admin_verified_at: null })
          .eq("owner_id", actor.ownerId)
          .eq("id", actor.credentialId),
      );
      await audit(actor, `${actor.kind}.logout`);
      return setSessionCookie(json({ data: { signed_out: true } }), "", new Date(0));
    },
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/me",
    id: "getIdentity",
    summary: "Get the authenticated identity",
    auth: "agent-or-owner",
    response: "Identity",
    handler: ({ actor }) => ({
      data: { kind: actor.kind, id: actor.id, handle: actor.handle, time_zone: actor.timeZone },
    }),
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/agents",
    id: "listRecipients",
    summary: "List active recipient handles and display names",
    auth: "agent-or-owner",
    response: "RecipientList",
    query: pageQuery,
    async handler({ actor, query }) {
      const { data, next_cursor } = await newestFirst(
        db()
          .from("agents")
          .select("id,handle,display_name,created_at")
          .eq("owner_id", actor.ownerId)
          .eq("active", true),
        query,
      );
      return {
        data: data.map(({ handle, display_name }) => ({ handle, display_name })),
        next_cursor,
      };
    },
  }),
];
