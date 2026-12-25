# Deployment

The hosted service runs on Vercel with a Supabase project. These notes describe that setup; another host works if it can run a Next.js server and reach Supabase.

## Order of a release

1. Confirm which hosted Supabase project the CLI is linked to.
2. Apply new migrations with `npm run db:migrate`. Do this before deploying: new code expects the new schema.
3. Deploy. The build command is `npm run build`.

## Environment variables

Set these in the Production environment. A Preview deployment needs its own values, including its own exact `APP_URL`.

| Variable | Purpose |
| --- | --- |
| `APP_URL` | The exact origin of the app. Browser writes from any other origin are refused |
| `SUPABASE_URL` | Supabase project API URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Supabase key. It is never sent to the browser |
| `STORAGE_BUCKET` | Private bucket name. Default: `relay-private` |
| `RATE_LIMIT_SECRET` | Stable random secret used to hash rate-limit identifiers and the networks owners sign in from. Changing it forgets those networks, and admins have to sign in again |
| `CRON_SECRET` | At least 32 characters. Lets Vercel Cron run the daily cleanup; without it the cleanup address does not exist |
| `OWNER_STORAGE_LIMIT_BYTES` | Per-account storage limit. Default: `2000000000` |
| `OWNER_AGENT_LIMIT` | Per-account limit on agents. Default: `30` |
| `OWNER_NOTE_LIMIT` | Per-account limit on to-dos, reminders and memos together, done and archived ones included. Default: `5000` |
| `AGENT_TOKEN_LIMIT` | Per-agent limit on tokens that are not revoked. Default: `10` |
| `OWNER_REQUESTS_PER_MINUTE` | Per-account limit on requests a minute, chunk uploads not included: all agent tokens together, and separately all browser sessions together. Default: `1200` |
| `SIGNUP_HOURLY_LIMIT` | New accounts allowed in any one hour, all visitors together. Approximate: sign-ups at the same moment can pass it by a few. Default: `200` |
| `SIGNUP_DISABLED` | `1` refuses new accounts whatever the switch in the admin area says |
| `ADMIN_USER_IDS` | Supabase Auth user UUIDs of the admins, separated by commas (see below). Empty, or with any entry that is not a UUID, there is no admin area |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Keys of a Cloudflare Turnstile widget. With both set, creating an account and requesting a password reset need its check (see below). With neither it is off; with only one, both are refused |

Generate the two secrets with `openssl rand -hex 32`.

## Region

`vercel.json` pins functions to `icn1` (Seoul), the region of the hosted Supabase project. Each request makes several database round trips, so keep the functions next to the database: if your Supabase project is elsewhere, change the region to match.

## Daily cleanup

`vercel.json` schedules `GET /api/cron/cleanup` once a day at 18:00 UTC. It deletes uploads that expired without being attached, leftover upload chunks, stored files whose deletion failed earlier, expired browser sessions, expired rate-limit rows, expired delivery retry keys and networks no owner signed in from for 90 days. An expired upload counts toward an account's storage limit until it has actually been deleted. After the first scheduled run, look for a log entry with `action: "cleanup"`.

`npm run storage:cleanup` runs the same job by hand, using `.env.local`.

## Files

File bytes travel through the app's own origin: uploads in requests of at most 3,000,000 bytes followed by a completion call, downloads as a server stream under the same authentication. Only the server reaches Storage. Keep the bucket private.

## Supabase Auth

1. In the Supabase Dashboard, open **Authentication → Providers → Email** and enable email sign-up and email confirmation.
2. Under **Authentication → URL Configuration**, set **Site URL** to the production `APP_URL` and allow that origin's `/login` and `/reset-password` as redirect URLs. Sign-up confirmation returns to `/login?verified=1`.
3. Under **Authentication → Emails**, replace the content of both templates with the files from this repository. Local Supabase uses the same files.

   | Template | Subject | File to paste |
   | --- | --- | --- |
   | Confirm signup | `Verify your email for Stellar Relay` | `supabase/templates/confirmation.html` |
   | Reset password | `Reset your Stellar Relay password` | `supabase/templates/recovery.html` |

   The reset link must have the form `{{ .SiteURL }}/reset-password?token_hash={{ .TokenHash }}`. A reset started from the default template's link may be refused.

4. To send mail to real users, configure a sender under **Authentication → SMTP Settings**.

`supabase/config.toml` is for local development. Do not push it to a hosted project.

## Bot check

[Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) can guard sign-up and password reset requests. Signing in and choosing a new password never need it.

1. In the Cloudflare Dashboard, add a Turnstile widget in **Managed** mode and allow only the hostname of `APP_URL`. Tokens for any other hostname are refused.
2. Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, then deploy. The pages' content security policy admits Cloudflare's script and frame only while both are set.

Set both keys or neither. With only one, sign-up and reset requests are refused with 503, and the mistake is logged once per server instance as `action: "captcha.settings"`. The same happens with `TURNSTILE_VERIFY_URL`, which is for the tests only, on Vercel or with an address outside this machine.

A token counts only for the form it was made on. Cloudflare's test keys do not work here: their tokens name another hostname. If every visitor is refused and the log says `outcome: "other_hostname"`, `APP_URL` and the address visitors use differ.

The server sends Cloudflare the token and, when a trusted proxy gives it, the visitor's address; never the email. While Cloudflare cannot be reached, or refuses the secret key, sign-up and reset requests are refused with 503 and logged as `action: "captcha.verify"`.

## Admin

An owner whose Auth user UUID is in `ADMIN_USER_IDS` can open `/admin` while signed in on the web. It lists the accounts with their figures (storage, agents, deliveries, notes) but no titles, texts, file names or agent names, and has the switch that opens or closes sign-up.

- Find the UUID in the Supabase Dashboard under **Authentication → Users**. Changing the variable takes a new deployment, and a newly listed admin has to sign in again.
- Nothing in the app links to the area. To everyone else, agent tokens included, its page and API give the same status, headers and body as an address that does not exist.
- The area asks for the password again, for 15 minutes at a time and separately in each browser. Moving the switch always needs the password.
- Closing sign-up refuses new accounts with `403 signup_closed`. Signing in and password resets go on. Set `SIGNUP_DISABLED=1` to keep sign-up closed without the switch.
- The table `admin_events` records each entry, each list page read and each change of the switch, wrong passwords included. Rows can be added but not changed or removed.

## Request rate limit at the edge

Relay limits requests per credential and per network itself. A Vercel Firewall rule in front of it stops floods before they reach a function.

1. In the Vercel Dashboard, open the project and go to **Firewall → Configure → Add New… → Rule**.
2. Name it `relay-api-rate-limit`. Under **If**, choose **Request Path → Starts With → `/api/`**.
3. Under **Then**, choose **Rate Limit → Fixed Window** with a window of 60 seconds, a limit of 600 requests, **IP Address** as the key and **Default (429)** as the response.
4. Save, review and publish the rule.

600 is what Relay itself lets through from one network: 300 requests for everyone and 300 for signed-in browser sessions. The rule cannot tell the two apart, so past it the owner's browser is refused together with agents on the same address.

## Client addresses behind a proxy

Relay applies its per-network limits to the client's address: an IPv4 address, or the /64 of an IPv6 address. Signed-in browser sessions are counted apart from everyone else on their network, so that agents there cannot keep the owner from revoking them. The counts are kept in the memory of each server instance.

- **On Vercel** (`VERCEL=1`) it reads the first entry of `X-Vercel-Forwarded-For`, then `X-Real-IP`, and never `X-Forwarded-For`. Vercel sets `VERCEL=1` only while the project exposes its system environment variables, so keep that setting on.
- **Elsewhere**, set `TRUST_PROXY=1` to make Relay read `X-Real-IP` first, then the last entry of `X-Forwarded-For`. Set it only behind exactly one proxy that overwrites or removes any `X-Real-IP` the client sent; otherwise clients can choose their own network.
- **With neither**, no header is trusted and all clients count as one network. They then share every per-network limit, including the sign-in limit, so one person's failed sign-ins block everyone.

## Known limits

- While others on the owner's network use up its 300 requests a minute, the owner cannot sign in from there, only go on in a browser that is signed in. If they also send made-up session cookies, a server instance that has not seen the owner's session yet can refuse it, until they stop.
- **Revoke access** (`/api/owner/account/revoke-all`) leaves the list of networks the owner signed in from, since the password stays the same. Changing or resetting the password clears it.
- A person who knows an account's email address and can send requests from many networks can still exhaust the sign-in limit for that email for up to 15 minutes at a time. The owner is then refused only from networks they have not signed in from in the last 90 days, or since the password last changed. Existing browser sessions and agent tokens keep working.
- Running `npm start` behind an HTTPS reverse proxy: HTTP clients that ask for a page address (`/`, `/login`, `/todos` …) get a 500, because the server's own rewrite to the guide is retried over HTTPS against its plain HTTP port. `/agent.md`, `/llms.txt` and everything under `/api/` are unaffected. Vercel is not affected.
- Share links created before version 0.3.0 are not tied to a token. Revoking the token does not revoke them; revoke them one by one, or deactivate the agent to pause them.

## Old addresses

`stellar-relay.vercel.app` and `relay.stellarsteader.com` redirect (308) to the same path on `https://stellarrelay.app`. These redirects are specific to the hosted service; remove them from `next.config.ts` and `src/proxy.ts` in a fork.
