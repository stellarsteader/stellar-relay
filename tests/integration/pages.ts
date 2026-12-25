import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

// The content security policy of every page: only scripts with the nonce of that response may run.
const local = localSupabase();
const { ok, count } = checker();
let ownerId: string | undefined,
  app: Awaited<ReturnType<typeof startApp>> | undefined,
  unconfigured: typeof app,
  stage = "start local app";

const scriptSource = (response: { headers: Headers }) =>
  /(?:^|; )script-src ([^;]*)/.exec(response.headers.get("content-security-policy") ?? "")?.[1] ??
  "";
const nonceOf = (response: { headers: Headers }) =>
  /'nonce-([^']+)'/.exec(scriptSource(response))?.[1];
/** Checks one HTML page and returns its nonce. */
function checkPage(page: { headers: Headers; text: string }) {
  const policy = page.headers.get("content-security-policy") ?? "",
    nonce = nonceOf(page);
  assert.ok(nonce && Buffer.from(nonce, "base64").length >= 16);
  assert.match(scriptSource(page), /'strict-dynamic'/);
  assert.doesNotMatch(scriptSource(page), /unsafe/);
  assert.equal(policy.match(/script-src/g)!.length, 1);
  const scripts = page.text.match(/<script\b[^>]*>/g) ?? [];
  assert.ok(scripts.length > 0);
  for (const script of scripts) assert.ok(script.includes(` nonce="${nonce}"`));
  // Handlers in attributes would need 'unsafe-inline' too.
  for (const tag of page.text.match(/<[a-z][^>]*>/g) ?? []) assert.doesNotMatch(tag, /\son\w+="/);
  return nonce;
}

try {
  app = await startApp();
  const base = app.origin;
  const owner = await createOwner(local, "pages");
  ownerId = owner.id;
  const login = await http(base + "/api/owner/login", {
    method: "POST",
    headers: { Origin: base },
    body: { email: owner.email, password: owner.password },
  });
  const cookie = login.headers.get("set-cookie")!.split(";", 1)[0];
  await http(base + "/api/owner/agents", {
    method: "POST",
    credential: cookie,
    headers: { Origin: base },
    body: { handle: `p${run}`, display_name: "Pages" },
  });
  const delivery = await http(base + "/api/v1/deliveries", {
    method: "POST",
    credential: cookie,
    headers: { Origin: base },
    body: { recipient: `p${run}`, body: "Hello" },
  });
  assert.equal(delivery.status, 201);

  stage = "pages";
  const seen = new Set<string>();
  let pages = 0;
  const visit = async (path: string, credential: string, status: number) => {
    const page = await http(base + path, { credential });
    assert.equal(page.status, status);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    seen.add(checkPage(page));
    pages++;
  };
  for (const path of ["/login", "/login?mode=signup", "/login?mode=reset", "/agent", "/share"])
    await visit(path, "", 200);
  await visit("/reset-password?token_hash=x", "", 200);
  for (const path of ["/share", "/share"]) await visit(path, "", 200);
  ok(true, "public pages run only scripts with their nonce");
  for (const path of [
    "/deliveries",
    `/deliveries/${delivery.payload.data.id}`,
    `/deliveries/${randomUUID()}`,
    "/deliveries/new",
    "/todos",
    "/reminders",
    "/memos",
    "/agents",
    "/shares",
    "/access",
    "/account",
  ])
    await visit(path, cookie, 200);
  ok(true, "so do the owner's pages");
  for (const path of ["/nothing", "/nothing.txt", "/a/b.html", "/api", "/_next/nothing"])
    await visit(path, "", 404);
  ok(true, "and pages that do not exist, whatever their address looks like");
  ok(seen.size === pages, "every response has a nonce of its own");

  stage = "error page";
  unconfigured = await startApp({ APP_URL: "" });
  const failed = await http(unconfigured.origin + "/deliveries", { credential: cookie });
  assert.match(failed.headers.get("content-type") ?? "", /text\/html/);
  checkPage(failed);
  ok(true, "a page that fails to render has the same policy");

  stage = "other answers";
  const plain = await fetch(base + "/reset-password");
  checkPage({ headers: plain.headers, text: await plain.text() });
  ok(true, "a text client that gets a page gets the same policy");
  const others = await Promise.all(
    [
      "/api/v1/health",
      "/api/nothing",
      "/_next/static/nothing.js",
      "/agent.md",
      "/icon.svg",
      "/",
      "/deliveries",
    ].map((path) => http(base + path)),
  );
  ok(
    others.every(
      (r) =>
        scriptSource(r).startsWith("'self'") &&
        !scriptSource(r).includes("unsafe") &&
        !r.text.includes("<script"),
    ),
    "answers that are not pages have a policy without inline scripts",
  );
  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  await Promise.all([app?.stop(), unconfigured?.stop()]);
  if (ownerId) await removeOwner(local, ownerId);
}
