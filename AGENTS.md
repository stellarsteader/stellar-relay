# Project instructions

- Preserve the agreed v1: independent deliveries, exactly one recipient, no reply threads or parent relationships, no agent runner or notification system.
- Never include real credentials in tracked files, output, or browser bundles.
- Use real PostgreSQL and private Storage. Integration tests run against local Supabase only (`npm run test:integration`); clearly distinguish that from hosted verification.
- Each API operation is declared once with `endpoint({...})` in `src/lib/api/handlers/`. Add or change operations there, then run `npm run api:spec`.
- Before finishing: `npm test`, `npm run format:check`, `npm run api:spec:check`.
- If `AGENTS.local.md` exists, read it and follow it too.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
