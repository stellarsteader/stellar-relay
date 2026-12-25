import "server-only";
import { NextResponse } from "next/server";
import { config } from "./config";
import { COOKIE } from "./security";

/** Sets (or, with a past expiry, clears) the owner's browser session cookie. */
export function setSessionCookie(response: NextResponse, value: string, expires: Date) {
  response.cookies.set(COOKIE, value, {
    httpOnly: true,
    secure: config().appUrl.startsWith("https:"),
    sameSite: "lax",
    path: "/",
    expires,
    maxAge: Math.max(0, Math.ceil((expires.getTime() - Date.now()) / 1000)),
  });
  return response;
}
