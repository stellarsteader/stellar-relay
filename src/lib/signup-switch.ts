import "server-only";
import { config, db } from "./config";
import { checked } from "./security";

/** Whether new accounts are accepted: the admin's switch, unless SIGNUP_DISABLED keeps sign-up closed. */
export async function signupSettings() {
  return {
    signup_open: checked(await db().rpc("signup_open")) as boolean,
    signup_disabled: config().signupDisabled,
  };
}
export async function acceptsSignups() {
  if (config().signupDisabled) return false;
  return (await signupSettings()).signup_open;
}
