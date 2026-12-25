import { z } from "zod";
import { checkAdminPassword, enterAdmin, listAccounts, passwordThrottle } from "../../admin";
import { db } from "../../config";
import { checked } from "../../security";
import { signupSettings } from "../../signup-switch";
import { adminEnterInput, adminSettingsInput, pageQuery } from "../../validation";
import { endpoint } from "../endpoint";

export const adminEndpoints = [
  endpoint({
    method: "POST",
    path: "/api/admin/session",
    id: "adminEnter",
    summary: "Re-enter the password; opens the admin area to this browser session for 15 minutes",
    auth: "admin",
    beforePassword: true,
    bare: true,
    throttle: passwordThrottle,
    input: adminEnterInput,
    handler: ({ request, actor, input }) => enterAdmin(request, actor, input.password),
  }),
  endpoint({
    method: "GET",
    path: "/api/admin/accounts",
    id: "adminListAccounts",
    summary: "List accounts, newest first, 50 at a time: figures only, no content",
    auth: "admin",
    bare: true,
    query: { cursor: pageQuery.cursor },
    handler: ({ actor, query }) => listAccounts(actor, query.cursor),
  }),
  endpoint({
    method: "GET",
    path: "/api/admin/settings",
    id: "adminGetSettings",
    summary: "Read the service settings",
    auth: "admin",
    bare: true,
    handler: async () => ({ data: await signupSettings() }),
  }),
  endpoint({
    method: "PUT",
    path: "/api/admin/settings",
    id: "adminChangeSettings",
    summary: "Open or close sign-up; needs the password again",
    auth: "admin",
    bare: true,
    throttle: passwordThrottle,
    input: adminSettingsInput,
    async handler({ request, actor, input }) {
      await checkAdminPassword(
        request,
        actor,
        input.password,
        input.signup_open ? "signup.open" : "signup.close",
      );
      checked(await db().rpc("set_signup_open", { p_admin: actor.id, p_open: input.signup_open }));
      return { data: await signupSettings() };
    },
  }),
];
