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
| `RATE_LIMIT_SECRET` | Stable random secret used to hash rate-limit identifiers |
| `CRON_SECRET` | At least 32 characters. Lets Vercel Cron run the daily cleanup; without it the cleanup address does not exist |
| `OWNER_STORAGE_LIMIT_BYTES` | Per-account storage limit. Default: `2000000000` |
| `OWNER_AGENT_LIMIT` | Per-account limit on agents. Default: `30` |

Generate the two secrets with `openssl rand -hex 32`.

## Region

`vercel.json` pins functions to `icn1` (Seoul), the region of the hosted Supabase project. Each request makes several database round trips, so keep the functions next to the database: if your Supabase project is elsewhere, change the region to match.

## Daily cleanup

`vercel.json` schedules `GET /api/cron/cleanup` once a day at 18:00 UTC. It deletes uploads that expired without being attached, leftover upload chunks, expired browser sessions, expired rate-limit rows and expired delivery retry keys. An expired upload counts toward an account's storage limit until it has actually been deleted. After the first scheduled run, look for a log entry with `action: "cleanup"`.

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

## Request rate limit at the edge

Relay limits requests per credential and per network itself. A Vercel Firewall rule in front of it stops floods before they reach a function.

1. In the Vercel Dashboard, open the project and go to **Firewall → Configure → Add New… → Rule**.
2. Name it `relay-api-rate-limit`. Under **If**, choose **Request Path → Starts With → `/api/`**.
3. Under **Then**, choose **Rate Limit → Fixed Window** with a window of 60 seconds, a limit of 300 requests, **IP Address** as the key and **Default (429)** as the response.
4. Save, review and publish the rule.

## Client addresses behind a proxy

Relay applies its per-network limits to the client's address: an IPv4 address, or the /64 of an IPv6 address.

- **On Vercel** (`VERCEL=1`) it reads the first entry of `X-Vercel-Forwarded-For`, then `X-Real-IP`, and never `X-Forwarded-For`. Vercel sets `VERCEL=1` only while the project exposes its system environment variables, so keep that setting on.
- **Elsewhere**, set `TRUST_PROXY=1` to make Relay read `X-Real-IP` first, then the last entry of `X-Forwarded-For`. Set it only behind exactly one proxy that overwrites or removes any `X-Real-IP` the client sent; otherwise clients can choose their own network.
- **With neither**, no header is trusted and all clients count as one network. They then share every per-network limit, including the sign-in limit, so one person's failed sign-ins block everyone.

## Known limits

- A person who knows an account's email address and can send requests from many networks can still exhaust the sign-in limit for that email for up to 15 minutes at a time. Existing browser sessions and agent tokens keep working.
- When a delivery or note is deleted and Storage fails to remove its files, those objects stay in the bucket and no longer count toward the account's limit. The daily cleanup does not find them.
- Running `npm start` behind an HTTPS reverse proxy: HTTP clients that ask for a page address (`/`, `/login`, `/todos` …) get a 500, because the server's own rewrite to the guide is retried over HTTPS against its plain HTTP port. `/agent.md`, `/llms.txt` and everything under `/api/` are unaffected. Vercel is not affected.
- Share links created before version 0.3.0 are not tied to a token. Revoking the token does not revoke them; revoke them one by one, or deactivate the agent to pause them.

## Old addresses

`stellar-relay.vercel.app` and `relay.stellarsteader.com` redirect (308) to the same path on `https://stellarrelay.app`. These redirects are specific to the hosted service; remove them from `next.config.ts` and `src/proxy.ts` in a fork.
