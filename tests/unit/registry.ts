/**
 * Checks that every API operation is declared completely (src/lib/api/endpoints.ts).
 * Pure: no database, network or environment needed. The react-server condition
 * lets the handlers' "server-only" import load outside Next.js.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { authClasses, endpoint, isHidden } from "../../src/lib/api/endpoint";
import { endpoints, matchEndpoint } from "../../src/lib/api/endpoints";
import { openApiDocument } from "../../src/lib/api/openapi";

assert.ok(endpoints.length > 0);
const document = openApiDocument(endpoints);
const ids = new Set<string>(),
  addresses = new Set<string>();
for (const entry of endpoints) {
  const address = `${entry.method} ${entry.path}`;
  assert.equal(typeof entry.handler, "function", `${address} has no handler`);
  assert.ok(authClasses.includes(entry.auth), `${address} has an unknown auth class`);
  assert.ok(!ids.has(entry.id), `${entry.id} is declared twice`);
  assert.ok(!addresses.has(address), `${address} is declared twice`);
  ids.add(entry.id);
  addresses.add(address);
  // Every {name} in the path is checked, and nothing else is.
  assert.deepEqual(
    Object.keys(entry.params ?? {}).sort(),
    [...entry.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(),
    `${address} parameters`,
  );
  // Cron and admin endpoints are not public, so the document leaves them out.
  const documented = entry.method.toLowerCase() in (document.paths[entry.path] ?? {});
  assert.equal(documented, !isHidden(entry.auth), `${address} documented`);
  assert.ok(
    !documented || entry.response! in document.components.schemas,
    `${address} has an undocumented response`,
  );
  assert.ok(!(entry.method === "GET" && entry.input), `${address} reads a body on GET`);
  // No earlier entry answers for this one.
  assert.equal(
    matchEndpoint(entry.path, entry.method, ["cron", "admin"]).endpoint,
    entry,
    `${address} is shadowed`,
  );
}

// Compile-time checks: a handler gets its types from its own entry.
endpoint({
  method: "POST",
  path: "/x/{id}",
  id: "x",
  summary: "",
  auth: "share",
  response: "",
  params: { id: z.string() },
  query: { n: z.coerce.number() },
  input: z.object({ a: z.string() }),
  handler: ({ share, params, query, input, ...rest }) => {
    const typed: [string, string, number, string] = [share.id, params.id, query.n, input.a];
    // @ts-expect-error a share has no actor
    rest.actor;
    // @ts-expect-error not declared
    params.other;
    // @ts-expect-error a string
    const wrong: number = input.a;
    return [typed, wrong];
  },
});

const hidden = endpoints.filter((entry) => isHidden(entry.auth));
assert.ok(new Set(hidden.map((entry) => entry.auth)).size === 2);
for (const { path, method, auth } of hidden)
  for (const seen of [[], [auth === "cron" ? "admin" : "cron"]] as const)
    assert.throws(() => matchEndpoint(path, method, [...seen]), {
      status: 404,
      code: "not_found",
      message: "Endpoint not found.",
    });

console.log(`Registry checks: ${endpoints.length} operations, 0 failed.`);
