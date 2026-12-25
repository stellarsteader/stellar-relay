import Login from "@/components/login";
import { redirectSignedIn } from "@/lib/web-permissions";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await redirectSignedIn();
  const params = await searchParams;
  const initialVerified = params.verified === "1";
  const initialMode =
    params.mode === "signup" ? "signup" : params.mode === "reset" ? "reset" : "signin";
  return (
    <Login
      initialVerified={initialVerified}
      initialMode={initialMode}
      passwordChanged={params.password_changed === "1"}
      accountDeleted={params.deleted === "1"}
    />
  );
}
