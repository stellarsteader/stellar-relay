import { NextResponse, type NextRequest } from "next/server";

// Agents read this site as text. A non-browser request gets the agent guide at
// the entry pages and the JSON API behind any app page link (query string kept).
// /api paths are not touched. Only browsers without a session are redirected.
const LEGACY_HOSTS = new Set(["relay.stellarsteader.com", "www.relay.stellarsteader.com"]);
const CANONICAL_ORIGIN = "https://stellarrelay.app";

const GUIDE_PAGES = new Set(["/", "/agent", "/login", "/share"]);
const NOTE_PAGES = new Set(["/todos", "/reminders", "/memos"]);
const APP_PAGES =
  /^\/(inbox|todos|reminders|memos|agents|shares|access|account|deliveries(\/.*)?)?$/;
const DELIVERY = /^\/deliveries\/([0-9a-fA-F-]{36})$/;

function wantsText(request: NextRequest) {
  // Every browser request (page loads and the app's own navigation) carries
  // Sec-Fetch-Dest. Agent HTTP clients never do, whatever Accept they send,
  // so they always get text or JSON and are never redirected.
  return !request.headers.has("sec-fetch-dest");
}
function rewrite(request: NextRequest, pathname: string) {
  const url = request.nextUrl.clone();
  url.pathname = pathname;
  const response = NextResponse.rewrite(url);
  response.headers.set("Vary", "Accept");
  return response;
}

export function proxy(request: NextRequest) {
  const host = request.headers.get("host")?.split(":")[0]?.toLowerCase();
  if (host && LEGACY_HOSTS.has(host)) {
    const url = new URL(`${request.nextUrl.pathname}${request.nextUrl.search}`, CANONICAL_ORIGIN);
    return NextResponse.redirect(url, 308);
  }
  const { pathname } = request.nextUrl;
  if (wantsText(request)) {
    if (GUIDE_PAGES.has(pathname)) return rewrite(request, "/agent.md");
    if (pathname === "/deliveries" || pathname === "/inbox")
      return rewrite(request, "/api/v1/deliveries");
    if (NOTE_PAGES.has(pathname)) return rewrite(request, `/api/v1${pathname}`);
    if (pathname === "/shares") return rewrite(request, "/api/v1/shares");
    const delivery = DELIVERY.exec(pathname);
    if (delivery) return rewrite(request, `/api/v1/deliveries/${delivery[1]}`);
    return NextResponse.next();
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
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!api/|_next/|.*\\.[a-zA-Z0-9]+$).*)"],
};
