# AgentHub — Technical Analysis (Phase 0)

Date: 2026-12-13. Scope of this document: analysis first, then Phase 1 only.
No placeholder functionality, no fake integrations, no expensive infrastructure.

## 1. Current environment inspection (measured, not assumed)

| Item | Actual state on this VM |
|---|---|
| OS / arch | Ubuntu 24.04.5 LTS, x86_64, 4 vCPU, ~8 GB RAM, 144 GB free disk |
| Node / npm | v24.22.1 / 10.9.4 |
| Git / Python | 2.43.0 / 3.12.3 |
| Docker | **not installed** (no binary) |
| PostgreSQL | **not installed** (no `psql`, no server binaries) |
| Redis / Valkey | **not installed** |
| SQLite CLI | present (not used — see §4) |
| Process user | root — PostgreSQL refuses to run as root |
| Network | npm registry reachable via proxy; Prisma engine download stalled once during install (retried in smaller steps) |

Embedded PostgreSQL probe (run 2026-12-13 in `/tmp/pgtest` with the
`embedded-postgres` npm package, which downloads real PostgreSQL binaries):
- As root: fails by design ("Postgres does not support running as root").
- `createPostgresUser:true` as root: created the `postgres` user but initdb
  could not read the root-owned password file (permission denied).
- Running the same script **as the `postgres` user**: `initialise → start →
  createDatabase → stop` **succeeded** (`EMBEDDED_PG_OK`).

Conclusion: a real PostgreSQL can run locally without Docker, provided the
process runs as a normal (non-root) user — true on Waha's own machine and in
the test harness used here (test copy run as `postgres`). This keeps ONE
canonical PostgreSQL Prisma schema; no SQLite variant, no schema drift.

## 2. Feasibility of the proposed architecture

Feasible as a **modular monolith**: React+Vite SPA, Express API, Prisma +
PostgreSQL, Socket.IO for live status. All chosen pieces are mainstream
JavaScript, free, and already familiar from Waha's other projects (MERN-style).
The hard parts are not the stack; they are (a) orchestration correctness
(budgets, idempotency, no infinite loops), (b) credential security for BYOK,
and (c) honest cost/usage accounting. Those are phased, not Phase 1.

## 3. Technical risks + unnecessary complexity to cut/defer

| Risk / complexity | Decision |
|---|---|
| Redis + BullMQ before any execution exists | **Deferred.** MVP job runner = in-process worker polling a DB-backed queue (`Execution` rows claimed with `SELECT … FOR UPDATE SKIP LOCKED`). Add BullMQ only when throughput/multi-instance demands it. |
| Docker as a requirement | **Deferred.** Optional later; local dev = embedded PostgreSQL or any `DATABASE_URL`. |
| 13 sidebar pages on day one | **Cut.** Sidebar only lists pages that fully work. Future pages live in `docs/UI_PAGE_MAP.md` only. No placeholder pages, no dead buttons. |
| Vector DB / embeddings infra | **Deferred to Phase 6.** Start with pgvector in the same PostgreSQL; no separate service. |
| MCP servers, browser automation, code sandbox | **Deferred.** Tool framework first (Phase 6), sandbox is a security project of its own. |
| Multi-provider streaming differences | One adapter interface (§8); start with OpenRouter (one key, many models) then native providers. |
| Agent loops burning user money | Hard caps in the execution lifecycle (§9): max calls/steps/retries/time/token+cost budget, cancellation, approval gates. |
| Prompt injection via tools/documents | Treat all external content as untrusted data; tools are allow-listed per agent; sensitive actions need human approval. |
| Cost numbers being invented | `estimatedCost` is nullable; unknown stays `null` and UI shows "unknown". Prices refresh from provider catalogs in Phase 2. |
| Fake "working" indicators | Agent status is written only by real execution state transitions. Phase 1 agents are honestly `AVAILABLE` (idle). |
| Billing before product | Subscription row exists (FREE) for limits; payment provider is Phase 8 and needs Waha's approval + card decision. |
| TypeScript migration | Not introduced; JavaScript ESM throughout, zod for runtime validation. |

## 4. Finalized low-budget MVP architecture

- **Frontend:** React 18 + Vite + Tailwind CSS 3, React Router, EN/FR/AR with
  RTL, dark/light. (TanStack Query/Zustand deferred until data complexity
  needs them — Phase 1 uses a small fetch hook; adding them now is ceremony.)
- **Backend:** Node 24 + Express 4 (ESM), zod validation, bcryptjs, JWT in
  httpOnly cookie, express-rate-limit on auth, Socket.IO (authenticated,
  org rooms).
- **Database:** PostgreSQL via Prisma 6. Local: embedded PostgreSQL
  (`npm run db:dev`, dev-only) or any free PostgreSQL (Neon/Supabase free
  tier). Production target: same schema, managed PostgreSQL.
- **Jobs:** DB-backed in-process runner (Phase 5). No Redis in MVP.
- **AI:** BYOK only. User supplies provider keys in Phase 2; keys are
  AES-256-GCM encrypted at rest, decrypted only server-side at call time,
  never sent to the browser. No platform-paid keys, no card required.
- **Hosting path (free/no-card, documented not deployed):** frontend on
  Vercel free; API on a free/no-card Node host or Waha's existing Railway
  setup if he chooses; database on Neon/Supabase free PostgreSQL. Deployment
  requires Waha's separate approval.
- **Tenancy:** every business row carries `organizationId`; authorization
  middleware resolves membership per request; cross-org access returns 404.

## 5. Database ERD + Prisma schema

Canonical schema: `server/prisma/schema.prisma` (28 models, PostgreSQL,
UUID PKs, enums, JSONB via Prisma `Json`, `Decimal` for money, indexes on
org/status/createdAt paths, cascade rules per relation). Full ERD and table
notes: `docs/DATABASE.md`. Models: User, Organization, Membership,
AIProvider, AIModel, ProviderCredential, Agent, AgentVersion, Team,
TeamMember, Conversation, Message, Task, TaskDependency, Execution,
ExecutionEvent, Tool, AgentToolPermission, Workflow, WorkflowNode,
WorkflowExecution, KnowledgeBase, Document, DocumentChunk, UsageRecord,
Notification, AuditLog, Subscription.

## 6. Frontend page structure + design system

Implemented in Phase 1 (only working routes in the sidebar):
`/login`, `/register`, `/` Dashboard, `/team-room`, `/agents`,
`/agents/:id`, `/models`, `/settings`. Everything else in the master prompt
(Teams builder, Chat, Tasks, Workflows, Knowledge, Tools, Marketplace,
Analytics) is mapped in `docs/UI_PAGE_MAP.md` and arrives with its phase —
not as placeholder pages.

Design system: Tailwind tokens (brand indigo/violet, slate surfaces),
`.card/.btn/.btn-ghost/.input/.label/.badge` component classes in
`client/src/index.css`, dark/light via `class` strategy, EN/FR/AR strings in
`client/src/lib/i18n.js`, `dir=rtl` for Arabic, responsive sidebar
(collapses to a top bar + toggle on mobile).

## 7. Backend modules + REST API contracts

Modules now: `auth`, `core` (dashboard/agents/teams/providers/models/
profile/organization), `middleware/auth`, `lib/prisma`, `lib/catalog`
(starter registry + starter agents). Future modules map 1:1 to route groups
in `docs/API.md`. Contract: JSON, `{error:{code,message,details?}}` on
failure, zod-validated inputs, cookie auth, org-scoped queries everywhere.
Implemented endpoints are listed in `docs/API.md` with exact shapes;
planned endpoints are marked by phase and do not exist yet.

## 8. AI provider adapter architecture (Phase 2 design)

One interface per provider, server-side only:

```js
// adapter = { slug, validateKey(key), listModels(key),
//   generate({key, model, messages, tools, temperature, maxTokens}),
//   stream({...}) -> async iterator of {delta, usage?} }
// normalized result: { text, toolCalls?, usage:{inputTokens,outputTokens}|null,
//   finishReason, rawProviderError? }
```

Rules: errors normalized to `AUTH | RATE_LIMIT | MODEL_NOT_FOUND |
CONTEXT_LENGTH | PROVIDER_DOWN | UNKNOWN`; usage recorded per call into
`UsageRecord` (cost computed only when model pricing is known, else null);
capabilities come from the model registry, never assumed; OpenRouter first
(one BYOK key unlocks many models), then OpenAI, Anthropic, Gemini native
adapters; DeepSeek/Mistral/Groq/Together/HuggingFace/Ollama/xAI are
adapter-shaped additions later. Detail: `docs/PROVIDER_STRATEGY.md`.

## 9. Multi-agent execution lifecycle (Phase 5 design)

Objective → plan (structured subtasks + dependencies) → budget check →
claim executions from DB queue (idempotency key per execution) → run agents
(sequential respects dependencies; parallel runs independent branches) →
pass outputs explicitly between steps → supervisor review → compile final
deliverable → human approval where configured. Every transition writes an
`ExecutionEvent` and updates `Agent.status` + Socket.IO org room. Hard
stops: max agent calls, max steps, max retries, wall-clock timeout, token
and cost budgets, cancellation flag checked between steps. No agent may
spawn unbounded sub-agents. Detail: `docs/ORCHESTRATION.md`.

## 10. Implementation checklist

`docs/CHECKLIST.md` — phase gates; a phase is done only when its tests pass
and its report is delivered. Phase 1 gate is defined there and was executed
for this delivery.

## What Phase 1 deliberately does NOT do

No AI calls, no provider connection, no chat, no tasks execution, no
workflows, no knowledge base, no billing. Providers show honest
`NOT_CONNECTED`. Those need Phase 2+ and, for real AI responses, Waha's own
BYOK key (e.g. a free-tier OpenRouter/Gemini key) — never a platform key.
