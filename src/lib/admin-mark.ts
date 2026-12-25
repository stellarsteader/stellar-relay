import { createHmac, randomBytes } from "node:crypto";

// The session token of an account that ADMIN_USER_IDS lists when it signs in ends in a
// mark only the server can make or recognize. Without it a session is no admin's, which
// takes no lookup to tell, so that asking for the admin area takes everyone else as long
// as asking for an address that does not exist. The mark alone admits nobody.
const mark = (random: string) =>
  createHmac("sha256", process.env.RATE_LIMIT_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "")
    .update(`admin-session:${random}`)
    .digest("base64url")
    .slice(0, 11);

/** Shaped like every other session token, with 24 random bytes. */
export function markedSessionToken() {
  const random = randomBytes(24).toString("base64url");
  return `rlo_${random}${mark(random)}`;
}
export const isMarked = (token: string | undefined) =>
  token?.length === 47 && token.slice(36) === mark(token.slice(4, 36));
