import "server-only";
import { cookies } from "next/headers";
import { isMarked } from "./admin-mark";
import { config, db } from "./config";
import { networkKey } from "./network";
import { pageOf } from "./page";
import { ownerEmail, verifyCurrentPassword } from "./owner-account";
import {
  type Actor,
  ApiError,
  checked,
  COOKIE,
  csrf,
  ownerFromSession,
  rateEmail,
} from "./security";
import type { PageQuery } from "./validation";

/** How long a re-entered password opens the admin area. */
const VERIFIED_MS = 15 * 60_000;
const PAGE = 50;

type AdminAction = "enter" | "accounts.list" | "signup.open" | "signup.close";
/** openFor: how much longer the area stays open to this session, in milliseconds. */
export type Admin = Actor & { openFor: number };

/**
 * The account of this session cookie when ADMIN_USER_IDS lists it, and did when it signed in. Null for
 * everyone else and when anything fails: callers then answer as if the admin
 * area did not exist.
 */
export async function adminFromSession(cookie: string | undefined): Promise<Admin | null> {
  try {
    const { adminIds } = config();
    if (!cookie || !adminIds.length || !isMarked(cookie)) return null;
    const actor = await ownerFromSession(cookie, false);
    if (!actor || !adminIds.includes(actor.id)) return null;
    const session = checked(
      await db()
        .from("owner_sessions")
        .select("admin_verified_at")
        .eq("id", actor.credentialId)
        .single(),
    )!;
    const at = session.admin_verified_at ? Date.parse(session.admin_verified_at) : 0;
    return { ...actor, openFor: Math.max(0, at + VERIFIED_MS - Date.now()) };
  } catch (error) {
    console.error(JSON.stringify({ action: "admin.session", reason: String(error) }));
    return null;
  }
}

/** The admin calling an API address: a browser session, from the app's own pages only. */
export async function adminCaller(request: Request) {
  if (request.headers.has("authorization")) return null;
  try {
    csrf(request);
  } catch {
    return null;
  }
  return adminFromSession((await cookies()).get(COOKIE)?.value);
}

/** Records what an admin did, before they get to see it. */
export async function adminEvent(
  admin: Actor,
  action: AdminAction,
  outcome: "allowed" | "denied" = "allowed",
) {
  checked(await db().from("admin_events").insert({ admin_id: admin.id, action, outcome }));
}

/** The password limits of signing in, which these attempts share. */
export const passwordThrottle = ({ request }: { request: Request }) =>
  [[`login:network:${networkKey(request)}`, 5, 60]] as [string, number, number][];

/** Checks the admin's password again before an action, counting the attempt as a sign-in. */
export async function checkAdminPassword(
  request: Request,
  admin: Actor,
  password: string,
  action: AdminAction,
) {
  await rateEmail("login", request, await ownerEmail(admin.id), 10, 100);
  try {
    const { client } = await verifyCurrentPassword(admin.id, password);
    await client.auth.signOut({ scope: "local" });
  } catch (error) {
    if (error instanceof ApiError && error.code === "login_failed")
      await adminEvent(admin, action, "denied");
    throw error;
  }
}

export async function enterAdmin(request: Request, admin: Actor, password: string) {
  await checkAdminPassword(request, admin, password, "enter");
  const at = checked(
    await db().rpc("admin_enter", { p_admin: admin.id, p_session: admin.credentialId }),
  ) as string | null;
  if (!at) throw new ApiError(401, "unauthenticated", "Sign in again.");
  return { data: { open_seconds: VERIFIED_MS / 1000 } };
}

type AccountRow = {
  id: string;
  email: string | null;
  created_at: string;
  email_verified: boolean;
  last_sign_in_at: string | null;
  storage_bytes: number;
  agents: number;
  deliveries: number;
  notes: number;
};
/** One page of all accounts, newest first: figures only, no content. */
export async function listAccounts(admin: Actor, cursor: PageQuery["cursor"]) {
  const { storageLimit, agentLimit } = config();
  const rows = checked(
    await db().rpc("admin_accounts", { p_cursor: cursor, p_limit: PAGE + 1 }),
  ) as AccountRow[];
  await adminEvent(admin, "accounts.list");
  const { data, next_cursor } = pageOf(rows, PAGE);
  return {
    data: data.map((row) => ({
      ...row,
      storage_limit_bytes: storageLimit,
      agent_limit: agentLimit,
    })),
    next_cursor,
  };
}
