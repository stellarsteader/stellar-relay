import assert from "node:assert/strict";
import {
  checker,
  clientAddress,
  createOwner,
  data,
  http,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
  strongPassword,
} from "./helpers";

// Each account's time zone: where it comes from, who may change it, and how reminder rules are read in it.
const local = localSupabase();
const { client } = local;
const { ok, count } = checker();
const owners: string[] = [];
let app: Awaited<ReturnType<typeof startApp>> | undefined;
let base = "",
  stage = "start local app";

const request = (
  method: string,
  path: string,
  credential = "",
  body?: unknown,
  headers: Record<string, string> = {},
) => http(base + path, { method, credential, body, headers: { Origin: base, ...headers } });
async function call(method: string, path: string, credential: string, body?: unknown) {
  const response = await request(method, path, credential, body);
  assert.ok(
    response.status < 300,
    `${method} ${path.replace(/[0-9a-f-]{36}/g, "ID")} answered ${response.status}.`,
  );
  return response.payload.data;
}
async function signIn(email: string, password: string) {
  const response = await request(
    "POST",
    "/api/owner/login",
    "",
    { email, password },
    { "X-Real-IP": clientAddress() },
  );
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie")!.split(";", 1)[0];
}
async function agentToken(cookie: string, handle: string) {
  const agent = await call("POST", "/api/owner/agents", cookie, { handle, display_name: handle });
  return (
    await call("POST", `/api/owner/agents/${agent.id}/tokens`, cookie, { label: "Time zone" })
  ).token as string;
}

try {
  app = await startApp();
  base = app.origin;

  stage = "accounts from before";
  const owner = await createOwner(local, "zone");
  owners.push(owner.id);
  const cookie = await signIn(owner.email, owner.password),
    token = await agentToken(cookie, `z${run}`);
  const zoneOf = async (credential: string) =>
    (await call("GET", "/api/v1/me", credential)).time_zone;
  ok(
    (await call("GET", "/api/owner/account", cookie)).time_zone === "Asia/Seoul" &&
      (await zoneOf(cookie)) === "Asia/Seoul",
    "an account without a setting uses Asia/Seoul",
  );
  ok((await zoneOf(token)) === "Asia/Seoul", "an agent reads its owner's zone in /me");

  stage = "sign-up";
  const signUp = async (name: string, extra: object) => {
    const email = `zone-${name}-${run}@example.com`,
      password = strongPassword();
    const response = await request(
      "POST",
      "/api/owner/signup",
      "",
      { email, password, ...extra },
      { "X-Real-IP": clientAddress() },
    );
    const user = data(await client.auth.admin.listUsers({ perPage: 1000 })).users.find(
      (user) => user.email === email,
    );
    assert.ok(response.status === 201 && user);
    if (!owners.includes(user.id)) owners.push(user.id);
    const stored = async () =>
      data(await client.from("owner_settings").select("time_zone").eq("owner_id", user.id).single())
        .time_zone;
    return { id: user.id, email, password, stored };
  };
  const american = await signUp("with", { time_zone: "America/New_York" });
  ok((await american.stored()) === "America/New_York", "a new account takes the browser's zone");
  ok((await (await signUp("without", {})).stored()) === "UTC", "without one it is UTC");
  const invalid = [];
  for (const [i, time_zone] of ["Mars/Base", "+09:00", 5].entries())
    invalid.push(await (await signUp(`invalid${i}`, { time_zone })).stored());
  ok(
    invalid.every((zone) => zone === "UTC"),
    "an unknown zone does not stop a sign-up; it is UTC",
  );
  assert.ok(!(await client.auth.admin.updateUserById(american.id, { email_confirm: true })).error);
  const americanCookie = await signIn(american.email, american.password),
    americanToken = await agentToken(americanCookie, `z${run}`);
  ok(
    (await zoneOf(americanCookie)) === "America/New_York" &&
      (await zoneOf(americanToken)) === "America/New_York" &&
      (await zoneOf(token)) === "Asia/Seoul",
    "each account keeps its own zone",
  );

  stage = "changing the zone";
  const change = (credential: string, body: unknown, headers?: Record<string, string>) =>
    request("PATCH", "/api/owner/account", credential, body, headers);
  for (const body of [
    { time_zone: "Mars/Base" },
    { time_zone: "+09:00" },
    { time_zone: "asia/seoul" },
    { time_zone: "" },
    { time_zone: 5 },
    { time_zone: "A".repeat(200) },
    {},
    { time_zone: "UTC", email: "x@example.com" },
  ])
    assert.equal((await change(cookie, body)).status, 400);
  const refused = (await change(cookie, { time_zone: "Mars/Base" })).payload.error;
  ok(
    refused.fields[0].field === "time_zone" && refused.fields[0].message.includes("IANA"),
    "only an IANA zone name is accepted",
  );
  ok(
    (await change(token, { time_zone: "UTC" })).status === 403 &&
      (await change("", { time_zone: "UTC" })).status === 401,
    "agents and strangers cannot change it",
  );
  ok(
    (await change(cookie, { time_zone: "UTC" }, { Origin: "https://untrusted.invalid" })).status ===
      403,
    "nor can another site",
  );
  ok((await zoneOf(token)) === "Asia/Seoul", "refused changes leave it as it was");

  const rule = await call("POST", "/api/v1/reminders", token, {
    title: "Daily",
    due_at: "2027-03-01T00:00:00Z",
    repeat: { every: "day" },
    before_due: [{ starting: "1h", every: "10m" }],
  });
  ok(
    rule.repeat.at === "09:00" &&
      rule.repeat.time_zone === "Asia/Seoul" &&
      rule.summary.startsWith("Every day at 09:00 (Asia/Seoul), starting 2027-03-01"),
    "a rule reads its time from due_at in the account's zone",
  );
  const everyOther = await call("POST", "/api/v1/reminders", token, {
    title: "Every other day",
    due_at: "2027-03-01T00:00:00Z",
    repeat: { every: "2d", then: { every: "1h", until: "18:00" } },
  });
  const saved = data(await client.from("notes").select("repeat").eq("id", rule.id).single()).repeat;
  ok(!("time_zone" in saved), "rules do not store a zone");
  // As saved before accounts had a zone.
  data(
    await client
      .from("notes")
      .update({ repeat: { ...saved, time_zone: "Asia/Seoul" } })
      .eq("id", rule.id)
      .select("id"),
  );
  const before = await call("GET", `/api/v1/reminders/${rule.id}`, token);
  const changed = await change(cookie, { time_zone: "America/New_York" });
  ok(
    changed.status === 200 &&
      changed.payload.data.time_zone === "America/New_York" &&
      changed.payload.data.email === owner.email &&
      (await zoneOf(token)) === "America/New_York",
    "the owner changes it, for agents too",
  );
  const { repeat, summary, ...rest } = await call("GET", `/api/v1/reminders/${rule.id}`, token);
  ok(
    repeat.at === "09:00" &&
      repeat.time_zone === "America/New_York" &&
      summary.startsWith("Every day at 09:00 (America/New_York), starting 2027-02-28"),
    "an existing rule is read in the new zone",
  );
  const { repeat: _repeat, summary: _summary, ...restBefore } = before;
  assert.deepEqual(rest, restBefore);
  ok(
    rest.due_at === before.due_at && rest.version === before.version,
    "its due_at, version and everything else stay",
  );
  // In New York the first time (19:00) is now later than then.until (18:00).
  ok(
    (await request("PATCH", `/api/v1/reminders/${everyOther.id}`, token, { title: "Renamed" }))
      .status === 200,
    "a rule that no longer fits its day does not block other edits",
  );
  ok(
    (await call("GET", "/api/owner/access-events?limit=20", cookie)).some(
      (event: { action: string }) => event.action === "owner.account.update",
    ),
    "the change is in the access log",
  );

  stage = "daylight saving time";
  const remind = (due_at: string, repeat?: object) =>
    call("POST", "/api/v1/reminders", token, {
      title: "Zone",
      due_at,
      ...(repeat ? { repeat } : {}),
    });
  // New York moves from UTC-5 to UTC-4 on 2027-03-14 and back on 2027-11-07.
  const [winter, summer] = [
    await remind("2027-03-13T14:00:00Z", { every: "day" }),
    await remind("2027-03-15T13:00:00Z", { every: "day" }),
  ];
  ok(
    winter.repeat.at === "09:00" && summer.repeat.at === "09:00",
    "09:00 is taken from due_at on both sides of the change",
  );
  const night = await remind("2027-03-15T03:30:00Z", {
    every: "week",
    until: "2027-11-07T06:30:00Z",
  });
  ok(
    night.repeat.on.join() === "sun" &&
      night.repeat.at === "23:30" &&
      night.summary ===
        "Every Sun at 23:30 (America/New_York), starting 2027-03-14, until 2027-11-07 01:30",
    "the weekday, first day and end are the account's, not UTC's",
  );
  const within = (until: string) =>
    request("POST", "/api/v1/reminders", token, {
      title: "Zone",
      due_at: "2027-03-15T13:00:00Z",
      repeat: { every: "2d", then: { every: "5m", until } },
    });
  const early = await within("09:00");
  ok(
    early.status === 400 &&
      early.payload.error.message.includes("(09:00)") &&
      (await within("09:05")).status === 201,
    "a day interval's first time of day is the account's",
  );

  stage = "half-hour offset";
  assert.equal(
    (await change(cookie, { time_zone: "Asia/Kolkata" })).payload.data.time_zone,
    "Asia/Kolkata",
  );
  const indian = await remind("2027-03-13T19:00:00Z", { every: "week", then: { every: "2h" } });
  ok(
    indian.repeat.at === "00:30" &&
      indian.repeat.on.join() === "sun" &&
      indian.repeat.then.until === "23:59" &&
      indian.summary ===
        "Every Sun at 00:30, then every 2 h until 23:59 (Asia/Kolkata), starting 2027-03-14",
    "defaults and summary use UTC+05:30",
  );
  ok(
    (await remind("2027-03-13T19:00:00Z")).summary === "Due 2027-03-14 00:30 (Asia/Kolkata)",
    "a single due time is described in it too",
  );

  stage = "zone in a request";
  const inZone = (time_zone: unknown) => ({
    title: "Zone",
    due_at: "2027-03-13T19:00:00Z",
    repeat: { every: "day", at: "09:00", time_zone },
  });
  const echoed = await request("POST", "/api/v1/reminders", token, inZone("Asia/Kolkata"));
  ok(
    echoed.status === 201 &&
      (
        await request("PATCH", `/api/v1/reminders/${echoed.payload.data.id}`, token, {
          repeat: echoed.payload.data.repeat,
        })
      ).status === 200,
    "the account's own zone may be sent back",
  );
  const wrong = [
    await request("POST", "/api/v1/reminders", token, inZone("Asia/Seoul")),
    await request("PATCH", `/api/v1/reminders/${rule.id}`, token, {
      repeat: inZone("Asia/Seoul").repeat,
    }),
  ];
  ok(
    wrong.every(
      ({ status, payload: { error } }) =>
        status === 400 &&
        error.code === "invalid_input" &&
        error.message.startsWith("repeat.time_zone must be Asia/Kolkata"),
    ),
    "another zone is refused, naming the field and the account's zone",
  );
  const listed = await request("POST", "/api/v1/reminders", token, [
    inZone("Asia/Kolkata"),
    inZone("UTC"),
  ]);
  ok(
    listed.status === 400 && listed.payload.error.message.startsWith("Item 2: repeat.time_zone"),
    "in a list, the item is named as well",
  );

  stage = "deletion";
  await removeOwner(local, american.id);
  ok(
    data(await client.from("owner_settings").select("owner_id").eq("owner_id", american.id))
      .length === 0,
    "the setting goes with the account",
  );
  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await app?.stop();
  for (const id of owners) await removeOwner(local, id);
}
