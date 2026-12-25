import "server-only";
import { createClient } from "@supabase/supabase-js";
import { timedFetch } from "./timing";

export function configurationStatus(): "missing" | "invalid" | "present" {
  if (
    ![process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, process.env.APP_URL].every(
      Boolean,
    )
  )
    return "missing";
  try {
    config();
    return "present";
  } catch {
    return "invalid";
  }
}

function ownerLimit(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const limit = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error(`Invalid ${name}. Use a positive integer.`);
  return limit;
}

/** The accounts ADMIN_USER_IDS lists. One entry that is not a UUID leaves nobody an admin. */
function adminIds() {
  const ids = (process.env.ADMIN_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  return ids.every((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) ? ids : [];
}

/** The exact origin of this copy of Relay, from APP_URL. */
function appOrigin() {
  const { APP_URL } = process.env;
  if (!APP_URL) throw new Error("Relay is not configured. Follow README setup instructions.");
  const url = new URL(APP_URL);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid app URL.");
  if (
    process.env.NODE_ENV === "production" &&
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(url.hostname)
  ) {
    throw new Error("Production APP_URL must use HTTPS.");
  }
  return url.origin;
}

/** The origin to give clients: APP_URL's, or the one they called while APP_URL is not configured. */
export function serviceOrigin(headers: Headers) {
  try {
    return appOrigin();
  } catch {
    const secure = headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https";
    const called = `${secure ? "https" : "http"}://${headers.get("host") ?? ""}`;
    return URL.canParse(called) ? new URL(called).origin : "http://localhost:3000";
  }
}

export function config() {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Relay is not configured. Follow README setup instructions.");
  }
  const storageOrigin = new URL(SUPABASE_URL);
  if (!["http:", "https:"].includes(storageOrigin.protocol))
    throw new Error("Invalid Supabase URL.");
  return {
    supabaseUrl: SUPABASE_URL,
    key: SUPABASE_SERVICE_ROLE_KEY,
    appUrl: appOrigin(),
    bucket: process.env.STORAGE_BUCKET || "relay-private",
    storageLimit: ownerLimit("OWNER_STORAGE_LIMIT_BYTES", 2_000_000_000),
    agentLimit: ownerLimit("OWNER_AGENT_LIMIT", 30),
    noteLimit: ownerLimit("OWNER_NOTE_LIMIT", 5000),
    tokenLimit: ownerLimit("AGENT_TOKEN_LIMIT", 10),
    ownerRequests: ownerLimit("OWNER_REQUESTS_PER_MINUTE", 1200),
    signupHourlyLimit: ownerLimit("SIGNUP_HOURLY_LIMIT", 200),
    signupDisabled: process.env.SIGNUP_DISABLED === "1",
    adminIds: adminIds(),
    // Too short counts as unset: the cron endpoint then does not exist.
    cronSecret: (process.env.CRON_SECRET ?? "").length >= 32 ? process.env.CRON_SECRET! : null,
  };
}
/** The data service. With a signal, every call of this client stops when it fires. */
export function db(signal?: AbortSignal) {
  const c = config();
  return createClient(c.supabaseUrl, c.key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: signal ? (input, init) => timedFetch(input, { ...init, signal }) : timedFetch,
    },
  });
}
