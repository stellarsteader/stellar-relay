import Login from "@/components/login";
import { captchaKeys } from "@/lib/captcha-keys";
import { acceptsSignups } from "@/lib/signup-switch";
import { redirectSignedIn } from "@/lib/web-permissions";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await redirectSignedIn();
  // Signing in must not depend on this; the sign-up request checks it again.
  const [params, signupOpen] = await Promise.all([
    searchParams,
    acceptsSignups().catch(() => true),
  ]);
  const initialVerified = params.verified === "1";
  const initialMode =
    params.mode === "signup" && signupOpen
      ? "signup"
      : params.mode === "reset"
        ? "reset"
        : "signin";
  return (
    <Login
      initialVerified={initialVerified}
      initialMode={initialMode}
      passwordChanged={params.password_changed === "1"}
      accountDeleted={params.deleted === "1"}
      signupOpen={signupOpen}
      captchaSiteKey={captchaKeys()?.siteKey}
    />
  );
}
