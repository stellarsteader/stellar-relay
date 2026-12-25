import {
  changeOwnerPassword,
  deleteOwnerAccount,
  ownerAccount,
  revokeAllAccess,
  updateOwnerAccount,
} from "../../owner-account";
import {
  ownerAccountPatchInput,
  ownerDeleteInput,
  ownerPasswordInput,
  ownerRevokeAllInput,
} from "../../validation";
import { setSessionCookie } from "../../web-auth";
import { endpoint } from "../endpoint";
import { json } from "../http";

// The account page and deletion stay reachable after a partial cleanup.
export const ownerAccountEndpoints = [
  endpoint({
    method: "GET",
    path: "/api/owner/account",
    id: "ownerAccount",
    summary: "Read the signed-in owner’s account details and quota usage",
    auth: "owner",
    sameOrigin: true,
    whileDeleting: true,
    response: "OwnerAccount",
    handler: ({ actor }) => ownerAccount(actor),
  }),
  endpoint({
    method: "PATCH",
    path: "/api/owner/account",
    id: "ownerAccountUpdate",
    summary: "Change the account’s time zone, which reminder times are read in",
    auth: "owner",
    response: "OwnerAccount",
    input: ownerAccountPatchInput,
    handler: ({ actor, input }) => updateOwnerAccount(actor, input.time_zone),
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/password",
    id: "ownerPassword",
    summary: "Change the owner password and revoke other owner browser sessions",
    auth: "owner",
    response: "OwnerPasswordChanged",
    input: ownerPasswordInput,
    handler: ({ actor, input }) =>
      changeOwnerPassword(actor, input.current_password, input.new_password),
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/account/revoke-all",
    id: "ownerRevokeAll",
    summary: "Sign out the other browser sessions and revoke all agent tokens and share links",
    auth: "owner",
    response: "OwnerAccessRevoked",
    input: ownerRevokeAllInput,
    handler: ({ actor, input }) => revokeAllAccess(actor, input.current_password),
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/account/delete",
    id: "ownerAccountDelete",
    summary: "Permanently delete the signed-in owner, account data and private files",
    auth: "owner",
    whileDeleting: true,
    response: "OwnerAccountDeleted",
    input: ownerDeleteInput,
    handler: async ({ actor, input }) =>
      setSessionCookie(json(await deleteOwnerAccount(actor, input.password)), "", new Date(0)),
  }),
];
