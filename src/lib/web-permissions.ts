import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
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
