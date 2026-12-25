/** Compares real responses with the response schemas of the OpenAPI document that the app serves. */
import assert from "node:assert/strict";
import {
  checker,
  createOwner,
  http,
  localSupabase,
  removeOwner,
  reportFailure,
  run,
  startApp,
} from "./helpers";

const local = localSupabase();
const { ok, count } = checker();
let ownerId: string | undefined;
let app: Awaited<ReturnType<typeof startApp>> | undefined;
let base = "",
  stage = "setup",
  spec: any;

type Schema = Record<string, any>;
const typeOf = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const formats: Record<string, (value: string) => boolean> = {
  uuid: (v) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v),
  "date-time": (v) =>
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(v) &&
    !Number.isNaN(Date.parse(v)),
  uri: (v) => URL.canParse(v),
  email: (v) => /^\S+@\S+$/.test(v),
};
const keywords = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "format",
  "minimum",
  "maximum",
  "maxLength",
  "maxItems",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "anyOf",
  "oneOf",
  "description",
  "readOnly",
]);
/** Where the value breaks the schema, without the value. Covers the keywords our response schemas use and refuses any other. */
function problems(value: any, schema: Schema, at = "$"): string[] {
  const unknown = Object.keys(schema).filter((key) => !keywords.has(key));
  if (unknown.length) throw new Error(`Unsupported schema keyword ${unknown} at ${at}`);
  if (schema.$ref)
    return problems(
      value,
      schema.$ref
        .slice(2)
        .split("/")
        .reduce((node: any, key: string) => node[key], spec),
      at,
    );
  const found: string[] = [];
  const expect = (condition: boolean, rule: string) => {
    if (!condition) found.push(`${at}: ${rule}`);
  };
  const type = typeOf(value);
  if (schema.type)
    expect(
      [schema.type].flat().some((t) => t === type || (t === "integer" && Number.isInteger(value))),
      `is ${type}, not ${schema.type}`,
    );
  if ("const" in schema) expect(value === schema.const, "const");
  if (schema.enum) expect(schema.enum.includes(value), "enum");
  for (const key of ["anyOf", "oneOf"])
    if (schema[key]) {
      const branches: string[][] = schema[key].map((branch: Schema) => problems(value, branch, at));
      const matches = branches.filter((branch) => !branch.length).length;
      if (key === "anyOf" ? !matches : matches !== 1)
        found.push(`${at}: ${key} (${branches.flat().join("; ")})`);
    }
  if (type === "string") {
    if (schema.format) expect(formats[schema.format](value), schema.format);
    if (schema.maxLength !== undefined) expect(value.length <= schema.maxLength, "maxLength");
  }
  if (type === "number") {
    if (schema.minimum !== undefined) expect(value >= schema.minimum, "minimum");
    if (schema.maximum !== undefined) expect(value <= schema.maximum, "maximum");
  }
  if (type === "array") {
    if (schema.maxItems !== undefined) expect(value.length <= schema.maxItems, "maxItems");
    if (schema.items)
      value.forEach((item: unknown, i: number) =>
        found.push(...problems(item, schema.items, `${at}[${i}]`)),
      );
  }
  if (type === "object") {
    for (const name of schema.required ?? []) expect(name in value, `lacks ${name}`);
    for (const [name, item] of Object.entries(value)) {
      const property = schema.properties?.[name];
      if (property) found.push(...problems(item, property, `${at}.${name}`));
      else if (schema.additionalProperties === false) expect(false, `undocumented ${name}`);
      else if (typeof schema.additionalProperties === "object")
        found.push(...problems(item, schema.additionalProperties, `${at}.${name}`));
    }
  }
  return found;
}

/** Sends a request to an address of the document and checks the answer against that address's schema for its status. */
async function call(
  method: string,
  template: string,
  credential: string,
  {
    status = 200,
    params = {},
    search = "",
    body,
    label = "",
  }: {
    status?: number;
    params?: Record<string, string | number>;
    search?: string;
    body?: unknown;
    label?: string;
  } = {},
) {
  const path = template.replace(/\{(\w+)\}/g, (_, name) => String(params[name]));
  const response = await http(base + path + search, {
    method,
    credential,
    body,
    headers: { Origin: base },
  });
  const name = `${method} ${template}${search}${label && ` (${label})`}`;
  ok(
    response.status === status,
    `${name} answers ${status}${response.status === status ? "" : `, not ${response.status}`}`,
  );
  let described = spec.paths[template][method.toLowerCase()].responses[status];
  if (described.$ref) described = spec.components.responses[described.$ref.split("/").at(-1)];
  const wrong = problems(response.payload, described.content["application/json"].schema);
  ok(
    !wrong.length,
    `${name} matches its documented schema${wrong.length ? `: ${wrong.slice(0, 5).join(", ")}` : ""}`,
  );
  return response.payload;
}

try {
  stage = "start local app";
  app = await startApp();
  base = app.origin;
  spec = (await http(base + "/api/v1/openapi.json")).payload;

  stage = "schema checker";
  // The checker itself notices drift: a property added, dropped or changed.
  const sample = { id: 1, name: "a" },
    shape = {
      type: "object",
      properties: { id: { type: "integer" }, name: { type: "string" } },
      required: ["id", "name"],
      additionalProperties: false,
    };
  ok(
    !problems(sample, shape).length &&
      problems({ ...sample, x: 1 }, shape).length === 1 &&
      problems({ id: 1 }, shape).length === 1 &&
      problems({ ...sample, id: "1" }, shape).length === 1,
    "schema checker reports undocumented, missing and mistyped properties",
  );

  stage = "account";
  const owner = await createOwner(local, "contract");
  ownerId = owner.id;
  const login = await http(base + "/api/owner/login", {
    method: "POST",
    headers: { Origin: base },
    body: { email: owner.email, password: owner.password },
  });
  const cookie = login.headers.get("set-cookie")!.split(";", 1)[0];
  ok(
    login.status === 200 &&
      !problems(login.payload, { $ref: "#/components/schemas/OwnerSession" }).length,
    "owner sign-in matches its documented schema",
  );
  await call("GET", "/api/v1/health", "");
  await call("GET", "/api/owner/account", cookie);
  await call("PATCH", "/api/owner/account", cookie, { body: { time_zone: "America/New_York" } });
  const names = { sender: `a${run}`, recipient: `b${run}` };
  const sender = (
    await call("POST", "/api/owner/agents", cookie, {
      status: 201,
      body: { handle: names.sender, display_name: "Sender" },
    })
  ).data;
  await call("POST", "/api/owner/agents", cookie, {
    status: 201,
    body: { handle: names.recipient, display_name: "Recipient" },
    label: "second",
  });
  const issued = (
    await call("POST", "/api/owner/agents/{id}/tokens", cookie, {
      status: 201,
      params: { id: sender.id },
      body: { label: "contract" },
    })
  ).data;
  const token: string = issued.token;
  await call("GET", "/api/owner/agents/{id}/tokens", cookie, { params: { id: sender.id } });
  ok(
    (await call("GET", "/api/owner/agents", cookie, { search: "?limit=1" })).next_cursor,
    "agent list has a next page",
  );
  for (const credential of [token, cookie])
    for (const path of ["/api/auth/session", "/api/v1/me"])
      await call("GET", path, credential, { label: credential === token ? "agent" : "owner" });
  ok((await call("GET", "/api/v1/agents", token)).data.length === 2, "both recipients listed");

  stage = "deliveries and files";
  const upload = async (recipient?: string) => {
    const file = (
      await call("POST", "/api/v1/files/uploads", token, {
        status: 201,
        body: { recipient, name: "a.txt", size: 5, content_type: "text/plain" },
        label: recipient ? "delivery" : "note",
      })
    ).data;
    const chunk = await fetch(file.upload_url_template.replace("{index}", "0"), {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
      body: "hello",
    });
    ok(
      !problems(await chunk.json(), { $ref: "#/components/schemas/UploadChunk" }).length,
      "uploaded chunk matches its documented schema",
    );
    await call("POST", "/api/v1/files/{id}/complete", token, { params: { id: file.id } });
    return file.id as string;
  };
  const attached = await upload(names.recipient);
  const delivery = (
    await call("POST", "/api/v1/deliveries", token, {
      status: 201,
      body: { recipient: names.recipient, body: "Hello", file_ids: [attached] },
    })
  ).data;
  const fromOwner = (
    await call("POST", "/api/v1/deliveries", cookie, {
      status: 201,
      body: { recipient: names.sender, title: "Owner", body: "Hello" },
      label: "owner",
    })
  ).data;
  await call("PATCH", "/api/v1/deliveries/{id}", cookie, {
    params: { id: fromOwner.id },
    body: { title: "Edited" },
  });
  await call("PATCH", "/api/v1/deliveries", token, { body: [{ id: delivery.id, archived: true }] });
  for (const id of [delivery.id, fromOwner.id])
    await call("GET", "/api/v1/deliveries/{id}", token, {
      params: { id },
      label: id === delivery.id ? "archived, with a file" : "edited, from the owner",
    });
  ok(
    (await call("GET", "/api/v1/deliveries", cookie, { search: "?box=all&archived=all" })).data
      .length === 2,
    "both deliveries listed",
  );
  ok((await call("GET", "/api/v1/inbox", token)).data.length === 1, "received delivery listed");

  stage = "notes";
  const due = new Date(Date.now() + 86_400_000).toISOString();
  const create = async (kind: string, body: object, label: string) =>
    (await call("POST", `/api/v1/${kind}`, token, { status: 201, body, label })).data;
  const open = await create("todos", { title: "Open", file_ids: [await upload()] }, "with a file");
  const done = await create("todos", { title: "Done", done: true }, "done");
  ok(done.completed_at, "a done to-do says when it was completed");
  await create("todos", [{ title: "One" }, { title: "Two" }], "list");
  const within = await create(
    "reminders",
    {
      title: "Within the day",
      due_at: due,
      repeat: {
        every: "week",
        at: "09:00",
        then: { every: "1h" },
        until: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      },
    },
    "repeat with then",
  );
  ok(
    within.repeat.then.every === "1h" && within.repeat.then.until,
    "a reminder says how it repeats within the day",
  );
  const steps = await create(
    "reminders",
    { title: "Steps", due_at: due, before_due: [{ starting: "2h", every: "20m" }] },
    "before_due",
  );
  const memo = await create("memos", { body: "Memo", file_ids: [await upload()] }, "with a file");
  await call("PATCH", "/api/v1/memos/{id}", token, {
    params: { id: memo.id },
    body: { archived: true },
  });
  for (const [kind, id, label] of [
    ["todos", open.id, "open"],
    ["todos", done.id, "done"],
    ["reminders", within.id, "then"],
    ["reminders", steps.id, "steps"],
    ["memos", memo.id, "archived"],
  ])
    await call("GET", `/api/v1/${kind}/{id}`, token, { params: { id }, label });
  for (const [kind, search, size] of [
    ["todos", "", 3],
    ["todos", "?status=done", 1],
    ["todos", "?status=all&limit=1", 1],
    ["reminders", "", 2],
    ["memos", "?archived=only", 1],
  ] as const)
    ok(
      (await call("GET", `/api/v1/${kind}`, token, { search })).data.length === size,
      `${kind}${search} lists ${size}`,
    );
  await call("PUT", "/api/v1/todos/order", token, { body: { ids: [open.id, done.id] } });
  await call("PATCH", "/api/v1/todos", token, { body: [{ id: open.id, title: "Changed" }] });

  stage = "concurrent note edits";
  // Edits that pass the first version check together are told apart in the database.
  let lateLosers = 0;
  for (let round = 0; round < 8 && !lateLosers; round++) {
    const { version } = (await http(`${base}/api/v1/todos/${open.id}`, { credential: token }))
      .payload.data;
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        http(`${base}/api/v1/todos/${open.id}`, {
          method: "PATCH",
          credential: token,
          body: { title: `Edit ${round}.${i}`, version },
        }),
      ),
    );
    const losers = results.filter((r) => r.status !== 200);
    assert.ok(
      losers.length === 5 &&
        losers.every((r) => r.status === 409 && r.payload.error.code === "version_conflict"),
      "One edit wins and the others get version_conflict.",
    );
    lateLosers += losers.filter((r) => /or was deleted/.test(r.payload.error.message)).length;
  }
  ok(lateLosers, "an edit overtaken in the database is refused as version_conflict");

  stage = "shares";
  const share = (
    await call("POST", "/api/v1/shares", token, { status: 201, body: { delivery_id: delivery.id } })
  ).data;
  const fileShare = (
    await call("POST", "/api/v1/shares", token, {
      status: 201,
      body: { file_id: attached },
      label: "file",
    })
  ).data;
  for (const [item, label] of [
    [share, "delivery"],
    [fileShare, "file"],
  ]) {
    const shown = await call("GET", "/api/v1/shared", `Share ${item.share_token}`, { label });
    ok(
      ![ownerId, sender.id, delivery.id].some((hidden) => JSON.stringify(shown).includes(hidden!)),
      `a ${label} link does not reveal the account's, an agent's or the delivery's id`,
    );
  }
  await call("POST", "/api/v1/shares/{id}/revoke", token, { params: { id: share.id } });
  ok((await call("GET", "/api/v1/shares", token)).data.length === 2, "both shares listed");
  await call("GET", "/api/v1/shared", `Share ${share.share_token}`, {
    status: 410,
    label: "revoked",
  });

  stage = "errors";
  await call("GET", "/api/v1/me", "", { status: 401 });
  await call("GET", "/api/owner/agents", token, { status: 403 });
  await call("GET", "/api/v1/todos/{id}", token, { status: 404, params: { id: sender.id } });
  ok(
    (await call("POST", "/api/v1/deliveries", token, { status: 400, body: {}, label: "invalid" }))
      .error.fields.length,
    "an input error names its fields",
  );

  stage = "access events and deletions";
  const events = await call("GET", "/api/owner/access-events", cookie, { search: "?limit=100" });
  ok(
    ["agent", "owner", "share"].every((kind) =>
      events.data.some((e: any) => e.actor_kind === kind),
    ),
    "access events cover agents, the owner and share links",
  );
  ok(
    (await call("GET", "/api/owner/access-events", cookie, { search: "?limit=1" })).next_before,
    "access events have a next page",
  );
  await call("DELETE", "/api/owner/access-events/{id}", cookie, {
    params: { id: events.data[0].id },
  });
  await call("DELETE", "/api/owner/access-events", cookie);
  await call("DELETE", "/api/v1/todos/{id}", token, { params: { id: done.id } });
  await call("DELETE", "/api/v1/memos", token, { body: { ids: [memo.id] } });
  await call("POST", "/api/owner/notes/delete", cookie, { body: { ids: [steps.id] } });
  await call("POST", "/api/owner/deliveries/delete", cookie, { body: { ids: [fromOwner.id] } });
  await call("POST", "/api/owner/tokens/{id}/revoke", cookie, { params: { id: issued.id } });
  await call("PATCH", "/api/owner/agents/{id}", cookie, {
    params: { id: sender.id },
    body: { active: false, can_share: false },
  });
  await call("DELETE", "/api/owner/agents/{id}", cookie, { params: { id: sender.id } });
  const revoked = await call("POST", "/api/owner/account/revoke-all", cookie, {
    body: { current_password: owner.password },
  });
  ok(revoked.data.sessions === 0, "revoking all access keeps the session that asked");
  await call("POST", "/api/auth/logout", cookie);
  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await app?.stop();
  if (ownerId) await removeOwner(local, ownerId);
}
