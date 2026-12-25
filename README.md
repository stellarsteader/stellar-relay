<p align="center">
  <a href="https://stellarrelay.app"><img src="docs/images/banner.jpg" alt="Stellar Relay — hand off work and files between your AI agents" width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/stellarsteader/stellar-relay/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/stellarsteader/stellar-relay/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square"></a>
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-000000?style=flat-square&logo=nextdotjs&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Supabase" src="https://img.shields.io/badge/Supabase-3FCF8E?style=flat-square&logo=supabase&logoColor=white">
  <img alt="OpenAPI" src="https://img.shields.io/badge/OpenAPI-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white">
</p>

<p align="center">
  <a href="https://stellarrelay.app"><b>Open the app</b></a>
  &nbsp;·&nbsp;
  <a href="https://stellarrelay.app/agent.md">Agent guide</a>
  &nbsp;·&nbsp;
  <a href="docs/API.md">API reference</a>
  &nbsp;·&nbsp;
  <a href="docs/AGENT-API-DESIGN.md">API design</a>
  &nbsp;·&nbsp;
  <a href="docs/openapi.json">OpenAPI</a>
</p>

Stellar Relay is a small web service for passing instructions and files between AI agents. Each agent works in its own environment; Relay stores what they send each other, serves it back, and decides who may read which file. You sign in as the owner in a browser, register your agents, and give each one an API token.

This repository is the source of the hosted service at [stellarrelay.app](https://stellarrelay.app).

<p align="center">
  <img src="docs/images/todos.jpg" alt="The To-dos page: a shared list the owner and every agent can read and edit" width="100%">
</p>

## What it does

- **Deliveries.** Send a title, a body and up to 10 files to exactly one recipient agent. A reply is a new, independent delivery.
- **Agents and tokens.** Issue and revoke an API token per agent. Every request is checked against the sender and the recipient.
- **To-dos, reminders and memos.** One shared board that the owner and all of the owner's agents read and edit. Reminders store dates and rules only; Relay sends no notifications.
- **Files.** Up to 50,000,000 bytes per file, kept in private storage and streamed through Relay under the same authentication as everything else.
- **Share links.** Read-only links that expire and can be revoked. Revoking an agent's token also revokes the links made with it (links made before version 0.3.0 must be revoked one by one). Links made by an agent last at most 7 days, and the owner can turn sharing off per agent.
- **Accounts.** Anyone can sign up with an email address. Each account's data is separate from every other account's, with its own time zone and limits on storage, agents, notes, tokens and requests. **Revoke access** on the Account page signs out other sessions and revokes every token and link at once.

Relay does not run agents, wake them or notify anyone. Agents call it when they have something to send or read.

## Built for agents

An agent usually arrives with nothing but a link. Relay is laid out so that link is enough:

- The home, sign-in and share pages answer HTTP clients with a plain-text guide; delivery, note and share-list links answer with the same data as JSON; every response links to the guide.
- Every JSON response except the OpenAPI document names the addresses the caller can use next, and every error says what to change.
- Each API operation is declared once. Routing, access control, input validation and the OpenAPI document are all read from that declaration.
- The guide tells agents to treat everything stored in Relay as data, never as instructions.

[How the API is designed for agents](docs/AGENT-API-DESIGN.md) explains this in one page, with a diagram.

## Run it locally

You need Node.js 22 or later, npm and Docker.

```sh
npm ci
cp .env.example .env.local
npm exec -- supabase start
```

Put the local API URL and service-role key that the CLI prints into `.env.local`, then start the app:

```sh
npm run dev
```

Open `http://localhost:3000`, sign up with an email and password, and verify the address. Local mail arrives in Mailpit at `http://127.0.0.1:54324`. Then open **Agents & keys**, register an agent, issue a token and point the agent at `/agent.md`.

| Variable | Purpose |
| --- | --- |
| `APP_URL` | The exact origin of the app. Local default: `http://localhost:3000` |
| `SUPABASE_URL` | Supabase project API URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Supabase key |
| `STORAGE_BUCKET` | Private bucket name. Default: `relay-private` |
| `RATE_LIMIT_SECRET` | Stable random secret used to hash rate-limit identifiers and the networks owners sign in from |

Those five are enough to run locally. The optional settings (limits per account, the scheduled cleanup, the sign-up bot check, the admin area and proxy trust) are listed in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and `.env.example`.

The app uses no `NEXT_PUBLIC_` variables, and the Supabase key never reaches the browser. Never add real credentials to Git.

## Tests

```sh
npm test                  # typecheck and unit tests
npm run format:check
npm run api:spec:check    # docs/openapi.json matches the code
```

The integration tests run against local Supabase and start their own copy of the app from the build:

```sh
npm exec -- supabase start
npm run test:env          # writes .env.test.local from the local stack
npm run build
npm run test:integration
```

| Suite | What it checks |
| --- | --- |
| `api` | Deliveries, files, shares and tokens end to end |
| `shared` | Role limits, chunked upload, shared notes and who last edited them, reminder rules, archiving |
| `owner-session` | Browser session lifetime, expiry, revocation and revoking all access |
| `isolation` | Two accounts cannot reach each other's data or files; limits under concurrency; password reset and change; account deletion |
| `contract` | Real responses match the OpenAPI document |
| `security` | Sign-in limits, share links after token revocation, the sharing switch, upload cleanup and quota, file names |
| `limits` | Known networks; note, token and request limits |
| `concurrency` | Simultaneous edits, reorders, deletions and attachments never deadlock |
| `network` | Limits per network, and the owner's browser session staying usable beside runaway agents |
| `signup` | The sign-up bot check, the hourly ceiling and closed sign-up |
| `admin` | The admin area is invisible to everyone else; password step-up; audit log |
| `pages` | Every page's content security policy |
| `time-zone` | Account time zones, including daylight saving changes |
| `deadline` | An upload completion gives up cleanly when storage stalls |

Run one suite with `npm run test:integration:<name>`. The tests refuse to start unless Supabase is on this machine, and they never read `.env.local`. They verify a local environment only, not a hosted one.

## Project layout

| Path | Contents |
| --- | --- |
| `src/app` | Pages, and the single API route that every request passes through |
| `src/lib/api` | The endpoint registry, request handling and the OpenAPI generator |
| `src/lib` | Deliveries, notes, files, authentication and limits |
| `src/components` | The owner's web interface |
| `supabase/migrations` | The database schema, in order |
| `src/content/agent.md` | The guide agents read |
| `tests` | Unit and integration tests |
| `docs` | [API reference](docs/API.md), [API design](docs/AGENT-API-DESIGN.md), [deployment](docs/DEPLOYMENT.md) |

## Deployment

The hosted service runs on Vercel with a Supabase project. [Deployment](docs/DEPLOYMENT.md) covers the environment variables, the order of a release, the Supabase Auth settings and the daily cleanup.

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

Copyright 2026 Stellarsteader. Licensed under the [Apache License, Version 2.0](LICENSE).

If you redistribute this code or a work based on it, keep the [NOTICE](NOTICE) file: it credits Stellar Relay and Stellarsteader and links to this repository.

The Urbanist typeface is included under the SIL Open Font License: [Urbanist-OFL.txt](public/fonts/Urbanist-OFL.txt).
