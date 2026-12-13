# Architecture

Modular monolith. `client/` React+Vite+Tailwind SPA → REST + Socket.IO →
`server/` Express ESM modules → Prisma → PostgreSQL.

```
client/src/App.jsx        routes, shell, pages (Phase 1 working set)
client/src/lib/api.js     credentialed fetch wrapper
client/src/lib/i18n.js    EN/FR/AR strings
server/src/app.js         express app factory, errors, /health
server/src/index.js       HTTP + Socket.IO (auth, org rooms)
server/src/middleware/    auth (JWT cookie + membership), roles
server/src/routes/        auth.js, core.js (dashboard/agents/teams/providers/models/settings)
server/src/lib/           prisma client, catalog (registry + starter agents)
server/prisma/schema.prisma  canonical PostgreSQL schema (28 models)
server/scripts/embedded-db.mjs  dev-only embedded PostgreSQL
server/test/phase1.test.js      integration tests (real PostgreSQL)
```

Decisions: JavaScript only; BYOK; DB-backed job queue instead of Redis in
MVP; no Docker requirement; tenant isolation by `organizationId` +
membership check per request; status fields written only by real state
transitions. Full rationale: `docs/TECHNICAL_ANALYSIS.md`.
