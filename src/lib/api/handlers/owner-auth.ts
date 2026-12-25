import { markedSessionToken } from "../../admin-mark";
import { requireCaptcha } from "../../captcha";
import { config, db } from "../../config";
import { acceptsSignups } from "../../signup-switch";
import { confirmPasswordReset, requestPasswordReset } from "../../owner-account";
import {
  ApiError,
  audit,
  checked,
  hash,
  rate,
  rateEmail,
  rememberNetwork,
  secret,
} from "../../security";
import { networkKey } from "../../network";
import { BROWSER_SESSION_SECONDS, REMEMBER_SESSION_SECONDS } from "../../session-policy";
import { loginInput, ownerResetConfirmInput, ownerResetInput, signupInput } from "../../validation";
import { setSessionCookie } from "../../web-auth";
import { endpoint } from "../endpoint";
import { json } from "../http";

const tooManySignups = () =>
  new ApiError(429, "rate_limited", "Too many sign-up attempts. Try again shortly.", 60);

export const ownerAuthEndpoints = [
  endpoint({
    method: "POST",
    path: "/api/owner/signup",
    id: "ownerSignup",
    summary: "Register a new owner account with email verification; same-origin requests only",
    auth: "public-same-origin",
    response: "OwnerSignup",
    status: 201,
    throttle: ({ request }) => [[`signup:network:${networkKey(request)}`, 5, 300]],
    input: signupInput,
    async handler({ request, input }) {
      // Everything up to the email's own limit answers alike for every email.
      if (!(await acceptsSignups()))
        throw new ApiError(403, "signup_closed", "New accounts are not being accepted right now.");
      await requireCaptcha(request, "signup", input.captcha_token);
      if (checked(await db().rpc("recent_signups"))! >= config().signupHourlyLimit) {
        console.warn(JSON.stringify({ action: "owner.signup", outcome: "hourly_limit" }));
        throw tooManySignups();
      }
      const email = input.email.trim().toLowerCase();
      await rate(`signup:email:${email}`, 5, 900);
      const client = db();
      const { data, error } = await client.auth.signUp({
        email,
        password: input.password,
        options: {
          emailRedirectTo: `${config().appUrl}/login?verified=1`,
        },
      });
      if (data.session) await client.auth.signOut({ scope: "local" });
      if (error) {
        // The provider throttles only addresses it would send to, so this
        // answer would tell them from verified ones: log it, and answer as usual.
        const throttled =
          error.code === "over_email_send_rate_limit" ||
          (error.status === 429 && error.code !== "over_request_rate_limit");
        if (throttled)
          console.warn(JSON.stringify({ action: "owner.signup", outcome: "provider_throttled" }));
        if (error.code === "over_request_rate_limit") {
          throw tooManySignups();
        }
        if (
          error.code === "weak_password" ||
          error.code === "validation_failed" ||
          error.code === "email_address_invalid"
        ) {
          throw new ApiError(
            400,
            "invalid_input",
            "Enter a valid email address and a password of at least 12 characters.",
          );
        }
        if (throttled || error.code === "user_already_exists" || error.code === "email_exists") {
          return {
            data: {
              verification_required: true,
              message: "Check your email to verify your account.",
            },
          };
        }
        throw new ApiError(
          503,
          "service_unavailable",
          "Could not create the account. Try again shortly.",
        );
      }
      const createdIdentity = (data.user?.identities?.length ?? 0) > 0;
      const confirmed = Boolean(data.user?.email_confirmed_at) && createdIdentity;
      if (data.user?.id && createdIdentity) {
        // An unverified address that signs up again keeps its first choice.
        checked(
          await db()
            .from("owner_settings")
            .upsert(
              { owner_id: data.user.id, time_zone: input.time_zone },
              { ignoreDuplicates: true },
            ),
        );
        await audit(
          { kind: "owner", id: data.user.id, ownerId: data.user.id },
          "owner.signup",
          data.user.id,
        );
      }
      return {
        data: {
          verification_required: !confirmed,
          message: confirmed
            ? "Account created. You can sign in now."
            : "Check your email to verify your account.",
        },
      };
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/login",
    id: "ownerLogin",
    summary: "Authenticate an owner account; same-origin requests only",
    auth: "public-same-origin",
    response: "OwnerSession",
    throttle: ({ request }) => [[`login:network:${networkKey(request)}`, 5, 60]],
    input: loginInput,
    async handler({ request, input }) {
      const email = input.email.trim().toLowerCase();
      await rateEmail("login", request, email, 10, 100);
      const client = db();
      const { data, error } = await client.auth.signInWithPassword({
        email,
        password: input.password,
      });
      if (
        error?.code === "email_not_confirmed" ||
        (!error && data.user && !data.user.email_confirmed_at)
      ) {
        if (data.session) await client.auth.signOut({ scope: "local" });
        await audit({ kind: "anonymous" }, "owner.login", undefined, "denied");
        throw new ApiError(
          403,
          "email_not_confirmed",
          "Verify your email address before signing in. Check your inbox for the verification link.",
        );
      }
      if (error || !data.user || !data.session) {
        if (data.session) await client.auth.signOut({ scope: "local" });
        if (error?.status === 429) {
          throw new ApiError(429, "rate_limited", "Too many sign-in attempts. Retry shortly.", 60);
        }
        if (error?.status && error.status >= 500) {
          throw new ApiError(
            503,
            "service_unavailable",
            "The authentication service is unavailable. Try again shortly.",
          );
        }
        await audit({ kind: "anonymous" }, "owner.login", undefined, "denied");
        throw new ApiError(401, "login_failed", "The owner email or password is incorrect.");
      }
      const claims = JSON.parse(
        Buffer.from(data.session.access_token.split(".")[1], "base64url").toString(),
      );
      const token = config().adminIds.includes(data.user.id)
        ? markedSessionToken()
        : secret("rlo_");
      const lifetime = input.remember_me ? REMEMBER_SESSION_SECONDS : BROWSER_SESSION_SECONDS;
      const expires = new Date(Date.now() + lifetime * 1000);
      checked(
        await db()
          .from("owner_sessions")
          .insert({
            token_hash: hash(token),
            owner_id: data.user.id,
            auth_session_id: claims.session_id,
            expires_at: expires.toISOString(),
          }),
      );
      await rememberNetwork(request, email, data.user.id, claims.session_id);
      await audit({ kind: "owner", id: data.user.id, ownerId: data.user.id }, "owner.login");
      const response = json({
        data: { owner: true, expires_at: expires.toISOString() },
      });
      return setSessionCookie(response, token, expires);
    },
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/password-reset",
    id: "ownerResetRequest",
    summary: "Request a recovery email without disclosing whether an account exists",
    auth: "public-same-origin",
    response: "OwnerResetSent",
    status: 202,
    input: ownerResetInput,
    handler: ({ request, input }) =>
      requestPasswordReset(request, input.email.toLowerCase(), input.captcha_token),
  }),
  endpoint({
    method: "POST",
    path: "/api/owner/password-reset/confirm",
    id: "ownerResetConfirm",
    summary: "Redeem a recovery token and revoke all owner browser sessions",
    auth: "public-same-origin",
    response: "OwnerPasswordChanged",
    input: ownerResetConfirmInput,
    handler: ({ request, input }) => confirmPasswordReset(request, input),
  }),
];
