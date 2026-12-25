import { adminCaller, type Admin } from "@/lib/admin";
import { serverTiming, withTiming } from "@/lib/timing";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { configurationStatus, serviceOrigin } from "@/lib/config";
import { readJson, json, errorResponse, responseHeaders } from "@/lib/api/http";
import type { Endpoint, Shape } from "@/lib/api/endpoint";
import { matchEndpoint } from "@/lib/api/endpoints";
import { networkKey } from "@/lib/network";
import { sharedCredential, type Share } from "@/lib/deliveries";
import {
  admit,
  ApiError,
  authenticate,
  countRequest,
  cronAuthorized,
  csrf,
  memoryRate,
  ownerOnly,
  rate,
  type Actor,
} from "@/lib/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Caller = { actor?: Actor; share?: Share };

/** Admits the caller as endpoint.auth demands. */
async function resolveCaller(
  request: NextRequest,
  endpoint: Endpoint,
  parts: string[],
  admin: Admin | null,
  ownBudget: boolean,
): Promise<Caller> {
  if (endpoint.auth !== "public" && configurationStatus() !== "present")
    throw new ApiError(
      503,
      "service_not_configured",
      "Configure Supabase and APP_URL before using data endpoints. Public API documentation is available at /api/v1/openapi.json.",
    );
  const signedIn = async () => {
    const actor = await authenticate(request, {
      allowDeleting: endpoint.whileDeleting,
      ownBudget,
      ownLimit: endpoint.perMinute
        ? { name: endpoint.id, perMinute: endpoint.perMinute }
        : undefined,
    });
    // An encoded slash inside a segment does not separate segments.
    if (parts.some((part) => part.includes("/")))
      throw new ApiError(404, "not_found", "Endpoint not found.");
    return actor;
  };
  switch (endpoint.auth) {
    case "public":
      return {};
    case "public-same-origin":
      csrf(request);
      return {};
    case "share": {
      memoryRate(`shared:network:${networkKey(request)}`, 120);
      const share = await sharedCredential(request);
      await rate(`share:${share.id}`);
      return { share };
    }
    case "agent-or-owner":
      return { actor: await signedIn() };
    case "browser-session": {
      const actor = await signedIn();
      if (!actor.browserSession)
        throw new ApiError(403, "browser_session_required", "Use a browser session to sign out.");
      return { actor };
    }
    case "owner": {
      const actor = await signedIn();
      ownerOnly(actor);
      if (!actor.browserSession)
        throw new ApiError(403, "browser_session_required", "Sign in as the owner.");
      if (endpoint.sameOrigin) csrf(request);
      return { actor };
    }
    case "cron":
      // matchEndpoint has already checked the secret.
      await rate(`cron:${endpoint.id}`, 10);
      return {};
    case "admin":
      // matchEndpoint shows these to an admin only.
      await countRequest(admin!);
      if (!admin!.openFor && !endpoint.beforePassword)
        throw new ApiError(
          403,
          "admin_password_required",
          "Enter your password again to open the admin area.",
        );
      return { actor: admin! };
  }
}

type Read = (name: string) => string | null | undefined;
const parseEach = (shape: Shape = {}, read: Read) =>
  Object.fromEntries(
    Object.entries(shape).map(([name, schema]) => [name, schema.parse(read(name) ?? undefined)]),
  );
const parseTogether = (schema: z.ZodObject, read: Read) =>
  schema.parse(
    Object.fromEntries(Object.keys(schema.shape).map((name) => [name, read(name) ?? undefined])),
  );

/** Runs one endpoint from its registry entry for an admitted caller: limits, input, then its handler. */
async function run(
  request: NextRequest,
  endpoint: Endpoint,
  caller: Caller,
  rawParams: Record<string, string>,
) {
  const before = { request, ...caller };
  for (const limit of endpoint.throttle?.(before) ?? []) await rate(...limit);
  const search: Read = (name) => request.nextUrl.searchParams.get(name);
  const params = parseEach(endpoint.params, (name) => rawParams[name]);
  const query =
    endpoint.query instanceof z.ZodObject
      ? parseTogether(endpoint.query, search)
      : parseEach(endpoint.query, search);
  const input = endpoint.input && (await readJson(request, endpoint.input));
  const headers = parseEach(endpoint.headers, (name) => request.headers.get(name));
  const result = await endpoint.handler({ ...before, params, query, headers, input });
  return result instanceof NextResponse ? result : json(result, endpoint.status);
}

/**
 * Available tools: every JSON response names the menus the caller can use,
 * so an agent knows its options from whichever address it entered. Share
 * credentials only reach shared material.
 */
function toolsFor(request: Request) {
  const base = serviceOrigin(request.headers);
  if (/^Share /.test(request.headers.get("authorization") || ""))
    return { shared: `${base}/api/v1/shared`, guide: `${base}/agent.md` };
  return {
    ...Object.fromEntries(
      ["deliveries", "todos", "reminders", "memos"].map((menu) => [menu, `${base}/api/v1/${menu}`]),
    ),
    guide: `${base}/agent.md`,
  };
}
async function withTools(response: NextResponse, request: Request) {
  // File bytes are not JSON.
  if (!response.headers.get("content-type")?.includes("application/json")) return response;
  const body = await response.json();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new NextResponse(JSON.stringify({ ...body, tools: toolsFor(request) }), {
    status: response.status,
    headers,
  });
}

async function handler(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  return withTiming(async () => {
    const { response, admitted } = await handle(request, context);
    // Only callers whose credential was accepted get timings. The number of data calls
    // would tell anyone else what was found, e.g. whether an email has an account.
    const timing = admitted && serverTiming();
    if (timing) response.headers.set("Server-Timing", timing);
    return response;
  });
}

async function handle(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const requestId = randomUUID();
  const head = request.method === "HEAD";
  let admitted = false,
    entry: ReturnType<typeof admit> | undefined;
  try {
    entry = admit(request);
    const parts = (await context.params).path;
    const admin = parts[0] === "admin" ? await adminCaller(request) : null;
    const { endpoint, allowed, params } = matchEndpoint(`/api/${parts.join("/")}`, request.method, [
      ...(cronAuthorized(request) ? ["cron" as const] : []),
      ...(admin ? ["admin" as const] : []),
    ]);
    if (request.method === "OPTIONS")
      return {
        admitted,
        response: responseHeaders(
          new NextResponse(null, { status: 204, headers: { Allow: allowed } }),
          requestId,
        ),
      };
    const caller = await resolveCaller(request, endpoint, parts, admin, entry.ownBudget);
    admitted = Boolean(caller.actor || caller.share);
    const response = await run(request, endpoint, caller, params);
    return {
      admitted,
      response: responseHeaders(
        endpoint.bare ? response : await withTools(response, request),
        requestId,
        head,
      ),
    };
  } catch (error) {
    return {
      admitted,
      response: responseHeaders(
        await withTools(errorResponse(error, requestId), request),
        requestId,
        head,
      ),
    };
  } finally {
    entry?.settle();
  }
}
export {
  handler as GET,
  handler as HEAD,
  handler as OPTIONS,
  handler as POST,
  handler as PATCH,
  handler as DELETE,
  handler as PUT,
};
