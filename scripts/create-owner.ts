import { createClient } from "@supabase/supabase-js";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Writable } from "node:stream";

// Run locally. Password input is masked; credentials are never printed.
const url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key)
  throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local first.");
const terminal = createInterface({ input: stdin, output: stdout });
const email = (await terminal.question("Owner email: ")).trim();
terminal.close();
let password = "";
if (stdin.isTTY) {
  stdout.write("Owner password (12+ characters; input hidden): ");
  const hidden = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const prompt = createInterface({
    input: stdin,
    output: hidden,
    terminal: true,
  });
  password = await prompt.question("");
  prompt.close();
  stdout.write("\n");
} else {
  throw new Error("Use an interactive terminal to enter the password safely.");
}
if (password.length < 12) throw new Error("Use at least 12 characters.");
const client = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const { data, error } = await client.auth.admin.createUser({
  email,
  password,
  email_confirm: true,
});
password = "";
if (error)
  throw new Error(
    "Owner creation failed. Check the project settings or whether the account already exists.",
  );
// A new account takes the time zone of the machine it is made on, as it takes the browser's at sign-up.
const settings = await client
  .from("owner_settings")
  .insert({ owner_id: data.user.id, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
if (settings.error)
  console.error("The time zone could not be saved. Check it on the Account page.");
console.log("Owner created. Sign in with the email and password you entered.");
