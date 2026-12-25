import "server-only";
import { z } from "zod";
import { config, db } from "./config";
import { Actor, ApiError, audit, checked, forgetNetworks, rate, rateEmail } from "./security";
import { requireCaptcha } from "./captcha";
import { networkKey } from "./network";
import { removeObjects } from "./delivery-delete";
import { ownerResetConfirmInput } from "./validation";

function authUnavailable(): never {
  throw new ApiError(
    503,
    "service_unavailable",
    "The authentication service is unavailable. Try again shortly.",
  );
}

function invalidReset(): never {
  throw new ApiError(
    400,
    "invalid_reset_token",
    "This password reset link is invalid or has expired. Request a new link.",
  );
}

async function ownerUser(ownerId: string) {
  const result = await db().auth.admin.getUserById(ownerId);
  if (result.error || !result.data.user?.email) authUnavailable();
  return { email: result.data.user.email, created_at: result.data.user.created_at };
}

export const ownerEmail = async (ownerId: string) => (await ownerUser(ownerId)).email.toLowerCase();

export async function verifyCurrentPassword(ownerId: string, password: string) {
  const { email } = await ownerUser(ownerId);
  const client = db();
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error?.status === 429)
    throw new ApiError(429, "rate_limited", "Too many password attempts. Try again shortly.", 60);
  if (error && (!error.status || error.status >= 500)) authUnavailable();
  if (error || data.user?.id !== ownerId || !data.session)
    throw new ApiError(
      401,
      "login_failed",
      "The current password is incorrect. Check it and try again.",
    );
  return { client, accessToken: data.session.access_token };
}

function checkPasswordUpdate(error: { code?: string } | null) {
  if (
    error?.code === "weak_password" ||
    error?.code === "validation_failed" ||
    error?.code === "same_password"
  )
    throw new ApiError(400, "invalid_input", "Choose a stronger password and try again.");
  if (error) authUnavailable();
}

async function revokeBrowserSessions(ownerId: string, keep?: string) {
  let query = db()
    .from("owner_sessions")
    .update({ revoked_at: new Date().toISOString() })
    .eq("owner_id", ownerId)
    .is("revoked_at", null);
  if (keep) query = query.neq("id", keep);
  checked(await query);
}

export async function ownerAccount(actor: Actor) {
  const { storageLimit, agentLimit } = config();
  const [user, usage] = await Promise.all([
    ownerUser(actor.ownerId),
    db().rpc("owner_usage", { p_owner_id: actor.ownerId }).then(checked),
  ]);
  return {
    data: {
      email: user.email,
      created_at: user.created_at,
      time_zone: actor.timeZone,
      usage: {
        storage_bytes: Number(usage[0].storage_bytes),
        storage_limit_bytes: storageLimit,
        agents: Number(usage[0].agents),
        agent_limit: agentLimit,
      },
    },
  };
}

export async function updateOwnerAccount(actor: Actor, timeZone: string) {
  checked(
    await db().from("owner_settings").upsert({ owner_id: actor.ownerId, time_zone: timeZone }),
  );
  await audit(actor, "owner.account.update");
  return ownerAccount({ ...actor, timeZone });
}

export async function changeOwnerPassword(actor: Actor, current: string, next: string) {
  await rate(`password-change:${actor.ownerId}`, 5, 300);
  const { client, accessToken } = await verifyCurrentPassword(actor.ownerId, current);
  try {
    const sessionId = z.uuid().parse(tokenClaims(accessToken).session_id);
    // The provider preserves the session authorizing this password update.
    // Point the current Relay cookie at it before changing the password.
    const rebound = checked(
      await db()
        .from("owner_sessions")
        .update({ auth_session_id: sessionId })
        .eq("owner_id", actor.ownerId)
        .eq("id", actor.credentialId)
        .is("revoked_at", null)
        .select("id"),
    );
    if (!rebound?.length)
      throw new ApiError(401, "unauthenticated", "Sign in again before changing your password.");
  } catch (error) {
    await client.auth.signOut({ scope: "local" });
    throw error;
  }
  checkPasswordUpdate(
    (await client.auth.updateUser({ password: next, current_password: current })).error,
  );
  // The admin area opened with the old password.
  checked(
    await db()
      .from("owner_sessions")
      .update({ admin_verified_at: null })
      .eq("id", actor.credentialId),
  );
  await revokeBrowserSessions(actor.ownerId, actor.credentialId);
  await forgetNetworks(actor.ownerId);
  await audit(actor, "owner.password.change");
  return { data: { changed: true } };
}

async function revokeAccess(ownerId: string, keepSession: string | null) {
  return checked(
    await db().rpc("revoke_owner_access", { p_owner_id: ownerId, p_keep_session: keepSession }),
  )[0] as { sessions: number; tokens: number; share_links: number };
}

export async function revokeAllAccess(actor: Actor, password: string) {
  await rate(`revoke-all:${actor.ownerId}`, 5, 300);
  const { client } = await verifyCurrentPassword(actor.ownerId, password);
  await client.auth.signOut({ scope: "local" });
  return { data: await revokeAccess(actor.ownerId, actor.credentialId) };
}

export async function requestPasswordReset(request: Request, email: string, captcha?: string) {
  await rate(`reset:network:${networkKey(request)}`, 5, 300);
  await requireCaptcha(request, "password-reset", captcha);
  await rateEmail("reset", request, email, 5, 20);
  // Provider errors (including email limits and absent users) share one response.
  const { error } = await db().auth.resetPasswordForEmail(email, {
    redirectTo: `${config().appUrl}/reset-password`,
  });
  if (error && (!error.status || error.status >= 500))
    console.warn(JSON.stringify({ action: "owner.password.recovery", outcome: "provider_error" }));
  return { data: { sent: true } };
}

function tokenClaims(jwt: string) {
  return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
}

function recoverySessionId(jwt: string) {
  try {
    const claims = tokenClaims(jwt);
    // Recovery-specific AMR only. Implicit GoTrue links can use the same
    // "otp" method as ordinary sign-in, and the URL fragment is user input.
    if (
      Array.isArray(claims.amr) &&
      claims.amr.some((entry: { method?: string } | null) => entry?.method === "recovery")
    )
      return z.uuid().parse(claims.session_id);
  } catch {
    /* Malformed credential. */
  }
  return invalidReset();
}

export async function confirmPasswordReset(
  request: Request,
  input: z.infer<typeof ownerResetConfirmInput>,
) {
  await rate(`reset-confirm:network:${networkKey(request)}`, 10, 300);
  const client = db();
  let userId: string;
  if ("token_hash" in input) {
    const { data, error } = await client.auth.verifyOtp({
      type: "recovery",
      token_hash: input.token_hash,
    });
    if (error && (!error.status || error.status >= 500)) authUnavailable();
    if (error || !data.user || !data.session) invalidReset();
    userId = data.user.id;
  } else {
    const sessionId = recoverySessionId(input.access_token);
    const { data, error } = await client.auth.getUser(input.access_token);
    if (error && (!error.status || error.status >= 500)) authUnavailable();
    if (error || !data.user) invalidReset();
    userId = data.user.id;
    const active = checked(
      await db().rpc("owner_auth_session_active", { p_owner_id: userId, p_session_id: sessionId }),
    );
    if (!active) invalidReset();
  }
  // GoTrue's admin password update revokes all of the user's Auth sessions.
  checkPasswordUpdate(
    (await db().auth.admin.updateUserById(userId, { password: input.password })).error,
  );
  if (input.revoke_access) await revokeAccess(userId, null);
  else await revokeBrowserSessions(userId);
  await forgetNetworks(userId);
  await audit({ kind: "owner", id: userId, ownerId: userId }, "owner.password.reset");
  return { data: { changed: true } };
}

export async function deleteOwnerAccount(actor: Actor, password: string) {
  const ownerId = actor.ownerId;
  await rate(`account-delete:${ownerId}`, 5, 300);
  const verification = await verifyCurrentPassword(ownerId, password);
  await verification.client.auth.signOut({ scope: "local" });
  const client = db();
  const storage = client.storage.from(config().bucket);
  checked(await client.rpc("start_owner_deletion", { p_owner_id: ownerId }));
  checked(
    await client
      .from("api_tokens")
      .update({ revoked_at: new Date().toISOString() })
      .eq("owner_id", ownerId)
      .is("revoked_at", null),
  );

  // Keep the database rows until each Storage removal succeeds. A retry can
  // find the same paths after a partial failure, including unregistered chunks.
  const progress = checked(
    await client.from("owner_deletions").select("last_file_id").eq("owner_id", ownerId).single(),
  )!;
  let after = progress.last_file_id as string;
  for (;;) {
    const files =
      checked(
        await client
          .from("files")
          .select("id,object_path")
          .eq("owner_id", ownerId)
          .gt("id", after)
          .order("id")
          .limit(25),
      ) ?? [];
    if (!files.length) break;
    const paths = new Set<string>();
    for (const file of files) {
      paths.add(file.object_path);
      paths.add(`pending/${file.id}`);
      paths.add(`sealed/${file.id}`);
      for (;;) {
        const chunks = checked(await storage.list(`chunks/${file.id}`, { limit: 100 })) ?? [];
        if (!chunks.length) break;
        if (!(await removeObjects(chunks.map(({ name }) => `chunks/${file.id}/${name}`))))
          throw new ApiError(
            503,
            "storage_unavailable",
            "Could not remove all account files. Retry account deletion.",
          );
      }
    }
    // Also honor any legacy chunk paths recorded in PostgreSQL.
    for (let start = 0; ; start += 100) {
      const chunks =
        checked(
          await client
            .from("file_upload_chunks")
            .select("object_path")
            .eq("owner_id", ownerId)
            .in(
              "file_id",
              files.map(({ id }) => id),
            )
            .order("object_path")
            .range(start, start + 99),
        ) ?? [];
      for (const chunk of chunks) paths.add(chunk.object_path);
      if (chunks.length < 100) break;
    }
    if (!(await removeObjects([...paths])))
      throw new ApiError(
        503,
        "storage_unavailable",
        "Could not remove all account files. Retry account deletion.",
      );
    after = files[files.length - 1].id;
    checked(
      await client
        .from("owner_deletions")
        .update({ last_file_id: after })
        .eq("owner_id", ownerId)
        .lt("last_file_id", after),
    );
  }

  // Auth deletion cascades through every tenant table and auth session in
  // PostgreSQL. If it fails the marker and rows are still available for retry.
  if ((await client.auth.admin.deleteUser(ownerId)).error) authUnavailable();
  return { data: { deleted: true } };
}
