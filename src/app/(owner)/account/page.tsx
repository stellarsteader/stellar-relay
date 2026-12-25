import { cookies } from "next/headers";
import Account from "@/components/account";
import Admin from "@/components/admin";
import { adminFromSession } from "@/lib/admin";
import { COOKIE } from "@/lib/security";

/** Also the admin area, where src/proxy.ts sends admins from /admin. To anyone else `view` means nothing. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { view, cursor } = await searchParams;
  if (view === "admin") {
    const admin = await adminFromSession((await cookies()).get(COOKIE)?.value);
    if (admin) return <Admin admin={admin} cursor={cursor?.toString()} />;
  }
  return <Account />;
}
