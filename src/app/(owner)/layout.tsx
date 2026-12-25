import { redirect } from "next/navigation";
import { ownerIdentity, pageActor } from "@/lib/web-permissions";
import Shell from "@/components/shell";
export const dynamic = "force-dynamic";
export default async function OwnerLayout({ children }: { children: React.ReactNode }) {
  let actor = null;
  try {
    actor = await pageActor();
  } catch {}
  // Only the owner signs in to the browser app; agents use API tokens.
  if (actor?.kind !== "owner") redirect("/login");
  return <Shell identity={await ownerIdentity(actor)}>{children}</Shell>;
}
