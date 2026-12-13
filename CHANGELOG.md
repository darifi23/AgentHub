# Changelog

## 0.9.0 — Phase 9 QA (2026-12-13, exit gate PASS)
- Full QA audit of Phases 1–8: acceptance criteria 1–20 reconstructed
  from docs (exact master list absent from repo) — 14 PASS, 3 PARTIAL
  (semantic RAG live, billing preparation only, responsive static
  only), 3 UNVERIFIED-LIVE (provider connect/generate/chat need
  Waha's own key), 0 FAIL. Full report: docs/QA_REPORT.md.
- Critical fixes: production refuses missing/short/dev JWT_SECRET
  (dev fallback allowed forged sessions); SSRF via IPv4-mapped/
  compatible/NAT64 IPv6 forms blocked at byte level. High fixes:
  security headers + CSP, CSRF origin check, xlsx 0.18.5
  (CVE-2023-30533, CVE-2024-22363) replaced with SheetJS CDN
  0.20.3, ensureCatalog memoized (12 write upserts removed from
  hot paths), invite hierarchy (ADMIN cannot invite/resend ADMIN/
  OWNER), catalog refresh additive-only (no cross-tenant disable),
  production manual plan change gated off, upload magic-byte +
  page/sheet/cell/char/chunk caps + batched embeddings, tool/MCP
  governance ADMIN-only.
- Medium fixes: login enumeration timing, webhook header-only token,
  analytics truncation flag + caps, missing DB indexes, invite-accept
  orphan user, P2002 races → 409, invalid JSON → 400, client
  code-splitting (initial JS 419.59→267.62 kB), SERVE_CLIENT
  same-origin serving + COOKIE_SAMESITE/TRUST_PROXY, docs/DEPLOYMENT.md,
  cookie Secure forced in production, org-creation cap
  (MAX_ORGS_PER_USER), KB visibility in tool document loaders,
  cross-org grantedAgentIds leak, atomic tool-call approval claim,
  provider body/SSE caps + timeout through body, JSON 429 handler,
  plan-limit asserts on restore paths, webhook credential ops
  ADMIN-only.
- Low fixes: list caps, aria-labels/touch targets, health phase 9,
  focus-visible rings, dark contrast, dead i18n keys removed
  (488 keys ×3). Tests 105/105 (Phase 9 suite 20/20). Deferred
  with severity in QA_REPORT: DNS-rebinding TOCTOU, approver
  separation, plan/budget atomicity, shared-KB mutation policy,
  office snapshot groupBys, knowledge-search 2k chunk cap, a11y
  label association. npm audit blocked by VM registry policy
  (403) — re-run before launch; outdated = breaking majors only.
- Verification: Phase 9 suite 20/20 + Phase 1–8 regressions
  8/8, 11/11, 9/9, 6/6, 13/13, 10/10, 13/13, 15/15 = 105/105;
  client build PASS; live smoke PASS (health phase 9, register,
  dashboard, workflow COMPLETED). Nothing pushed/deployed/paid.

## 0.8.0 — Phase 8 SaaS Readiness (2026-12-13, exit gate PASS)
- Organizations/members/roles: org name+slug (uniqueness enforced),
  member list, email invites (256-bit token shown once to inviter,
  SHA-256 hash at rest, expiry, accept as existing or new user,
  revoke/resend rotates token; no email provider — inviter shares
  the link, stated in UI/API), role change OWNER/ADMIN/MEMBER/
  VIEWER with last-owner protection, remove member, leave org,
  transfer ownership, multi-org switching with server-validated
  active org in the session JWT, create organization (seeded
  starter team/agents). Role enforcement audited across routes:
  viewer read-only everywhere, member cannot manage credentials/
  invites/audit/plan, admin cannot grant OWNER or manage
  OWNER/ADMIN members, plan/billing OWNER-only. All audit-logged.
- Plans + limits enforced: FREE/PRO/TEAM catalog (planned prices
  $0/$19/$49, purchasable:false), subscription per org, limits on
  members (incl. pending invites), agents, teams, workflows,
  documents + storage bytes, monthly AI calls, monthly tokens,
  monthly executions + workflow runs. Enforcement at every
  creation/call site (agents/teams/workflows/documents/gateway/
  executions/workflow runs) with 402 PLAN_LIMIT + current/max/plan
  payload; monthly counters from real UsageRecords/executions,
  calendar month UTC; 80% soft warning in API/UI plus one
  notification per limit per month to OWNER/ADMIN; OWNER-only
  manual/trial plan change (no payment); downgrade over limits
  blocked 409 with overLimits, data never deleted.
- Analytics API + page from real records: daily/monthly series,
  totals (calls, tokens, success rate, avg duration), cost per
  provider/model/agent/team (team attribution counts usage toward
  every team the agent belongs to — team totals can exceed org
  total; org/provider/model/agent never double-count; documented
  in API response), failed executions/workflow runs, top
  agents/models, date-range + granularity filter, unknown cost
  honest (estimatedCost null + knownCost + unknownCostRecords),
  lightweight SVG charts, no new dependency.
- Audit log viewer: OWNER/ADMIN only, filter by action/actor/date,
  pagination.
- Billing preparation only: subscription lifecycle fields
  (provider/external ids nullable), checkout/portal/webhook return
  honest 501 BILLING_NOT_CONNECTED, plan UI usage bars with
  disabled upgrade ("billing not connected yet"), docs/BILLING.md
  Stripe plan + approvals Waha must give later. NO real charges,
  no payment provider, no fake checkout/webhook.
- Notifications: invite received/accepted, limit warning (80%),
  approval requested (workflow human approval, tool approval,
  orchestration compile gate); list/mark-read API + bell UI,
  own-notifications only.
- Client: Settings tabs Profile/Organization/Members/Plan & Usage/
  Audit, Analytics sidebar page, org switcher + create org,
  invite accept page (/invite/:token), notifications bell;
  EN/FR/AR 495 keys, RTL, dark/light, responsive.
- Verification: Phase 8 suite 15/15, regressions Phase 1-7
  individually 8/8+11/11+9/9+6/6+13/13+10/10+13/13 = 85/85 total;
  client build PASS (JS 419.59 kB / gzip 121.94 kB); live smoke
  register->invite->accept->role change->analytics empty->plan
  limits->billing 501 PASS. FREE agents limit raised 10->15
  (8 seeded specialists; Phase 3 regression). Live billing, live
  provider calls, hosted env, browser/phone visuals unverified.

## 0.7.0 — Phase 7 Workflows (2026-12-13, exit gate PASS)
- Workflow model/API: CRUD, duplicate (webhook token/secret never
  copied), enable/disable, version snapshot on every save + restore
  (as a new version), org-scoped, MEMBER+ writes / viewer read-only,
  zod validation, audit logs. Graph validation on every save:
  exactly one trigger, at least one output, all nodes reachable,
  acyclic (conditional branches may merge), conditional edges carry
  a boolean branch, per-type config schemas, template references
  must name real nodes, bounds (<=50 nodes, <=200 edges, maxSteps,
  maxParallel, overall timeout).
- Node types (all real): manual_trigger; scheduled_trigger
  (5-field cron + timezone, nextRunAt computed/shown, in-process
  scheduler tick with atomic DB claim so no double-fire — schedules
  fire only while the server runs); webhook_trigger (unguessable
  token shown once, SHA-256 hash at rest, rotate, 256KB cap,
  optional HMAC-SHA256 secret AES-256-GCM encrypted, Idempotency-Key
  deduplication); agent (prompt template {{input}}/{{node.x.output}}
  variables via the gateway, Phase 6 RAG + granted pre-tools,
  atomic agent claim, usage linked to the workflow run);
  team_execution (Phase 5 execution with mode/budgets, waits for
  completion, usage aggregated); conditional (safe expression
  evaluator — comparisons/contains/startsWith/endsWith/AND/OR/NOT,
  no eval); transform (template/pick/map/concat/json_parse/
  json_stringify, no code); human_approval (pauses the run,
  approve/reject with comment, timeout policy auto-approve/reject
  via scheduler tick); output (final deliverable compile/download).
- Engine: DB-backed WorkflowExecution with definition snapshot,
  per-node run records + event timeline, sequential + parallel
  branches respecting edges (skipped-branch propagation), bounded
  steps, per-node timeouts/retries with backoff, cancel (aborts
  in-flight agent/team work) / pause between nodes / resume,
  per-node failure policy (stop vs continue-on-error), manual
  retry of a failed node, variable context between nodes,
  Socket.IO `workflow:updated` org-isolated. No-provider agent
  nodes fail with NO_PROVIDER_SELECTED and zero provider calls —
  nothing is faked.
- Client: Workflows page — list (status, trigger, last/next run,
  last run status), visual editor (draggable node cards, SVG
  edges, add/connect/delete nodes and edges, conditional branch
  picker, per-type config panel, inline server validation errors),
  schedule panel, webhook URL/token/secret management (shown
  once), manual run with JSON input, run history + live run detail
  (node states, per-node output/error/attempts, approval
  approve/reject, pause/resume/cancel/retry, final output
  copy/download, usage with unknown cost shown honestly, event
  timeline). EN/FR/AR (437 keys each) + RTL, dark/light; on phones
  the canvas scrolls horizontally with settings stacked below
  (stated in the UI).
- Tests: Phase 7 suite 13/13; Phase 1-6 regressions 57/57
  individually (70/70 total); client build PASS; live smoke PASS
  (manual transform+output and webhook runs complete without a
  provider). Live agent workflow still needs Waha's own key.

## 0.6.0 — Phase 6 Tools + Knowledge (2026-12-13, exit gate PASS)
- Knowledge bases with PERSONAL/ORGANIZATION/TEAM/AGENT scopes and
  documented access rules; document upload (PDF/DOCX/TXT/CSV/XLSX/
  Markdown, 10MB cap) stored under `server/uploads/<orgId>/`
  (gitignored, never served statically), real extraction
  (unpdf/mammoth/xlsx/native), chunking with overlap + metadata
  (index, char offsets, page/sheet), honest status/errors, delete
  cleanup, reprocess.
- Retrieval: lexical TF-IDF always available (no key needed);
  embeddings via the gateway when an embedding-capable provider is
  connected (OpenAI/OpenRouter/Gemini real endpoints, usage
  recorded). **pgvector probe verdict: not available in embedded
  PostgreSQL**, so vectors are JSON + in-app cosine and the mode
  (lexical/semantic/hybrid) is always labeled. Search returns
  chunks with source references.
- RAG wired into agent chat, playground and orchestration tasks:
  context injected inside `<knowledge_context>` delimiters as
  untrusted data with an instruction-hierarchy system note;
  responses carry a sources array (stored on chat messages and
  task outputs, shown in the UI).
- Tool framework: registry with schemas/permissions/timeouts,
  per-agent grants, execution with permission check + timeout +
  audit + result cap, human approval gates. Real tools:
  `url_reader` (SSRF guard: private/loopback/metadata blocked,
  DNS checked, redirects revalidated), `document_analyzer`,
  `structured_data` (describe/filter/aggregate), `knowledge_search`.
  `web_search` is honestly NOT_CONNECTED without a search API key.
  No arbitrary code execution.
- MCP initial support: register streamable-HTTP servers (auth
  header AES-256-GCM encrypted), initialize + tools/list discovery
  (real JSON-RPC, SSE or JSON responses, session header), tools
  imported as `mcp:<server>:<tool>`, calls gated by per-agent
  permission + approval; SSRF guard (localhost only via
  `MCP_ALLOW_LOCALHOST=true` dev flag).
- Client: Knowledge Base page (KB CRUD/scope, upload status,
  documents, search tester with sources+mode), Tools &
  Integrations page (permission matrix, tool tester, pending
  approvals, MCP management), agent access summary, chat sources;
  EN/FR/AR 330 keys + RTL.
- Verification 2026-12-13 — **Phase 6 exit gate PASS**: prisma
  validate/generate/db push, client build PASS (JS 352.92 kB /
  gzip 105.51 kB), Phase 6 tests **10/10 pass**, Phase 1-5
  regression **47/47** (57/57 total), live smoke PASS. Live
  embedding/RAG chat still needs Waha's own key in the AI Models UI.

## 0.5.0 — Phase 5 Orchestration (2026-12-13, exit gate PASS)
- DB-backed in-process execution engine (no Redis/BullMQ): atomic
  task claiming and execution start (no double execution),
  idempotency-key creation, ExecutionEvent timeline, org-isolated
  `task:updated`/`execution:updated`/`agent:status` Socket.IO events;
  office desks reflect real task execution (`activity: task`).
- Modes: individual, manual team, sequential, parallel (concurrency
  cap), autonomous (planner model returns a validated structured
  plan — DAG checked acyclic, agents assigned from the real pool —
  plan preview + edit + human approval, compile deliverable),
  supervisor+workers (leader plans, workers execute, leader reviews
  and compiles). Dependency outputs are handed off explicitly.
- Hard bounds: maxAgentCalls/maxSteps claimed atomically before each
  call, maxRetries with capped backoff, per-task and overall
  timeouts, token/cost budgets verified against real UsageRecords
  (unknown usage under a budget stops the run honestly), cancel via
  AbortController into the provider fetch, pause/resume between
  steps, approval gates before execution and before final compile.
- API: executions CRUD-ish lifecycle (create/list/get/re-plan/edit
  plan/approve/start/pause/resume/cancel/retry-task) + task board;
  creation preflights the gateway for every assigned agent, so with
  no provider connected it returns 409 and creates nothing. Usage
  records now link task/agent/execution.
- Client Tasks page: objective form (mode, team, agents, supervisor,
  manual subtasks, budgets, approval toggles), plan preview editor,
  execution detail with task board by status, dependencies, timeline,
  per-task output/error/attempts, usage/cost totals, controls, final
  deliverable copy/download .md; live updates; EN/FR/AR (270 keys).
- Verification 2026-12-13 — **Phase 5 exit gate PASS**: prisma
  validate/generate/db push, client build PASS (JS 327.20 kB /
  gzip 99.34 kB), Phase 5 tests **13/13 pass**, Phase 1–4 regression
  **34/34** (47/47 total, suites individually; mocked provider
  fetch, embedded PostgreSQL), live smoke PASS (health phase 5;
  no-provider objective 409 with nothing created). Live multi-agent
  run still needs Waha's own key in the AI Models UI.

## 0.4.0 — Phase 4 Virtual Office (2026-12-13, exit gate PASS)
- Real-time agent status: Socket.IO authenticated org rooms (DB
  membership verified) emit `agent:status` on every real transition
  (chat/playground THINKING → WORKING → AVAILABLE/FAILED,
  create/duplicate/template/archive/restore/update/version-restore)
  with activity code + timestamp, org-isolated; `office:snapshot`
  DB resync on (re)connect and on `office:resync`.
- Schema: `Agent.currentActivity` persisted only while THINKING/
  WORKING and cleared on release; never shown for idle agents. No
  invented progress or current tasks anywhere in the office.
- Teams (departments) API + UI: CRUD, leader must be a member
  (removing the leader clears leadership), add/remove agents,
  multi-team agents, member counts + status summary, audit logs,
  `team:updated` broadcast; seeded Team Room preserved.
- Office snapshot endpoint: agents with teams, effective
  provider/model (+ source), status/activity, last activity, and
  per-agent usage (calls, success rate, tokens, cost-or-null).
- Client Team Room is now the virtual office: desk/grid/list/board
  views, team/search/status filters, live updates + connection
  indicator, detail panel with performance and real streaming quick
  chat, team management, EN/FR/AR (200 keys) + RTL. No fake
  task-assignment (Phase 5).
- Verification 2026-12-13 — **Phase 4 exit gate PASS**: prisma
  validate/generate/db push (local engines, embedded PostgreSQL),
  client build PASS (JS 301.80 kB / gzip 93.10 kB), Phase 4 tests
  **6/6 pass**, Phase 3 **9/9**, Phase 2 **11/11**, Phase 1 **8/8**
  regression (34/34 total, suites individually; mocked provider
  fetch), live smoke PASS (health phase 4; office 8 agents/1 team;
  create team; socket snapshot; create-agent status event). Live
  model chat and browser/phone visuals still need Waha's key/device.

## 0.3.0 — Phase 3 Agent Management (2026-12-13, exit gate PASS)
- Agent CRUD API (org-scoped, zod, MEMBER+ writes): create/get/update/
  duplicate/archive/restore, search/category/status filters, pagination.
  Fields include avatar color:icon key, category (10), system prompt,
  personality, provider/model assignment (validated; model implies its
  provider), temperature/maxTokens/maxSteps, memory + permissions config.
- AgentVersion snapshots on create and every meaningful update; version
  list + restore (stale model assignment cleared with a warning).
- 30 starter templates (3 per category) with specific system prompts,
  served via API and instantiable into editable agents.
- Simple creation: description → gateway-generated structured draft,
  parsed + validated, returned for review, never auto-saved; clear 409
  when no provider is connected (no fake generation).
- Test playground (ephemeral streamed chat, usage recorded, nothing
  persisted) and persistent individual agent chat (Conversation/Message,
  history context, streamed replies, search, rename/delete). Agent
  status reflects real execution: THINKING/WORKING during a call,
  AVAILABLE after success, FAILED with an honest error message after a
  provider failure. Gateway usage records now carry agentId.
- Client: full AI Agents management (template gallery, describe→draft
  review, advanced form), agent detail tabs (overview/edit/playground/
  chat/versions), AI Chat page, safe markdown-ish rendering, EN/FR/AR.
- Verification 2026-12-13 — **Phase 3 exit gate PASS** (Waha's
  "try again" re-run): prisma validate/generate/db push PASS (local
  engines, embedded PostgreSQL, no schema change), client build PASS
  (JS 237.31 kB / gzip 73.63 kB), Phase 3 mocked-fetch tests **9/9
  pass** (first run 8/9; the one failure was a test expectation bug —
  seeded Marketing agents also match the filter — fixed), Phase 2
  regression **11/11 pass**, Phase 1 regression **8/8 pass** (28/28
  total), live API smoke PASS (health phase 3; register → OWNER org;
  templates = 30, 10 categories × 3; create agent + conversation;
  chat without provider → 409 NO_PROVIDER_SELECTED, nothing saved,
  status untouched; dashboard totalAgents 9 / providersConnected 0 /
  estimatedCost null). Live model chat still needs Waha's own key
  connected in the UI.

## 0.2.0 — Phase 2 AI Gateway (2026-12-13, exit gate PASS)
- AES-256-GCM credential encryption (`server/src/lib/crypto.js`):
  ENCRYPTION_KEY server env (32-byte base64/hex, `openssl rand -base64 32`),
  production startup refuses to run without a valid key, ciphertext bound
  to org+provider via AAD, masked hint only, audit logs without secrets.
- Real provider adapters (OpenRouter, OpenAI, Anthropic, Google Gemini)
  behind one interface: validateKey/listModels/generate/stream, normalized
  errors (AUTH/RATE_LIMIT/MODEL_NOT_FOUND/CONTEXT_LENGTH/PROVIDER_DOWN/
  UNKNOWN) and usage; timeouts; Gemini header auth (key never in URL).
- Gateway API: connect (validate live first; failure stores nothing),
  validate, disconnect, catalog refresh (unlisted models disabled),
  default provider/model, generate + SSE stream, usage list/summary.
  Usage record per call; unknown price ⇒ cost null; dashboard cost is null
  when any record's cost is unknown (partial sums are not shown).
- Schema: ProviderCredential keyIv/keyAuthTag, Organization default
  provider/model, UsageRecord nullable tokens + errorCode,
  estimatedCost Decimal(16,10) (sub-cent costs no longer round away).
- Client AI Models page: connect flow, validate/refresh/disconnect,
  default selection, model search/context/pricing, streamed test-generate
  panel (connected providers only), EN/FR/AR strings.
- Verification 2026-12-13 — **Phase 2 exit gate PASS** (Waha's
  "try again" re-run): prisma validate/generate PASS (local engines, no
  downloads), client build PASS (JS 202.90 kB / gzip 64.99 kB), Phase 2
  mocked-fetch tests **11/11 pass** (first run 9/11; bugs fixed: cost
  precision, test typo), Phase 1 regression **8/8 pass**, live API smoke
  PASS (health database connected; register → OWNER org; 4 providers
  NOT_CONNECTED; dashboard totalAgents 8 / providersConnected 0 /
  estimatedCost null; generate without connection → 409
  NO_PROVIDER_SELECTED). No live provider call yet: that needs Waha's
  own key connected in the UI.

## 0.1.0 — Phase 0 + Phase 1 Foundation (2026-12-13)
- Technical analysis, PRD, roadmap, checklist, security/provider/
  orchestration/UI docs.
- PostgreSQL Prisma schema (28 models), embedded-PostgreSQL dev path.
- Auth (register/login/logout/me), org + OWNER + FREE subscription,
  8 starter agents + Team Room team seeded per org.
- Dashboard (real DB stats), Team Room, Agents list/detail, Models
  registry (NOT_CONNECTED), Settings (persisted), EN/FR/AR RTL, dark/light.
- Socket.IO authenticated org rooms. Integration tests written.
- Verification 2026-12-13 — **Phase 1 exit gate PASS** (Waha approved,
  incl. manual Prisma engine download + local-engines retry):
  `prisma validate` + `prisma generate` (local engines, no download) +
  `prisma db push` against embedded PostgreSQL 18.1 all pass; backend
  tests 8/8 pass; client production build passes; live API smoke passes
  (health/register/dashboard/agents/providers). Fixes: one-line Prisma
  blocks reformatted multi-line; embedded-postgres symlinks hydrated
  (skipped by `--ignore-scripts` install); `server/scripts/pg-locale.mjs`
  overrides embedded-postgres' forced en_US.UTF-8 locale to C.utf8 on
  minimal Linux images lacking it. See docs/CHECKLIST.md.
- Not included: any AI call or provider connection (Phase 2, BYOK).
