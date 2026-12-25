import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { db } from "./config";
import { actorFromCookie } from "./security";

/** The signed-in owner, looked up once per page request however many components ask. */
export const pageActor = cache(() => actorFromCookie());

export async function redirectSignedIn() {
  if (await pageActor()) redirect("/deliveries");
}

export async function requireOwnerPage() {
  const actor = await pageActor();
  if (!actor) redirect("/login");
  return actor;
}

/** The owner's sign-in email labels the sidebar account block. If it cannot be read, the sidebar falls back to "Owner". */
export async function ownerIdentity({ id, handle }: { id: string; handle: string }) {
  let email: string | undefined;
  try {
    email = (await db().auth.admin.getUserById(id)).data.user?.email ?? undefined;
  } catch {}
  return { kind: "owner" as const, handle, email };
}
