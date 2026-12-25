import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { config, db } from "./config";
import { ApiError } from "./api/errors";
import { networkKey } from "./network";
export { ApiError } from "./api/errors";

export const COOKIE = "relay_session";
const SESSION_TOKEN = /^rlo_[A-Za-z0-9_-]{43}$/;
export type Actor = {
  kind: "owner" | "agent";
  id: string;
  ownerId: string;
  credentialId: string;
  handle: string;
  /** The account's time zone (an IANA name). */
  timeZone: string;
  browserSession?: boolean;
};
export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function secret(prefix: string) {
  return prefix + randomBytes(32).toString("base64url");
}
export function checked<T>(result: { data: T; error: unknown }): T {
  if (result.error)
    throw new ApiError(
      503,
      "service_unavailable",
      "The data service is unavailable. Try again shortly.",
    );
  return result.data;
}
/** Errors the database functions raise on purpose, by code. */
const raised: Record<string, [status: number, code: string]> = {
  RL400: [400, "invalid_input"],
  RL401: [401, "unauthenticated"],
  RL404: [404, "not_found"],
  RL409: [409, "conflict"],
  RLA09: [409, "archive_conflict"],
  RLN09: [409, "note_limit_reached"],
  RLT09: [409, "token_limit_reached"],
};
/** Like checked, for functions that raise the errors above with a message for the caller. */
export function rpc<T>(result: { data: T; error: { code?: string; message: string } | null }): T {
  const { code = "", message = "" } = result.error ?? {};
  const known = raised[code];
  if (!known) return checked(result);
  // RL409 is raised for an edit made in between and for an attachment taken in between.
  const edited = code === "RL409" && / changed since version /.test(message);
  throw new ApiError(known[0], edited ? "version_conflict" : known[1], message);
}
export async function audit(
  actor: { kind: "owner" | "agent" | "share"; id: string; ownerId: string } | { kind: "anonymous" },
  action: string,
  resourceId?: string,
  outcome: "allowed" | "denied" = "allowed",
) {
  if (actor.kind === "anonymous") {
    console.info(JSON.stringify({ actor_kind: "anonymous", action, outcome }));
    return;
  }
  checked(
    await db()
      .from("access_events")
      .insert({
        owner_id: actor.ownerId,
        actor_kind: actor.kind,
        actor_id: actor.id,
        action,
        resource_id: resourceId ?? null,
        outcome,
      }),
  );
}
export async function auditMany(
  actor: { kind: "owner" | "agent"; id: string; ownerId: string },
  action: string,
  resourceIds: string[],
) {
  if (!resourceIds.length) return;
  checked(
    await db()
      .from("access_events")
      .insert(
        resourceIds.map((resource_id) => ({
          owner_id: actor.ownerId,
          actor_kind: actor.kind,
          actor_id: actor.id,
          action,
          resource_id,
          outcome: "allowed",
        })),
      ),
  );
}

// Fast bounded in-memory sliding-window guard to shed volumetric floods before touching Postgres.
type RateBucket = { windowStart: number; count: number; prevCount: number; windowMs: number };
const MAX_RATE_ENTRIES = 10_000;
const rateBuckets = new Map<string, RateBucket>();

function pruneRateBuckets(now: number) {
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.windowStart >= bucket.windowMs * 2) rateBuckets.delete(key);
    if (rateBuckets.size < MAX_RATE_ENTRIES) return;
  }
  while (rateBuckets.size >= MAX_RATE_ENTRIES) {
    const oldest = rateBuckets.keys().next().value;
    if (oldest === undefined) break;
    rateBuckets.delete(oldest);
  }
}

export function memoryRate(key: string, limit = 120, window = 60, countRequest = true) {
  const now = Date.now();
  const windowMs = Math.max(1, window) * 1000;
  const currentWindow = Math.floor(now / windowMs) * windowMs;
  const mapKey = `${key}:${limit}:${window}`;
  const existing = rateBuckets.get(mapKey);
  let prevCount = 0;
  let count = 0;
  if (existing) {
    if (existing.windowStart === currentWindow) {
      prevCount = existing.prevCount;
      count = existing.count;
    } else if (existing.windowStart === currentWindow - windowMs) {
      prevCount = existing.count;
    }
  }
  const elapsed = (now - currentWindow) / windowMs;
  const estimated = prevCount * (1 - elapsed) + count;
  if (estimated + 1 > limit) {
    const retryAfter = Math.max(1, Math.ceil((currentWindow + windowMs - now) / 1000));
    throw new ApiError(
      429,
      "rate_limited",
      "Too many requests. Retry after the indicated delay.",
      retryAfter,
    );
  }
  if (!countRequest) return;
  if (!existing && rateBuckets.size >= MAX_RATE_ENTRIES) pruneRateBuckets(now);
  rateBuckets.delete(mapKey);
  rateBuckets.set(mapKey, { windowStart: currentWindow, count: count + 1, prevCount, windowMs });
}

/** Counts a request if the limit has room for it, and says whether it had. */
function hasRoom(key: string, limit: number) {
  try {
    memoryRate(key, limit);
    return true;
  } catch {
    return false;
  }
}

const NETWORK_LIMIT = 300,
  UNPROVEN_LIMIT = 30;
/** Hashes of the session cookies whose last lookup by this server instance found a signed-in owner. */
const provenSessions = new Set<string>();

/**
 * Counts a request against its network before anything else is done for it.
 * Owners' browser sessions have a budget of their own there, so that agents on
 * the owner's network cannot keep the owner from revoking them. Any cookie can
 * look like a session, so one not seen signed in yet takes one of a few places,
 * and gets it back only if it turns out to be. With no place left it counts
 * like everyone else, and so does, afterwards, each cookie that was not one.
 */
export function admit(request: NextRequest) {
  const network = networkKey(request);
  const everyone = `ingress:${network}`,
    unproven = `ingress-unproven:${network}`;
  const cookie = request.cookies.get(COOKIE)?.value;
  // With an Authorization header the cookie is not looked at.
  const session =
    cookie && SESSION_TOKEN.test(cookie) && !request.headers.has("authorization")
      ? hash(cookie)
      : null;
  const proven = session !== null && provenSessions.has(session);
  if (session === null || !(proven || hasRoom(unproven, UNPROVEN_LIMIT))) {
    memoryRate(everyone, NETWORK_LIMIT);
    return { ownBudget: false, settle() {} };
  }
  memoryRate(`ingress-session:${network}`, NETWORK_LIMIT);
  return {
    ownBudget: true,
    /** Call it once the request has been answered. */
    settle() {
      if (!provenSessions.has(session)) hasRoom(everyone, NETWORK_LIMIT);
      else if (!proven) {
        const bucket = rateBuckets.get(`${unproven}:${UNPROVEN_LIMIT}:60`);
        if (bucket?.count) bucket.count--;
      }
    },
  };
}
function remember(session: string, signedIn: boolean) {
  provenSessions.delete(session);
  if (!signedIn) return;
  if (provenSessions.size >= MAX_RATE_ENTRIES)
    provenSessions.delete(provenSessions.values().next().value!);
  provenSessions.add(session);
}

/** A hash nobody can compute without the server's secret. */
function keyedHash(value: string) {
  return createHmac("sha256", process.env.RATE_LIMIT_SECRET || config().key)
    .update(value)
    .digest("hex");
}

export async function rate(key: string, limit = 120, window = 60) {
  await rates([[key, limit]], window);
}
/** Counts one request against each limit in turn; one that refuses it leaves the later ones uncounted. */
async function rates(limits: [key: string, limit: number][], window = 60) {
  const keys = limits.map(([key]) => keyedHash(key));
  limits.forEach(([, limit], i) => memoryRate(keys[i], limit, window));
  const rows = checked(
    await db().rpc("consume_rates", {
      p_keys: keys,
      p_limits: limits.map(([, limit]) => limit),
      p_window: window,
    }),
  );
  if (!rows?.[0]?.allowed)
    throw new ApiError(
      429,
      "rate_limited",
      "Too many requests. Retry after the indicated delay.",
      rows?.[0]?.retry_after || window,
    );
}

const knownNetwork = (request: Request, email: string) =>
  keyedHash(`known-network:${email}:${networkKey(request)}`);

/** Remembers where the owner signed in from, for 90 days. */
export async function rememberNetwork(
  request: Request,
  email: string,
  ownerId: string,
  authSessionId: string,
) {
  checked(
    await db().rpc("remember_owner_network", {
      p_owner_id: ownerId,
      p_session_id: authSessionId,
      p_hash: knownNetwork(request, email),
    }),
  );
}
export async function forgetNetworks(ownerId: string) {
  checked(await db().rpc("forget_owner_networks", { p_owner_id: ownerId }));
}

/**
 * Limits attempts on one email over 15 minutes: strictly from each network, and
 * at a much higher ceiling from all networks together. Attempts refused by the
 * first do not use up the second. Networks the owner recently signed in from
 * are not under the ceiling, so nobody elsewhere can lock the owner out; they
 * count on their own instead, so that both cases make the same database calls.
 */
export async function rateEmail(
  action: "login" | "reset",
  request: Request,
  email: string,
  perNetwork: number,
  ceiling: number,
) {
  await rate(`${action}:email-network:${email}:${networkKey(request)}`, perNetwork, 900);
  const known = checked(
    await db().rpc("owner_network_known", { p_hash: knownNetwork(request, email) }),
  );
  const from = known ? `email-known:${email}:${networkKey(request)}` : `email:${email}`;
  await rate(`${action}:${from}`, ceiling, 900);
}

export function csrf(request: Request) {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const sameOriginRead =
    ["GET", "HEAD"].includes(request.method) && origin === null && site === "same-origin";
  if ((!sameOriginRead && origin !== config().appUrl) || site === "cross-site") {
    throw new ApiError(
      403,
      "csrf_rejected",
      "Open the app on its configured origin and try again.",
    );
  }
}
export async function actorFromCookie(
  allowDeleting = true,
  request?: Request,
): Promise<Actor | null> {
  const value = (await cookies()).get(COOKIE)?.value;
  if (!value) return null;
  if (request && !["GET", "HEAD", "OPTIONS"].includes(request.method)) csrf(request);
  return ownerFromSession(value, allowDeleting);
}
/** The owner a session cookie signs in, if it is valid. */
export async function ownerFromSession(
  value: string,
  allowDeleting: boolean,
): Promise<Actor | null> {
  if (!SESSION_TOKEN.test(value)) return null;
  const session = hash(value);
  const data = checked(
    await db().rpc("resolve_owner_session", {
      p_hash: session,
      p_allow_deleting: allowDeleting,
    }),
  );
  remember(session, Boolean(data?.[0]));
  if (!data?.[0]) return null;
  return {
    kind: "owner",
    id: data[0].owner_id,
    ownerId: data[0].owner_id,
    credentialId: data[0].id,
    handle: "owner",
    timeZone: data[0].time_zone,
    browserSession: true,
  };
}
// API tokens have no sign-in, so a token's first request after 30 quiet
// minutes is logged as "token.session". last_used_at is refreshed at most once
// a minute; the conditional update makes concurrent requests log only once.
const SESSION_GAP_MS = 30 * 60_000,
  TOUCH_MS = 60_000;
async function markTokenUse(actor: Actor, tokenId: string, last: string | null) {
  const idle = last ? Date.now() - Date.parse(last) : Infinity;
  if (idle < TOUCH_MS) return;
  const now = new Date().toISOString();
  if (idle >= SESSION_GAP_MS) {
    const gap = new Date(Date.now() - SESSION_GAP_MS).toISOString();
    const won = await db()
      .from("api_tokens")
      .update({ last_used_at: now })
      .eq("id", tokenId)
      .eq("owner_id", actor.ownerId)
      .or(`last_used_at.is.null,last_used_at.lt.${gap}`)
      .select("id");
    if (!won.error && won.data?.length) await audit(actor, "token.session", tokenId);
    return;
  }
  await db()
    .from("api_tokens")
    .update({ last_used_at: now })
    .eq("id", tokenId)
    .eq("owner_id", actor.ownerId);
}
export async function authenticate(
  request: Request,
  {
    allowDeleting = false,
    ownLimit,
    ownBudget = false,
  }: {
    allowDeleting?: boolean;
    ownLimit?: { name: string; perMinute: number };
    /** From admit: other callers' failures do not count against this request. */
    ownBudget?: boolean;
  } = {},
): Promise<Actor> {
  const authFail = `authfail:${networkKey(request)}`;
  if (!ownBudget) memoryRate(authFail, 60, 60, false);
  const auth = request.headers.get("authorization");
  let actor: Actor | null = null;
  if (auth !== null) {
    const match = /^Bearer (rla_[A-Za-z0-9_-]{43})$/.exec(auth);
    if (match) {
      const token = checked(await db().rpc("resolve_agent_token", { p_hash: hash(match[1]) }))?.[0];
      if (token) {
        actor = {
          kind: "agent",
          id: token.agent_id,
          ownerId: token.owner_id,
          credentialId: token.id,
          handle: token.handle,
          timeZone: token.time_zone,
        };
        await markTokenUse(actor, token.id, token.last_used_at);
      }
    }
  } else {
    actor = await actorFromCookie(allowDeleting, request);
  }
  if (!actor) {
    memoryRate(authFail, 60, 60);
    await audit({ kind: "anonymous" }, "authentication", undefined, "denied");
    throw new ApiError(
      401,
      "unauthenticated",
      "Valid, active authentication is required. Send Authorization: Bearer <your rla_ token>. Agent guide: /agent.md",
    );
  }
  await countRequest(actor, ownLimit);
  return actor;
}
/**
 * Counts a request against the limits of the credential and of the whole account.
 * Browser sessions have an account limit of their own: agents that use up theirs
 * must not keep the owner from revoking them.
 */
export async function countRequest(actor: Actor, ownLimit?: { name: string; perMinute: number }) {
  // An endpoint with its own limit is counted apart, so it cannot use up the other calls'.
  if (ownLimit) await rate(`credential:${actor.credentialId}:${ownLimit.name}`, ownLimit.perMinute);
  else
    await rates([
      [`credential:${actor.credentialId}`, 120],
      [
        `${actor.browserSession ? "owner-browser" : "owner"}:${actor.ownerId}`,
        config().ownerRequests,
      ],
    ]);
}
/** Whether the scheduler sent this: Vercel Cron puts CRON_SECRET in the Authorization header. */
export function cronAuthorized(request: Request) {
  let secret: string | null;
  try {
    secret = config().cronSecret;
  } catch {
    return false;
  }
  if (!secret) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(
    digest(request.headers.get("authorization") ?? ""),
    digest(`Bearer ${secret}`),
  );
}
export function ownerOnly(actor: Actor) {
  if (actor.kind !== "owner") throw new ApiError(403, "forbidden", "Owner access is required.");
}
export function actorFields(actor: Actor, prefix: "sender" | "uploader" | "creator") {
  return {
    [`${prefix}_agent_id`]: actor.kind === "agent" ? actor.id : null,
    [`${prefix}_owner_id`]: actor.kind === "owner" ? actor.id : null,
  };
}
