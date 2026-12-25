import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const envFile = fileURLToPath(new URL("../../.env.test.local", import.meta.url));

/** Names this run's fixtures, so parallel or interrupted runs never collide. */
export const run = randomUUID().slice(0, 8);
/** A documentation-range client address in a /64 of its own, so per-network limits start fresh on every run. */
export const clientAddress = () =>
  `2001:db8:${randomBytes(2).toString("hex")}:${randomBytes(2).toString("hex")}::1`;
const network = clientAddress();

export function isLoopback(url: string | undefined) {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url ?? "").hostname);
  } catch {
    return false;
  }
}

/**
 * Every integration test calls this first. It reads .env.test.local (never
 * .env.local) and refuses any Supabase that is not on this machine.
 */
export function localSupabase() {
  try {
    process.loadEnvFile(envFile);
  } catch {
    /* reported below */
  }
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STORAGE_BUCKET } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY)
    throw new Error("No test environment. Start local Supabase, then run npm run test:env.");
  if (!isLoopback(SUPABASE_URL))
    throw new Error(
      "Refusing to run: SUPABASE_URL is not on this machine. Integration tests only use local Supabase.",
    );
  const connect = () =>
    createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  const client = connect();
  return { connect, client, storage: client.storage.from(STORAGE_BUCKET || "relay-private") };
}
type Local = ReturnType<typeof localSupabase>;

/** A failed check. Its label is ours, so unlike other errors it is safe to print. */
class CheckFailed extends Error {}
export function checker(print = true) {
  let checks = 0;
  return {
    ok(condition: unknown, label: string) {
      if (!condition) throw new CheckFailed(label);
      checks++;
      if (print) console.log(`PASS ${label}`);
    },
    count: () => checks,
  };
}
export function reportFailure(stage: string, error: unknown) {
  console.error(
    `FAIL at stage: ${stage}. ${error instanceof CheckFailed ? error.message : "Secret-bearing details suppressed."}`,
  );
  process.exitCode = 1;
}
export function data<R extends { data: unknown; error: unknown }>(
  result: R,
): NonNullable<R["data"]> {
  if (result.error || result.data == null) throw new Error("Local Supabase operation failed.");
  return result.data as NonNullable<R["data"]>;
}

/** The app keeps each limit under a hash of its name. */
export const limitKey = (name: string) =>
  createHmac("sha256", process.env.RATE_LIMIT_SECRET!).update(name).digest("hex");
/** Counts attempts against a limit, as if the app had received them. */
export async function countAttempts({ client }: Local, name: string, times: number) {
  for (let i = 0; i < times; i++)
    data(await client.rpc("consume_rate", { p_key: limitKey(name), p_limit: 1000, p_window: 900 }));
}
/** Runs SQL as the local database's own user, for tables the app itself has no direct access to. */
export function localSql(statement: string) {
  execFileSync("node_modules/.bin/supabase", ["db", "query", "--local", statement], {
    cwd: root,
    stdio: "ignore",
  });
}

// Next.js reads the process environment before its .env files, so each variable
// the app uses is set here, empty when unused. One left out would come from .env.local.
const APP_VARIABLES = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "STORAGE_BUCKET",
  "RATE_LIMIT_SECRET",
  "OWNER_STORAGE_LIMIT_BYTES",
  "OWNER_AGENT_LIMIT",
  "OWNER_NOTE_LIMIT",
  "AGENT_TOKEN_LIMIT",
  "OWNER_REQUESTS_PER_MINUTE",
  "CRON_SECRET",
  "SIGNUP_HOURLY_LIMIT",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "TURNSTILE_VERIFY_URL",
  "SIGNUP_DISABLED",
  "ADMIN_USER_IDS",
];
/** Starts the production build on a free port. APP_URL is the address it listens on unless overridden; empty leaves the app unconfigured. */
export async function startApp(overrides: Record<string, string> = {}) {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const origin = `http://127.0.0.1:${address.port}`;
  const app = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(address.port),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        ...Object.fromEntries(APP_VARIABLES.map((name) => [name, process.env[name] ?? ""])),
        NODE_ENV: "production",
        VERCEL: "",
        TRUST_PROXY: "1",
        APP_URL: origin,
        ...overrides,
      },
      stdio: "ignore",
    },
  );
  let failed = false;
  app.on("error", () => {
    failed = true;
  });
  const ended = () => failed || app.exitCode !== null || app.signalCode !== null;
  const stop = async () => {
    if (ended()) return;
    const exited = new Promise((resolve) => app.once("exit", resolve));
    app.kill("SIGTERM");
    await Promise.race([exited, delay(5000, undefined, { ref: false })]);
    if (!ended()) app.kill("SIGKILL");
  };
  const configuration = overrides.APP_URL === "" ? "missing" : "present";
  for (let attempt = 0; attempt < 60 && !ended(); attempt++) {
    try {
      const response = await fetch(origin + "/api/v1/health", {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok && (await response.json()).data.configuration === configuration)
        return { origin, stop };
    } catch {
      /* still starting */
    }
    await delay(250);
  }
  await stop();
  throw new CheckFailed("Could not start the local production app. Run npm run build first.");
}

/** An owner's session cookie, a share credential, or an agent's API token. */
export function authHeaders(credential: string): Record<string, string> {
  if (!credential) return {};
  if (credential.startsWith("relay_session=")) return { Cookie: credential };
  return { Authorization: credential.startsWith("Share ") ? credential : `Bearer ${credential}` };
}
/** One request to the app; a string body is sent as it is. Page requests act like a browser, since text clients get the agent guide. */
export async function http(
  url: string | URL,
  {
    method = "GET",
    credential = "",
    body,
    headers,
  }: { method?: string; credential?: string; body?: unknown; headers?: HeadersInit } = {},
) {
  const sent = new Headers(headers);
  for (const [name, value] of Object.entries(authHeaders(credential))) sent.set(name, value);
  if (!sent.has("X-Real-IP")) sent.set("X-Real-IP", network);
  if (body !== undefined && !sent.has("Content-Type")) sent.set("Content-Type", "application/json");
  if (!new URL(url).pathname.startsWith("/api/")) {
    sent.set("Accept", "text/html");
    sent.set("Sec-Fetch-Mode", "navigate");
    sent.set("Sec-Fetch-Dest", "document");
  }
  const response = await fetch(url, {
    method,
    headers: sent,
    body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(120_000),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString();
  let payload: any = null;
  if (response.headers.get("content-type")?.includes("json"))
    try {
      payload = JSON.parse(text);
    } catch {
      /* HEAD */
    }
  return { status: response.status, headers: response.headers, payload, text, bytes };
}

export const strongPassword = () => "Aa1!" + randomBytes(24).toString("base64url");
export async function createOwner({ client }: Local, label: string) {
  const email = `${label}-${run}@example.com`,
    password = strongPassword();
  const user = data(
    await client.auth.admin.createUser({ email, password, email_confirm: true }),
  ).user;
  assert.ok(user);
  return { id: user.id, email, password };
}
/** Every Storage object a file has, whatever state its upload was left in. */
export async function storedObjects({ storage }: Local, fileId: string) {
  const [pending, sealed, chunks] = await Promise.all([
    storage.list("pending", { search: fileId }),
    storage.list("sealed", { search: fileId }),
    storage.list(`chunks/${fileId}`),
  ]);
  return [
    ...data(pending)
      .filter((row) => row.name === fileId)
      .map((row) => `pending/${row.name}`),
    ...data(sealed)
      .filter((row) => row.name === fileId)
      .map((row) => `sealed/${row.name}`),
    ...data(chunks).map((row) => `chunks/${fileId}/${row.name}`),
  ].sort();
}
/** Removes a temporary owner. Its rows go with the Auth user; Storage objects do not, so they go first. */
export async function removeOwner(local: Local, ownerId: string, fileIds: string[] = []) {
  try {
    const rows = data(
      await local.client.from("files").select("id,object_path").eq("owner_id", ownerId),
    );
    const paths = new Set<string>(rows.map((row) => row.object_path));
    for (const id of new Set([...fileIds, ...rows.map((row) => row.id as string)]))
      for (const path of await storedObjects(local, id)) paths.add(path);
    if (paths.size) data(await local.storage.remove([...paths]));
    if ((await local.client.auth.admin.getUserById(ownerId)).data.user)
      assert.ok(!(await local.client.auth.admin.deleteUser(ownerId)).error);
  } catch {
    console.error(`Could not remove the temporary owner of run ${run} and its Storage objects.`);
    process.exitCode = 1;
  }
}
