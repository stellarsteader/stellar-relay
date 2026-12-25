import { NextResponse, type NextRequest } from "next/server";
import { contentSecurityPolicy } from "@/lib/content-security-policy";
import { isMarked } from "@/lib/admin-mark";
import { legacyRedirect } from "@/lib/legacy-host";

// Agents read this site as text. A non-browser request gets the agent guide at
// the entry pages and the JSON API behind any app page link (query string kept).
// /api paths are not touched. Only browsers without a session are redirected.
const GUIDE_PAGES = new Set(["/", "/agent", "/login", "/share"]);
const NOTE_PAGES = new Set(["/todos", "/reminders", "/memos"]);
const APP_PAGES =
  /^\/(inbox|todos|reminders|memos|agents|shares|access|account|deliveries(\/.*)?)?$/;
const ADMIN_PAGE = "/admin";
const DELIVERY = /^\/deliveries\/([0-9a-fA-F-]{36})$/;

function wantsText(request: NextRequest) {
  // Every browser request (page loads and the app's own navigation) carries
  // Sec-Fetch-Dest. Agent HTTP clients never do, whatever Accept they send,
  // so they always get text or JSON and are never redirected.
  return !request.headers.has("sec-fetch-dest");
}
function rewrite(request: NextRequest, pathname: string, headers: Headers) {
  const url = request.nextUrl.clone();
  url.pathname = pathname;
  const response = NextResponse.rewrite(url, { request: { headers } });
  response.headers.set("Vary", "Accept");
  return response;
}

/** Every page is rendered for one request, with a nonce that Next.js reads from this header and puts on its scripts. */
export async function proxy(request: NextRequest) {
  const policy = contentSecurityPolicy(
    Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64"),
  );
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  const response = await answer(request, headers);
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

/** `headers` replace the request's own for whatever handles it next. */
async function answer(request: NextRequest, headers: Headers) {
  const { pathname, search } = request.nextUrl;
  const moved = legacyRedirect(request.headers.get("host"), pathname, search);
  if (moved) return NextResponse.redirect(moved, 308);
  const session = request.cookies.get("relay_session")?.value;
  // No page has this address, so everyone else gets the usual answer for one that does not exist.
  if (pathname === ADMIN_PAGE && isMarked(session)) {
    const { adminFromSession } = await import("@/lib/admin");
    if (await adminFromSession(session))
      return NextResponse.redirect(new URL("/account?view=admin", request.url), 307);
  }
  if (wantsText(request)) {
    if (GUIDE_PAGES.has(pathname)) return rewrite(request, "/agent.md", headers);
    if (pathname === "/deliveries" || pathname === "/inbox")
      return rewrite(request, "/api/v1/deliveries", headers);
    if (NOTE_PAGES.has(pathname)) return rewrite(request, `/api/v1${pathname}`, headers);
    if (pathname === "/shares") return rewrite(request, "/api/v1/shares", headers);
    const delivery = DELIVERY.exec(pathname);
    if (delivery) return rewrite(request, `/api/v1/deliveries/${delivery[1]}`, headers);
    return NextResponse.next({ request: { headers } });
  }
  // The delivery list used to live at /inbox; keep old browser links working.
  if (pathname === "/inbox") {
    const url = request.nextUrl.clone();
    url.pathname = "/deliveries";
    return NextResponse.redirect(url, 308);
  }
  const navigation = request.headers.get("sec-fetch-dest") === "document";
  if (navigation && APP_PAGES.test(pathname) && !request.cookies.has("relay_session")) {
    const response = NextResponse.redirect(new URL("/login", request.url), 307);
    response.headers.set("Vary", "Accept");
    return response;
  }
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ["/((?!api/|_next/static/|_next/image).*)"],
};
