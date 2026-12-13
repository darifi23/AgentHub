# AgentHub — Deployment Readiness (Phase 9, no deploy performed)

Nothing here has been deployed. This document is the exact plan Waha
approves step by step later. No payment card is required for the
recommended path.

## Recommended free / no-card shape

The client calls **relative** `/api/...` and same-origin Socket.IO, so
the simplest correct topology is **one origin**:

| Piece | Free option | Notes |
|---|---|---|
| Server + client (one service) | **Render** free web service, or **Koyeb** free, or any small VPS | Build client, run server with `SERVE_CLIENT=true`; Express serves `client/dist` + API + Socket.IO same-origin |
| PostgreSQL | **Neon** free tier or **Supabase** free tier | Real PostgreSQL; use the pooled connection string if offered |
| Alternative client-only host | Vercel / Cloudflare Pages / Netlify free | Only with a rewrite/proxy of `/api` **and** `/socket.io` to the server; Vercel rewrites do not proxy WebSockets reliably, so same-origin single service is preferred |

Free-tier caveats (honest): Render free services **sleep when idle**
(first request ~30–60s cold start) and the **in-process workflow
scheduler only fires while the server is awake/running** — scheduled
workflows can be delayed or missed on a sleeping free tier. The DB
claim still prevents double-fire. For reliable schedules, use an
always-on instance (paid tier or a VPS) later.

Uploads: document files live on local disk (`UPLOAD_DIR`). Free hosts
have **ephemeral filesystems** — uploaded files are lost on redeploy/
restart (extracted chunks in PostgreSQL survive; reprocess/re-upload
would be needed for the original file). Before real users, move
uploads to object storage (e.g. Cloudflare R2 / Supabase Storage free
tiers) — not implemented yet, tracked in `docs/QA_REPORT.md`.

## Environment variables (server)

| Variable | Required | Value |
|---|---|---|
| `NODE_ENV` | yes | `production` (enables strict secret checks) |
| `DATABASE_URL` | yes | PostgreSQL URL from Neon/Supabase |
| `JWT_SECRET` | yes | Random ≥32 chars: `openssl rand -base64 48`. **Server refuses to start in production without it** (Phase 9) |
| `ENCRYPTION_KEY` | yes | 32-byte base64/hex: `openssl rand -base64 32`. ⚠️ **Keep it secret and stable forever**: changing/losing it makes every stored BYOK provider key, MCP auth header and webhook HMAC secret undecryptable. Back it up in a password manager, never in git/chat |
| `PORT` | host sets | Listening port |
| `CLIENT_ORIGIN` | yes | Exact client origin(s), comma-separated, e.g. `https://agenthub.example.com` (CORS + CSRF origin check) |
| `COOKIE_SECURE` | yes (https) | `true` |
| `COOKIE_SAMESITE` | split-origin only | `none` if client/API are different sites (forces Secure); default `lax` same-origin |
| `SERVE_CLIENT` | single-service | `true` to serve `client/dist` from Express |
| `TRUST_PROXY` | behind proxy | `1` on Render/Railway/etc. so rate limiting sees real client IPs |
| `UPLOAD_DIR` | optional | Document storage dir (default `server/uploads`) |
| `MCP_ALLOW_LOCALHOST` | never in prod | Leave unset/`false` (SSRF guard) |
| `ALLOW_MANUAL_PLAN_CHANGE` | never in prod | Leave unset: manual FREE→TEAM self-upgrade is disabled in production (Phase 9); enable only for a deliberate trial grant |
| `MAX_ORGS_PER_USER` | optional | Membership cap per user (default 10) |
| `WORKFLOW_SCHEDULER_INTERVAL_MS` | optional | Scheduler tick (default 30000) |
| `EMBEDDING_MODEL_*` | optional | Override embedding model per provider |

User provider API keys are **never** env vars — each org connects its
own key in the AI Models UI (BYOK, AES-256-GCM encrypted at rest).

## Database: migrations vs db push

Local dev and tests use `prisma db push`. For production, switch to
real migrations before first deploy so schema changes are versioned
and reversible:

```bash
cd server
npx prisma migrate dev --name init   # once, locally, creates prisma/migrations
# production deploy step:
npx prisma migrate deploy
npx prisma generate
```

Do **not** run `db push` against a production database with real
users (it can drop data on destructive changes without a migration
record). Backups: enable the provider's automated backups (Neon/
Supabase) and test a restore before launch; also back up
`ENCRYPTION_KEY` separately — a DB restore without it cannot decrypt
stored provider keys.

## Exact steps Waha would approve later (in order)

1. **Push to GitHub** (separate approval): create repo, verify
   `.gitignore` excludes `.env`, `uploads/`, `node_modules`, `.pgdata`.
2. Create free Neon (or Supabase) PostgreSQL; copy `DATABASE_URL`
   into the host's secret settings himself (never chat).
3. Generate `JWT_SECRET` + `ENCRYPTION_KEY`; store in host secrets +
   password manager.
4. Create the Render/Koyeb web service from the repo:
   build `npm --prefix client install && npm --prefix client run build && npm --prefix server install && cd server && npx prisma generate && npx prisma migrate deploy`,
   start `node server/src/index.js`, env per table above
   (`SERVE_CLIENT=true`, `TRUST_PROXY=1`, `COOKIE_SECURE=true`).
5. Smoke on the live URL: `/health` phase 9, register, dashboard,
   transform workflow run, invite link, then connect his own free
   OpenRouter/Gemini key in AI Models and run one real agent chat +
   one autonomous objective (closes the live-provider criterion).
6. Phone check on the live URL (Team Room, workflow editor, RTL).
7. Only then consider: custom domain, always-on instance for the
   scheduler, object storage for uploads, Stripe billing
   (`docs/BILLING.md`), email provider for invites/password reset.

## Known production gaps (documented, not hidden)

- No password-reset flow (needs an email provider).
- Invite links are shared manually (no email provider).
- Web search tool is honestly NOT_CONNECTED (no search API key).
- Scheduler is in-process (see sleep caveat above).
- Uploads on local disk (see ephemeral caveat above).
- `npm audit` could not run in the build VM (registry policy 403);
  re-run it on a normal network before launch. The known-vulnerable
  `xlsx@0.18.5` was already replaced with SheetJS CDN `0.20.3` in
  Phase 9.
