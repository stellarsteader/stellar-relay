import { redirect } from "next/navigation";
import { pageActor } from "@/lib/web-permissions";
import { db } from "@/lib/config";
import Shell from "@/components/shell";
export const dynamic = "force-dynamic";
export default async function OwnerLayout({ children }: { children: React.ReactNode }) {
  let actor = null;
  try {
    actor = await pageActor();
  } catch {}
  // Only the owner signs in to the browser app; agents use API tokens.
  if (actor?.kind !== "owner") redirect("/login");
  // The owner's sign-in email labels the sidebar account block. If it cannot
  // be read, the sidebar falls back to "Owner".
  let email: string | undefined;
  try {
    email = (await db().auth.admin.getUserById(actor.id)).data.user?.email ?? undefined;
  } catch {}
  return <Shell identity={{ kind: "owner", handle: actor.handle, email }}>{children}</Shell>;
}
