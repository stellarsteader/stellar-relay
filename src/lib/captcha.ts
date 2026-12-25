import "server-only";
import { captchaKeys, captchaOff } from "./captcha-keys";
import { config } from "./config";
import { clientAddress } from "./network";
import { ApiError } from "./security";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** The longest token Turnstile issues. */
const MAX_TOKEN_LENGTH = 2048;

/** The forms the check guards. The widget puts the name in its token, so a token for one is refused by the other. */
export type CaptchaAction = "signup" | "password-reset";

/** The keys and where to check tokens. Throws when the settings do not fit together. */
function settings() {
  const keys = captchaKeys();
  if (!keys) throw new Error("Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or neither.");
  const override = process.env.TURNSTILE_VERIFY_URL;
  // Tests answer in Cloudflare's place. Only this machine can: the request carries the secret key.
  if (
    override &&
    (process.env.VERCEL === "1" ||
      !URL.canParse(override) ||
      new URL(override).hostname !== "127.0.0.1")
  )
    throw new Error("TURNSTILE_VERIFY_URL is for tests only and must be on 127.0.0.1.");
  return {
    secretKey: keys.secretKey,
    verifyUrl: override || SITEVERIFY,
    hostname: new URL(config().appUrl).hostname,
  };
}
let reported = false;

const unavailable = () =>
  new ApiError(
    503,
    "service_unavailable",
    "The check that you are not a bot is unavailable. Try again shortly.",
    30,
  );

/** Cloudflare's verdict on a token: the codes of what is wrong with it, none when it is valid for this form of this site. */
async function problems(
  { secretKey: secret, verifyUrl, hostname }: ReturnType<typeof settings>,
  action: CaptchaAction,
  response: string,
  remoteip: string | null,
) {
  const answer = await fetch(verifyUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, response, ...(remoteip ? { remoteip } : {}) }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  const result = (await answer.json()) as Record<string, unknown>;
  if (result.success === true) {
    if (result.hostname !== hostname) {
      // More likely APP_URL and the widget disagree than that somebody brought a token from elsewhere.
      console.warn(JSON.stringify({ action: "captcha.verify", outcome: "other_hostname" }));
      return ["other-hostname"];
    }
    return result.action === action ? [] : ["other-action"];
  }
  const codes = result["error-codes"];
  if (result.success !== false || !Array.isArray(codes)) throw new Error("unexpected-answer");
  // These say that the check itself failed, not the visitor.
  const fault = codes.find((code) =>
    /^(internal-error|(missing|invalid)-input-secret)$/.test(code),
  );
  if (fault) throw new Error(fault);
  return codes.length ? codes : ["rejected"];
}

/** Refuses a request without a valid Turnstile token, when the check is on. Call it before anything that depends on the email. */
export async function requireCaptcha(
  request: Request,
  action: CaptchaAction,
  token: string | undefined,
) {
  if (captchaOff()) return;
  let check: ReturnType<typeof settings>;
  try {
    check = settings();
  } catch (error) {
    if (!reported)
      console.error(
        JSON.stringify({ action: "captcha.settings", outcome: "invalid", reason: String(error) }),
      );
    reported = true;
    throw unavailable();
  }
  if (!token)
    throw new ApiError(
      400,
      "captcha_required",
      "Complete the check that you are not a bot, then try again.",
    );
  let wrong: unknown[];
  try {
    wrong =
      token.length > MAX_TOKEN_LENGTH
        ? ["too-long"]
        : await problems(check, action, token, clientAddress(request));
  } catch (error) {
    console.error(
      JSON.stringify({ action: "captcha.verify", outcome: "unavailable", reason: String(error) }),
    );
    throw unavailable();
  }
  if (wrong.length)
    throw new ApiError(
      400,
      "captcha_failed",
      "The check that you are not a bot did not pass or has expired. Try again.",
    );
}
