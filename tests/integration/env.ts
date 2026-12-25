/**
 * Writes .env.test.local from the running local Supabase stack.
 * Values go to the file only, never to the terminal.
 * Run: npm run test:env
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { envFile, isLoopback, root } from "./helpers";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
let status: ReturnType<typeof parseEnv> = {};
try {
  status = parseEnv(
    execFileSync("node_modules/.bin/supabase", ["status", "-o", "env"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
} catch {
  /* reported below */
}
const { API_URL, SERVICE_ROLE_KEY } = status;
if (!API_URL || !SERVICE_ROLE_KEY)
  fail("Local Supabase is not running. Start it with: npm exec -- supabase start");
if (!isLoopback(API_URL))
  fail("Refusing to write .env.test.local: the Supabase URL is not on this machine.");

const values = {
  // The tests start their own app and set APP_URL to the address it gets.
  APP_URL: "http://127.0.0.1:3000",
  SUPABASE_URL: API_URL,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
  STORAGE_BUCKET: "relay-private",
  RATE_LIMIT_SECRET: randomBytes(32).toString("hex"),
  OWNER_STORAGE_LIMIT_BYTES: "2000000000",
  OWNER_AGENT_LIMIT: "30",
  OWNER_NOTE_LIMIT: "5000",
  AGENT_TOKEN_LIMIT: "10",
  OWNER_REQUESTS_PER_MINUTE: "1200",
  SIGNUP_HOURLY_LIMIT: "200",
};
writeFileSync(
  envFile,
  "# Local Supabase only. Written by npm run test:env.\n" +
    Object.entries(values)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
  { mode: 0o600 },
);
chmodSync(envFile, 0o600);
console.log(
  `Wrote .env.test.local for the Supabase stack at ${new URL(API_URL).host}: ${Object.keys(values).join(", ")}.`,
);
