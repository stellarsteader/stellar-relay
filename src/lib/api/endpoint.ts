import type { NextRequest } from "next/server";
import type { z } from "zod";
import type { Share } from "../deliveries";
import type { Actor } from "../security";

/**
 * Who may call an endpoint. The pipeline in app/api/[...path]/route.ts
 * enforces each class, and openapi.ts documents it:
 * - public: anyone, even before Relay is configured
 * - public-same-origin: anyone, from the app's own pages only
 * - share: a share link's credential
 * - agent-or-owner: an agent's API token or the owner's browser session
 * - browser-session: a browser session only
 * - owner: the owner's browser session
 * - cron: the scheduler's CRON_SECRET; to anyone else the address does not
 *   exist, and openapi.ts leaves it out
 * - admin: the browser session of an account in ADMIN_USER_IDS, from the app's
 *   own pages only; hidden from anyone else in the same way
 */
export const authClasses = [
  "public",
  "public-same-origin",
  "share",
  "agent-or-owner",
  "browser-session",
  "owner",
  "cron",
  "admin",
] as const;
export type AuthClass = (typeof authClasses)[number];
/** The classes whose endpoints exist only for those who may call them. */
export type HiddenClass = "cron" | "admin";
export const isHidden = (auth: AuthClass): auth is HiddenClass =>
  auth === "cron" || auth === "admin";

export type Shape = Record<string, z.ZodType>;
type Values<S> = S extends z.ZodType
  ? z.output<S>
  : { [K in keyof S]: S[K] extends z.ZodType ? z.output<S[K]> : never };
type Caller<A extends AuthClass> = A extends "public" | "public-same-origin" | "cron"
  ? unknown
  : A extends "share"
    ? { share: Share }
    : { actor: Actor };
type Before<A extends AuthClass> = { request: NextRequest } & Caller<A>;
type Context<A extends AuthClass, P, Q, H, I> = Before<A> & {
  params: Values<P>;
  query: Values<Q>;
  headers: Values<H>;
  input: I extends z.ZodType ? z.output<I> : undefined;
};
type Declaration<A extends AuthClass, P, Q, H, I> = {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  id: string;
  summary: string;
  description?: string;
  auth: A;
  /** The response's name in openapi.ts; hidden endpoints have none. */
  response?: string;
  status?: number;
  /** Path parameters, checked one by one in this order. */
  params?: P;
  /** Query parameters: checked one by one (the error names no field), or together when given as one object. */
  query?: Q;
  /** Request headers, checked after the body. */
  headers?: H;
  /** JSON body. */
  input?: I;
  binary?: "request" | "response";
  /** Requests a minute for one credential, counted apart from the usual limit. */
  perMinute?: number;
  /** Further rate limits, counted before the body is read: key, limit, window in seconds. */
  throttle?: (ctx: Before<A>) => [key: string, limit: number, window?: number][];
  /** Owner reads that also need the app's own origin; writes always do. */
  sameOrigin?: boolean;
  /** Admin endpoints: open before the password has been entered again. */
  beforePassword?: boolean;
  /** Stays reachable while the account is being deleted. */
  whileDeleting?: boolean;
  /** Sent without the "tools" that every other JSON response carries. */
  bare?: boolean;
  /** Returns the JSON response body, or a Response when it sets more than that. */
  handler: (ctx: Context<A, P, Q, H, I>) => unknown;
};

/** An endpoint as the pipeline and the OpenAPI document see it. */
export type Endpoint = Omit<
  Declaration<AuthClass, Shape, Shape | z.ZodObject, Shape, z.ZodType>,
  "throttle" | "handler"
> & {
  // Each handler's own types were checked against its entry by endpoint().
  throttle?: (ctx: any) => [key: string, limit: number, window?: number][];
  handler: (ctx: any) => unknown;
};

/** Declares one endpoint. The handler's params, query, headers, input and caller take their types from the entry. */
export function endpoint<
  const A extends AuthClass,
  P extends Shape = {},
  Q extends Shape | z.ZodObject = {},
  H extends Shape = {},
  I extends z.ZodType | undefined = undefined,
>(entry: Declaration<A, P, Q, H, I>): Endpoint {
  return entry as Endpoint;
}
