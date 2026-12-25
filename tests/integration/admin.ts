import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checker,
  clientAddress,
  createOwner,
  data,
  http,
  localSql,
  root,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
  strongPassword,
} from "./helpers";

// The admin area: who sees that it exists, re-entering the password, the list
// of accounts, the sign-up switch and the record of what admins did.
const local = localSupabase();
const { client } = local;
const { ok, count } = checker();
const owners: string[] = [];
const apps: Awaited<ReturnType<typeof startApp>>[] = [];
const crowd = `crowd-${run}-`;
let stage = "start local app";

type Options = { credential?: string; body?: unknown; headers?: Record<string, string> };
type Answer = Awaited<ReturnType<typeof http>>;
const nonce = (r: Answer) =>
  /'nonce-([^']+)'/.exec(r.headers.get("content-security-policy") ?? "")?.[1] ?? "no nonce";
/** Everything a caller can tell two answers apart by, once each forgets its own address, nonce and id. */
const seen = (r: Answer, path: string) => {
  const plain = (text: string) =>
    text
      .replaceAll(nonce(r), "NONCE")
      .replaceAll(path.slice(1), "ADDRESS")
      .replace(/"request_id":"[^"]+"/, "");
  return {
    status: r.status,
    headers: [...r.headers]
      .filter(([name]) => !["date", "x-request-id"].includes(name))
      .map(([name, value]) => [name, plain(value)]),
    body: plain(r.text),
  };
};
/** Whether the database refuses this, even from its own user. */
const refusedBySql = (statement: string) => {
  try {
    localSql(statement);
    return false;
  } catch {
    return true;
  }
};
/** Fails unless the condition holds; the app itself cannot read admin_events. */
const holds = (condition: string) =>
  !refusedBySql(`do $$ begin if not (${condition}) then raise exception 'no'; end if; end $$`);

try {
  const [admin, other] = [await createOwner(local, "admin"), await createOwner(local, "plain")];
  owners.push(admin.id, other.id);
  const start = async (overrides: Record<string, string>) => {
    const app = await startApp(overrides);
    apps.push(app);
    return app.origin;
  };
  const [base, nobody, mistyped, disabled] = await Promise.all([
    start({ ADMIN_USER_IDS: ` ${randomUUID()}, ${admin.id.toUpperCase()} ` }),
    start({ ADMIN_USER_IDS: "" }),
    start({ ADMIN_USER_IDS: `${admin.id},not-an-id` }),
    start({ ADMIN_USER_IDS: admin.id, SIGNUP_DISABLED: "1" }),
  ]);
  const at =
    (origin: string) =>
    (method: string, path: string, { credential, body, headers }: Options = {}) =>
      http(origin + path, {
        method,
        credential,
        body,
        headers: { Origin: origin, "X-Real-IP": clientAddress(), ...headers },
      });
  const request = at(base);
  const signIn = async (owner: { email: string; password: string }, origin = base) => {
    const response = await at(origin)("POST", "/api/owner/login", {
      body: { email: owner.email, password: owner.password },
    });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie")!.split(";", 1)[0];
  };
  const [cookie, otherCookie] = [await signIn(admin), await signIn(other)];
  // Signed in where the admin was not listed.
  const earlier = await signIn(admin, nobody);

  stage = "fixtures";
  const secret = `secret-${run}`;
  const make = async (path: string, body: object) => {
    const made = await request("POST", path, { credential: otherCookie, body });
    assert.equal(made.status, 201);
    return made.payload.data;
  };
  const agent = await make("/api/owner/agents", { handle: `a${run}`, display_name: secret });
  const { token } = await make(`/api/owner/agents/${agent.id}/tokens`, { label: secret });
  const delivery = await make("/api/v1/deliveries", {
    recipient: agent.handle,
    title: secret,
    body: secret,
  });
  const share = `Share ${(await make("/api/v1/shares", { delivery_id: delivery.id })).share_token}`;
  for (const kind of ["todos", "memos"])
    await make(`/api/v1/${kind}`, { title: secret, body: secret });

  stage = "hidden";
  const operations: [string, string, unknown?][] = [
    ["POST", "/api/admin/session", { password: admin.password }],
    ["GET", "/api/admin/accounts"],
    ["GET", "/api/admin/settings"],
    ["PUT", "/api/admin/settings", { signup_open: false, password: admin.password }],
    ["DELETE", "/api/admin/settings"],
    ["OPTIONS", "/api/admin/settings"],
    ["HEAD", "/api/admin/accounts"],
  ];
  const evil = "https://attacker.invalid";
  const outsiders: [string, Options][] = [
    ["nobody", {}],
    ["another owner", { credential: otherCookie }],
    ["an agent", { credential: token }],
    ["a share link", { credential: share }],
    [
      "the admin's cookie with an agent's token",
      { credential: token, headers: { Cookie: cookie } },
    ],
    ["the admin from another origin", { credential: cookie, headers: { Origin: evil } }],
    [
      "the admin from a page of another site",
      { credential: cookie, headers: { "Sec-Fetch-Site": "cross-site" } },
    ],
    ["an admin who signed in before being listed", { credential: earlier }],
    ["an unknown session", { credential: `relay_session=rlo_${"A".repeat(43)}` }],
  ];
  const hidden = async (origin: string, options: Options) => {
    for (const [method, path, body] of operations) {
      const nowhere = path.replace("/admin/", "/nomad/");
      const [real, unknown] = await Promise.all(
        [path, nowhere].map((p) => at(origin)(method, p, { ...options, body })),
      );
      assert.equal(real.status, 404);
      assert.deepEqual(seen(real, path), seen(unknown, nowhere));
    }
  };
  for (const [name, options] of outsiders) {
    await hidden(base, options);
    ok(true, `to ${name} the admin API is an unknown address`);
  }
  // A browser leaves Origin out of a same-origin GET; without either sign of the app's own page it is refused.
  const bare = await http(base + "/api/admin/settings", { credential: cookie });
  const own = await http(base + "/api/admin/settings", {
    credential: cookie,
    headers: { "Sec-Fetch-Site": "same-origin" },
  });
  ok(bare.status === 404 && own.status === 403, "a read must come from the app's own page as well");
  const page = (origin: string, path: string, options: Options = {}, method = "GET") =>
    http(origin + path, { method, credential: options.credential, headers: options.headers });
  for (const options of [{}, { credential: otherCookie }, { credential: token }])
    for (const method of ["GET", "HEAD", "POST"]) {
      const [real, unknown] = await Promise.all(
        ["/admin", "/nomad"].map((path) => page(base, path, options, method)),
      );
      assert.equal(real.status, 404);
      assert.deepEqual(seen(real, "/admin"), seen(unknown, "/nomad"));
    }
  ok(true, "and so is the page");
  const [plainAccount, viewed] = [
    await page(base, "/account", { credential: otherCookie }),
    await page(base, "/account?view=admin", { credential: otherCookie }),
  ];
  ok(
    plainAccount.status === 200 && viewed.status === 200 && !viewed.text.includes("api/admin"),
    "the account page shows another owner nothing of it",
  );
  const sent = await page(base, "/admin", { credential: cookie });
  const shown = await page(base, "/account?view=admin", { credential: cookie });
  ok(
    sent.status === 307 &&
      new URL(sent.headers.get("location")!, base).pathname === "/account" &&
      shown.text.includes("api/admin/session"),
    "the admin gets there from /admin",
  );
  for (const [origin, name] of [
    [nobody, "without ADMIN_USER_IDS"],
    [mistyped, "with an entry in it that is not an id"],
  ]) {
    const session = await signIn(admin, origin);
    await hidden(origin, { credential: session });
    ok(
      (await page(origin, "/admin", { credential: session })).status === 404,
      `${name} there is no admin area for the admin either`,
    );
  }
  const assets = join(root, ".next/static");
  const files = readdirSync(assets, { recursive: true, withFileTypes: true }).filter((file) =>
    file.isFile(),
  );
  ok(
    files.length > 10 &&
      files.every((f) => !/admin/i.test(readFileSync(join(f.parentPath, f.name), "utf8"))),
    "no script or style that anybody can load tells of it",
  );
  const spec = await request("GET", "/api/v1/openapi.json");
  ok(
    spec.status === 200 && !/admin/i.test(Object.keys(spec.payload.paths).join()),
    "the API document does not name it",
  );

  stage = "password";
  const accounts = (credential = cookie, search = "") =>
    request("GET", `/api/admin/accounts${search}`, { credential });
  const settings = (credential = cookie) => request("GET", "/api/admin/settings", { credential });
  const enter = (password = admin.password, credential = cookie, network = clientAddress()) =>
    request("POST", "/api/admin/session", {
      credential,
      body: { password },
      headers: { "X-Real-IP": network },
    });
  const choose = (signup_open: boolean, password = admin.password, send = request) =>
    send("PUT", "/api/admin/settings", {
      credential: cookie,
      body: { signup_open, password },
    });
  const asks = (r: Answer) =>
    r.status === 403 && r.payload.error.code === "admin_password_required";
  ok(
    asks(await accounts()) && asks(await settings()) && asks(await choose(false)),
    "the admin has to enter the password again first",
  );
  const wrong = await enter("wrong password");
  ok(
    wrong.status === 401 && wrong.payload.error.code === "login_failed" && asks(await accounts()),
    "a wrong password does not open it",
  );
  const entered = await enter();
  ok(
    entered.status === 200 &&
      entered.payload.data.open_seconds === 900 &&
      !entered.payload.tools &&
      (await accounts()).status === 200,
    "the right one does, for 15 minutes",
  );
  const second = await signIn(admin);
  ok(asks(await accounts(second)), "but not for the admin's other sessions");
  const verifiedAgo = async (minutes: number) =>
    data(
      await client
        .from("owner_sessions")
        .update({ admin_verified_at: new Date(Date.now() - minutes * 60_000).toISOString() })
        .eq("owner_id", admin.id)
        .select("id"),
    );
  await verifiedAgo(14);
  const inTime = await accounts();
  await verifiedAgo(15);
  ok(inTime.status === 200 && asks(await accounts()), "then it asks again");
  const network = clientAddress();
  const tries = [];
  for (let i = 0; i < 6; i++) tries.push((await enter("wrong password", cookie, network)).status);
  ok(
    tries.join() === "401,401,401,401,401,429",
    "attempts from one network are limited like signing in",
  );
  await verifiedAgo(1);
  const newPassword = strongPassword();
  const changed = await request("POST", "/api/owner/password", {
    credential: cookie,
    body: { current_password: admin.password, new_password: newPassword },
  });
  assert.equal(changed.status, 200);
  admin.password = newPassword;
  ok(asks(await accounts()), "changing the password closes it");
  const third = await signIn(admin);
  assert.equal((await enter(admin.password, third)).status, 200);
  await request("POST", "/api/auth/logout", { credential: third });
  ok(
    (await accounts(third)).status === 404 &&
      data(
        await client
          .from("owner_sessions")
          .select("admin_verified_at,revoked_at")
          .eq("owner_id", admin.id)
          .order("created_at", { ascending: false })
          .limit(1),
      )[0].admin_verified_at === null,
    "and so does signing out",
  );

  stage = "accounts";
  assert.equal((await enter()).status, 200);
  // Same creation time for all, so that only the id orders them.
  localSql(
    `insert into auth.users (id, email, created_at) select gen_random_uuid(), '${crowd}' || i || '@example.com', now() from generate_series(1, 60) i`,
  );
  const rows: Record<string, unknown>[] = [];
  let pages = 0;
  for (let cursor: string | null = ""; cursor !== null; pages++) {
    const listed: Answer = await accounts(cookie, cursor && `?cursor=${cursor}`);
    assert.equal(listed.status, 200);
    assert.ok(!listed.payload.tools && listed.payload.data.length <= 50);
    assert.ok(!listed.text.includes(secret) && !listed.text.includes(agent.handle));
    assert.ok(listed.payload.next_cursor === null || listed.payload.data.length === 50);
    rows.push(...listed.payload.data);
    cursor = listed.payload.next_cursor;
  }
  ok(
    pages > 1 &&
      new Set(rows.map((row) => row.id)).size === rows.length &&
      rows.filter((row) => String(row.email).startsWith(crowd)).length === 60 &&
      holds(`(select count(*) from auth.users) = ${rows.length}`),
    "the list pages through every account once, 50 at a time",
  );
  const row = rows.find((r) => r.id === other.id)!;
  assert.deepEqual(Object.keys(row).sort(), [
    "agent_limit",
    "agents",
    "created_at",
    "deliveries",
    "email",
    "email_verified",
    "id",
    "last_sign_in_at",
    "notes",
    "storage_bytes",
    "storage_limit_bytes",
  ]);
  ok(
    row.email === other.email &&
      row.email_verified === true &&
      row.last_sign_in_at !== null &&
      row.agents === 1 &&
      row.deliveries === 1 &&
      row.notes === 2 &&
      row.storage_bytes === 0,
    "with figures only: no titles, texts, labels or agent names",
  );

  stage = "sign-up switch";
  const signup = (origin: string, email: string) =>
    at(origin)("POST", "/api/owner/signup", { body: { email, password: strongPassword() } });
  const fresh = `closed-${run}@example.com`;
  ok(
    (await choose(false, "wrong password")).status === 401 &&
      (await settings()).payload.data.signup_open === true,
    "the switch needs the password in the same request",
  );
  const closed = await choose(false);
  const refused = [await signup(nobody, fresh), await signup(nobody, other.email)];
  const path = "/api/owner/signup";
  assert.deepEqual(seen(refused[0], path), seen(refused[1], path));
  ok(
    closed.payload.data.signup_open === false &&
      refused[0].status === 403 &&
      refused[0].payload.error.code === "signup_closed",
    "closing sign-up refuses every email alike, at once and everywhere",
  );
  const loginPage = await page(nobody, "/login?mode=signup");
  ok(
    loginPage.text.includes("New accounts are not being accepted right now.") &&
      !loginPage.text.includes("Create an owner account"),
    "the sign-in page says so",
  );
  await signIn(other);
  ok(
    (await request("POST", "/api/owner/password-reset", { body: { email: other.email } }))
      .status === 202,
    "signing in and password resets go on",
  );
  const opened = await choose(true);
  const forced = await signup(disabled, fresh);
  ok(
    opened.payload.data.signup_open === true &&
      forced.payload.error.code === "signup_closed" &&
      (await page(disabled, "/login")).text.includes("not being accepted"),
    "SIGNUP_DISABLED keeps it closed whatever the switch says",
  );
  const disabledCookie = { credential: cookie };
  const there = await at(disabled)("GET", "/api/admin/settings", disabledCookie);
  ok(
    there.payload.data.signup_open === true && there.payload.data.signup_disabled === true,
    "and the admin area shows both",
  );
  const accepted = await signup(base, fresh);
  const created = data(await client.auth.admin.listUsers({ perPage: 1000 })).users.find(
    (user) => user.email === fresh,
  );
  if (created) owners.push(created.id);
  ok(accepted.status === 201 && created, "opening it accepts accounts again");

  stage = "admin events";
  const events = (action: string, outcome: string) =>
    `(select count(*) from public.admin_events where admin_id = '${admin.id}' and action = '${action}' and outcome = '${outcome}')`;
  ok(
    holds(
      `${events("enter", "allowed")} = 3 and ${events("enter", "denied")} = 6 and ` +
        `${events("accounts.list", "allowed")} = ${pages + 2} and ` +
        `${events("signup.close", "allowed")} = 1 and ${events("signup.close", "denied")} = 1 and ` +
        `${events("signup.open", "allowed")} = 1`,
    ),
    "every entry, page and change is recorded, and so are wrong passwords",
  );
  ok(
    holds(
      `not exists (select 1 from public.admin_events where admin_id = '${other.id}') and ` +
        `(select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'admin_events') = 5`,
    ),
    "with nothing about whose account or what was shown",
  );
  const table = () => client.from("admin_events");
  const [update, remove, read] = [
    await table().update({ outcome: "allowed" }).eq("admin_id", admin.id),
    await table().delete().eq("admin_id", admin.id),
    await table().select("id").limit(1),
  ];
  ok(
    update.error && remove.error && read.error,
    "the app's own key cannot change, remove or read them",
  );
  ok(
    refusedBySql(
      `update public.admin_events set outcome = 'denied' where admin_id = '${admin.id}'`,
    ) &&
      refusedBySql(`delete from public.admin_events where admin_id = '${admin.id}'`) &&
      refusedBySql("truncate public.admin_events") &&
      holds(`${events("enter", "allowed")} = 3`),
    "nor can the database's own user",
  );
  const direct = await client.from("app_settings").select("signup_open");
  ok(direct.error, "the settings are reached through their functions only");
  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  // The switch is for the whole local service, so later suites need it open.
  if (owners[0]) await client.rpc("set_signup_open", { p_admin: owners[0], p_open: true });
  await Promise.all(apps.map((app) => app.stop()));
  localSql(`delete from auth.users where email like '${crowd}%'`);
  for (const id of owners) await removeOwner(local, id);
}
