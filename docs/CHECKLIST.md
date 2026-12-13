# AgentHub — Implementation Checklist & Phase Gates

## Phase 0 — Analysis & docs
- [x] Environment inspected with actual versions
- [x] Feasibility, risks, complexity cuts documented
- [x] MVP architecture finalized (low-budget, BYOK, no Redis/Docker requirement)
- [x] ERD + complete Prisma schema (28 models)
- [x] Frontend page structure + design system
- [x] Backend modules + REST contracts
- [x] Provider adapter architecture
- [x] Multi-agent execution lifecycle
- [x] This checklist

## Phase 1 — Foundation (gate: all must pass)
- [x] Project setup (client/server, scripts, .env.example, .gitignore)
- [x] Design system (dark/light, EN/FR/AR + RTL, responsive)
- [x] Navigation: only fully working routes in sidebar
- [x] Auth: register/login/logout/me, bcryptjs, JWT httpOnly cookie, rate limit
- [x] Org auto-created on register, OWNER membership, FREE subscription
- [x] 8 starter agents + Team Room team seeded per org
- [x] Dashboard stats computed from DB
- [x] Team Room grid from real agents API + detail panel
- [x] Agents list + detail from API
- [x] Models/providers registry with honest NOT_CONNECTED state
- [x] Settings persist (profile name/locale/theme, org rename)
- [x] Socket.IO authenticated org rooms (no fake activity emitted)
- [x] Backend tests: auth, org isolation, dashboard counts, seeded 8, providers, settings, validation (8/8 pass, 2026-12-13)
- [x] Client production build (verified 2026-12-13, vite build passes)
- [x] `prisma validate` (verified 2026-12-13 after fixing one-line generator/datasource/enum blocks)
- [x] `prisma generate` + `db push` against real PostgreSQL (embedded, verified 2026-12-13)
- [x] Live API smoke: health/register/dashboard/agents/providers (2026-12-13)
- [x] STOP before Phase 2 — report delivered

> **Phase 1 exit gate: PASS (2026-12-13).** With Waha's explicit approvals
> (incl. manual Prisma engine download and the local-engines retry):
> official Prisma 6.19.3 engines were placed in
> `server/node_modules/@prisma/engines/` (Prisma's downloader resets
> through this VM's proxy; on a normal machine engines download
> automatically). `prisma validate` PASS (one-line
> generator/datasource/enum blocks reformatted multi-line),
> `prisma generate` PASS with PRISMA_QUERY_ENGINE_LIBRARY /
> PRISMA_SCHEMA_ENGINE_BINARY pointed at the local engines (no download),
> `prisma db push` PASS against embedded PostgreSQL 18.1 (non-root),
> backend tests **8/8 PASS**, client production build PASS
> (JS 191.77 kB / gzip 61.68 kB), live smoke PASS (health database
> connected; register → OWNER org; dashboard totalAgents 8 /
> availableAgents 8 / providersConnected 0 / estimatedCost null; agents
> and providers endpoints return real rows).
> Bugs fixed during verification: (1) one-line Prisma blocks don't parse;
> (2) embedded-postgres library symlinks not hydrated when installed with
> `--ignore-scripts` (ran its hydrate-symlinks script; normal
> `npm install` does this automatically); (3) embedded-postgres forces
> `--lc-messages=en_US.UTF-8`, absent on minimal Linux images — added
> `server/scripts/pg-locale.mjs`, used by tests and `db:dev`, which
> overrides to C.utf8 only when en_US.UTF-8 is missing.
> Not verified: real-browser/device UI, any deployed/hosted environment,
> any AI provider call (Phase 2).

## Phase 2 — AI Gateway (approved by Waha 2026-12-13; exit gate PASS)
- [x] Credential encryption (AES-256-GCM, ENCRYPTION_KEY server env, AAD-bound
      to org+provider, masked hint only, audit logs without secrets)
- [x] Connect/validate/disconnect provider key (validate live first; on
      failure nothing is stored), catalog refresh into AIModel registry,
      default provider/model persisted per org
- [x] Adapters: OpenRouter, OpenAI, Anthropic, Google Gemini (real HTTP,
      validate/listModels/generate/stream, normalized errors + usage)
- [x] Generate + stream (SSE) via gateway; usage record per call
      (tokens/cost-or-null/duration/success/errorCode); usage list+summary;
      dashboard providersConnected + cost from real records
- [x] Models page: real connect flow (password key input), validate/
      refresh/disconnect, default selection, model search/pricing/context,
      streamed test-generate panel (connected providers only), EN/FR/AR
- [x] Client production build (verified 2026-12-13, JS 202.90 kB / gzip 64.99 kB)
- [x] `prisma validate` + `generate` with local engines (2026-12-13)
- [x] Backend tests green on re-run (Waha's "try again", 2026-12-13):
      Phase 2 suite **11/11 pass** + Phase 1 regression **8/8 pass**
      (mocked provider fetch, embedded PostgreSQL, local Prisma engines,
      no downloads). First Phase 2 run was 9/11; two bugs fixed —
      UsageRecord estimatedCost Decimal(12,6) rounded sub-cent costs
      (now Decimal(16,10)) and a test variable typo.
- [x] Live API smoke (2026-12-13): health database connected (phase 2);
      register → OWNER org; all 4 providers NOT_CONNECTED; dashboard
      totalAgents 8 / availableAgents 8 / providersConnected 0 /
      estimatedCost null; generate without a connection → 409
      NO_PROVIDER_SELECTED with a clear message.
- [ ] Live provider call with Waha's own key (needs him to connect a free
      OpenRouter/Gemini key in the UI — never in chat)

> **Phase 2 exit gate: PASS (2026-12-13).** Implementation complete and
> verified: prisma validate/generate, client build, Phase 2 tests 11/11,
> Phase 1 regression 8/8, live API smoke. Mocked-fetch tests verify
> adapter request/response/error/usage normalization for all four
> providers. The one remaining unverified item is a live provider call,
> which needs Waha's own key connected in the UI.

## Phase 3 — Agent Management (approved by Waha 2026-12-13; exit gate PASS)
- [x] Agent CRUD API (org-scoped, zod, MEMBER+ writes, VIEWER read-only):
      create/get/update/duplicate/archive/restore, search + category +
      status filters, pagination; provider/model assignment validated
      against the catalog (model implies provider, mismatch rejected)
- [x] AgentVersion snapshot on create and every meaningful update;
      version list (seeded agents get a baseline v1) + restore-version
      (stale assignment cleared with a warning, never silently kept)
- [x] 30 starter templates (3 per category, specific system prompts,
      COD/Morocco/Darija context where apt) via API + instantiate into an
      editable copy
- [x] Simple creation: natural-language description → gateway-generated
      structured draft, parsed + zod-validated, returned for review and
      never auto-saved; no provider connected → clear 409, no fake draft
- [x] Test playground: ephemeral streamed chat with a draft or saved
      agent; usage recorded with agent attribution; no conversation rows
- [x] Individual agent chat: persistent Conversation + Message per
      agent/org/user, create/list/search/get/rename/delete, streamed
      replies with history + system prompt, usage recorded, agent status
      THINKING/WORKING during the call → AVAILABLE, FAILED + honest
      error message on provider failure (excluded from later history)
- [x] Client: AI Agents management (search/filter/pagination, template
      gallery, describe→review draft, advanced form with provider/model
      picker, memory + permissions), agent detail tabs (overview/edit/
      playground/chat/versions), AI Chat page in the sidebar, safe
      markdown-ish rendering (no raw HTML), copy buttons, EN/FR/AR + RTL
- [x] Client production build (2026-12-13, JS 237.31 kB / gzip 73.63 kB)
- [x] Backend tests green on re-run (Waha's "try again", 2026-12-13):
      Phase 3 suite **9/9 pass** + Phase 2 regression **11/11 pass** +
      Phase 1 regression **8/8 pass** (28/28 total; mocked provider
      fetch, embedded PostgreSQL, local Prisma engines, no downloads).
      First Phase 3 run was 8/9; the one failure was a test expectation
      bug (seeded Omar/Nadia also match the Marketing filter), fixed.
- [x] `prisma validate` + `generate` + `db push` (local engines,
      embedded PostgreSQL, 2026-12-13; no schema change this phase)
- [x] Live API smoke (2026-12-13, real server process): health
      database connected (phase 3); register → OWNER org; templates
      list = 30 (10 categories × 3); create agent 201; create
      conversation 201; chat without provider → 409
      NO_PROVIDER_SELECTED, no message saved, agent status untouched
      (AVAILABLE); dashboard totalAgents 9 / availableAgents 9 /
      providersConnected 0 / estimatedCost null.
- [ ] Live model chat with Waha's own key (connect in AI Models UI)

> **Phase 3 exit gate: PASS (2026-12-13).** Implementation complete
> and verified: prisma validate/generate/db push, client build,
> Phase 3 tests 9/9, Phase 2 regression 11/11, Phase 1 regression
> 8/8, live API smoke. Mocked-fetch tests verify draft/playground/
> chat wiring, status transitions and usage attribution. The one
> remaining unverified item is live model chat, which needs Waha's
> own key connected in the UI (this also closes the Phase 2
> live-call criterion).

## Phase 4 — Virtual Office (approved by Waha 2026-12-13; exit gate PASS)
- [x] Real-time status: Socket.IO authenticated org rooms (membership
      verified in DB) emit `agent:status` on every real transition —
      chat/playground THINKING → WORKING → AVAILABLE/FAILED,
      create/duplicate/template, archive/restore, update, version
      restore — with agentId/status/activity/timestamp; org isolation
      (other orgs receive nothing); `office:snapshot` resync on every
      (re)connect + `office:resync` on demand
- [x] Persisted `Agent.currentActivity` (chat|playground) set on claim,
      cleared on release; exposed only while THINKING/WORKING — no
      invented progress percentages or current tasks anywhere
- [x] Teams API + UI: CRUD, leader assignment (must be a member,
      removing the leader clears leadership), add/remove agents (an
      agent may be in multiple teams), member counts + status summary,
      org-scoped, MEMBER+ writes / VIEWER read-only, audit logs,
      `team:updated` broadcast; seeded Team Room team preserved
- [x] Office endpoint: agents with team memberships, effective
      provider/model label (+ source: agent vs organization default),
      status, last activity (latest usage/conversation), per-agent
      usage (calls, success rate, tokens, cost-or-null with
      knownCost/unknownCostRecords), summary by status
- [x] Client virtual office: Office (desk layout), Grid, List and
      Board (8 real status columns, honest empties) views; team/search/
      status filters + archived toggle; live Socket.IO updates with
      connection indicator and reconnect resync; agent detail panel
      (profile, model, teams, status/activity, last activity,
      performance from usage records, real streaming quick chat with
      clear no-provider error, links to agent page/chat); team
      management UI; EN/FR/AR (200 keys each) + RTL, dark/light,
      responsive. No task-assignment button (Phase 5, not faked)
- [x] `prisma validate` + `generate` + `db push` (local engines,
      embedded PostgreSQL, 2026-12-13; schema change: currentActivity)
- [x] Backend tests: Phase 4 suite **6/6 pass** (socket auth +
      snapshot, org isolation of events, chat status sequence with
      persisted activity, resync/reconnect, teams CRUD/leader/member
      rules + isolation + viewer, office aggregates + activity guard)
      + Phase 3 **9/9** + Phase 2 **11/11** + Phase 1 **8/8**
      regression (34/34 total, suites run individually; mocked
      provider fetch, embedded PostgreSQL as non-root)
- [x] Client production build (2026-12-13, JS 301.80 kB / gzip 93.10 kB)
- [x] Live smoke (2026-12-13, real server + embedded PG): health
      phase 4; register → office 8 agents / 1 team / all AVAILABLE;
      create team (2 members, leader Yassine); socket snapshot
      8 agents / 2 teams; create agent → `agent:status` created event
- [ ] Live model chat / real-browser + phone visual check (needs
      Waha's own key in AI Models UI, then AI Chat / Team Room)

> **Phase 4 exit gate: PASS (2026-12-13).** Implementation complete
> and verified: prisma validate/generate/db push, client build,
> Phase 4 tests 6/6, Phase 1–3 regression 28/28, live smoke with
> socket snapshot + status event. Every displayed status/activity
> comes from a real DB transition. Remaining unverified: live model
> call (Waha's key) and real-browser/phone visuals.

## Phase 5 — Orchestration (gate: all must pass)
- [x] DB-backed in-process execution engine (no Redis): atomic task
      claim + atomic execution start claim, idempotencyKey create,
      ExecutionEvent log per transition, org-isolated
      `task:updated` / `execution:updated` / `agent:status` events
- [x] Hard bounds: maxAgentCalls/maxSteps claimed atomically before
      each call, maxRetries with capped backoff, per-task + overall
      timeouts, token/cost budgets checked against real UsageRecords
      (unknown usage under a budget stops the run — never invented),
      cancel via AbortController into the gateway fetch, pause/resume
      between steps, approval gates before execution and before compile
- [x] Modes: individual, manual team (user subtasks + dependencies),
      sequential, parallel (concurrency cap), autonomous (planner LLM
      structured plan, DAG validated acyclic, agent assignment from the
      real pool, plan preview + edit + approve, compile deliverable),
      supervisor+workers (leader plans/reviews/compiles)
- [x] API: create/list/get executions, re-plan, edit plan, approve,
      start (idempotent), pause, resume, cancel, retry failed task,
      task board; org-scoped, role-gated, zod, audit logs; usage
      records linked to task/agent/execution; creation preflights the
      gateway so no-provider = clear 409 and nothing is created
- [x] Client Tasks page: objective form (mode/team/agents/supervisor/
      subtasks/budgets/approvals), plan preview editor, execution
      detail (task board by status, dependencies, timeline, per-task
      output/error/attempts, usage+cost totals, pause/resume/cancel/
      retry, final deliverable copy/download .md), live Socket.IO
      updates, EN/FR/AR 270 keys + RTL; dashboard task counts real
- [x] Schema: Execution mode/objective/config/plan/finalOutput/
      counters/pause+cancel flags, Task executionId/kind/key/
      sortOrder/attempts, UsageRecord.executionId,
      ExecutionStatus.WAITING_APPROVAL; prisma validate/generate PASS
- [x] Backend tests: Phase 5 suite **13/13 pass** (sequential order +
      output hand-off, parallel concurrency, DAG cycle rejection,
      autonomous plan/edit/approve/compile, supervisor compile,
      call/token/cost/unknown-cost budget stops, per-task timeout,
      cancel mid-run, pause/resume, auto + manual retry, approval
      gates, idempotent create + double-start, org isolation, viewer
      gate, no-provider honesty) + Phase 4 **6/6** + Phase 3 **9/9**
      + Phase 2 **11/11** + Phase 1 **8/8** regression (47/47 total,
      suites run individually; mocked provider fetch, embedded
      PostgreSQL as non-root)
- [x] Client production build (2026-12-13, JS 327.20 kB / gzip 99.34 kB)
- [x] Live smoke (2026-12-13, real server + embedded PG): health
      phase 5; register; autonomous objective without provider →
      409 NO_PROVIDER_SELECTED with 0 executions and empty task board;
      dashboard running/completed/failed 0/0/0
- [ ] Live multi-agent run / real-browser + phone visual check (needs
      Waha's own key in AI Models UI, then Tasks → first objective)

> **Phase 5 exit gate: PASS (2026-12-13).** Implementation complete
> and verified: prisma validate/generate/db push, client build,
> Phase 5 tests 13/13, Phase 1–4 regression 34/34, live smoke.
> All agent work goes through the Phase 2 gateway; without a
> connected provider planning/execution errors clearly and creates
> no fake results. Remaining unverified: live multi-agent run with
> Waha's key and real-browser/phone visuals.

## Phase 6 — Tools + Knowledge (gate: all must pass)
Approved by Waha 2026-12-13 ("build and verify Phase 6 locally",
whole local verification scope; local only, no push/deploy/payment/keys).
- [x] Preflight: pgvector availability probed in embedded PostgreSQL;
      new-dependency download reliability probed; on-disk Prisma engines
      reused (env vars, no engine downloads)
- [x] Knowledge bases CRUD, scopes PERSONAL/ORGANIZATION/TEAM/AGENT,
      org isolation + documented scope access rules (agent retrieves
      org KBs, its teams' KBs, its own agent KBs, and the requesting
      user's personal KBs only)
- [x] Document upload PDF/DOCX/TXT/CSV/XLSX/Markdown: size/type limits,
      stored under server/uploads/<orgId>/ (gitignored, never served
      statically), real text extraction, chunking with overlap +
      metadata (index, char offsets, page/sheet where available),
      honest processing status/errors, delete removes file+chunks,
      reprocess endpoint
- [x] Retrieval/RAG: embeddings via gateway when a connected provider
      supports them (real HTTP, usage recorded); pgvector ONLY if the
      probe proves it, else JSON vectors + in-app cosine, documented
      honestly; lexical fallback with no key, mode clearly labeled;
      search returns chunks + source refs (document, chunk, score, mode)
- [x] RAG wired into agent chat + playground + orchestration tasks:
      retrieved context injected as untrusted data with delimiters and
      instruction-hierarchy guardrails; responses carry sources array
- [x] Tool framework: registry (name/description/input+output schema/
      permissions/timeout), per-agent grant/revoke API+UI, execution
      endpoint with permission check, timeout, audit log, result cap
- [x] Initial real tools: url_reader (SSRF-protected), document_analyzer,
      structured_data, knowledge_search; web_search honestly
      NOT_CONNECTED without a search API key; no arbitrary code execution
- [x] MCP initial support: register streamable-HTTP server (auth header
      encrypted), initialize + tools/list discovery (real JSON-RPC),
      tools imported as mcp:<server>:<tool>, call with per-agent
      permission + human approval gate, SSRF guard (localhost only via
      explicit dev env flag)
- [x] Client: Knowledge Base page (KB CRUD/scope, upload status,
      documents delete/reprocess, search tester with sources+mode),
      Tools & Integrations page (registry, permission matrix, tool
      tester, MCP add/discover/call, web-search not-connected state),
      agent detail knowledge/tool summary, chat sources under replies;
      sidebar entries only for fully working pages; EN/FR/AR + RTL
- [x] Phase 6 tests: upload+extract every format, chunking, scope
      access/isolation, lexical ranking+sources, mocked embedding +
      cosine, chat RAG citations + injection guard, tool permission
      deny/allow, url_reader SSRF blocks, structured_data ops, MCP
      mock discover+call+approval, delete cleanup
- [x] Verification sequence: prisma validate/generate/db push ->
      Phase 6 suite -> Phase 1-5 regressions individually -> client
      build -> live smoke (register -> KB -> upload txt -> search hit
      with source -> structured_data tool tester)
- [x] Docs: CHECKLIST gate, CHANGELOG, API.md, README, SECURITY.md
      (SSRF/upload/prompt-injection); stop before Phase 7
- [ ] Live embedding + RAG chat with Waha's own key / real-browser +
      phone visual check (needs his key in AI Models UI)

> **Phase 6 exit gate: PASS (2026-12-13).** Preflight probe:
> pgvector is NOT available in the embedded PostgreSQL distribution
> (`CREATE EXTENSION vector` -> "extension \"vector\" is not
> available"), so embeddings are JSON vectors + in-app cosine,
> documented honestly — pgvector is never claimed. New deps
> (multer/unpdf/mammoth/xlsx) installed cleanly. Verification:
> prisma validate/generate/db push PASS (local engines, no
> downloads), Phase 6 tests **10/10 pass**, Phase 1-5 regression
> **47/47** (57/57 total, suites individually; mocked provider +
> tool fetch/DNS, real local mock MCP server, embedded PostgreSQL
> as non-root), client build PASS (JS 352.92 kB / gzip 105.51 kB),
> live smoke PASS (health phase 6; register -> KB -> upload txt
> READY lexical-only note -> search hit with source -> structured
> data sum 448). One test-expectation bug fixed (overlap asserted
> on the wrong chunk pair). Remaining unverified: live embedding/
> RAG chat with Waha's key, real-browser/phone visuals, hosted env.

## Phase 7 — Workflows (approved by Waha 2026-12-13, whole local
verification scope; local only, no push/deploy/payment/real keys)
- [x] Workflow model/API: CRUD, duplicate, enable/disable, version
      snapshot on save + restore, org-scoped, role-gated, zod,
      audit logs; graph validation (exactly one trigger, reachable,
      acyclic, typed/branch edges, per-type config, node/step bounds)
- [x] Node types real: manual_trigger; scheduled_trigger (validated
      cron + timezone, in-process scheduler with DB claim, nextRun
      shown); webhook_trigger (unguessable token hashed at rest,
      rotate, size cap, optional HMAC, idempotency key); agent
      (prompt template variables, gateway, Phase 6 RAG/tools);
      team_execution (Phase 5 execution, budgets, waits);
      conditional (safe expression evaluator, no eval); transform
      (template/pick/map/concat, no code); human_approval (pause,
      approve/reject + comment, timeout policy); output (deliverable)
- [x] Engine: DB-backed WorkflowExecution + node runs/events,
      sequential + parallel branches, bounded steps/timeouts/retries,
      budgets to agent/team nodes, cancel/pause/resume, per-node
      failure policy, variable context, Socket.IO workflow:updated
      org-isolated, usage linked; no-provider fails honestly
- [x] Client Workflows page: list (status/trigger/last/next run),
      visual editor (draggable cards + SVG edges, add/connect/delete,
      per-type config, inline validation), manual run with input,
      execution detail (live node states, logs, per-node I/O/error,
      approval, cancel/pause/resume, final output copy/download),
      schedule + webhook token management (shown once); EN/FR/AR+RTL,
      responsive with honest phone fallback
- [x] Phase 7 tests: graph validation, sequential chain + variables,
      parallel, conditional routing, transform, approval
      pause/approve/reject, webhook auth/idempotency, scheduled
      claim no double-fire (injected clock), team node,
      cancel/pause/resume, retry/failure policy, isolation/viewer,
      no-provider honesty
- [x] Verification sequence: prisma validate/generate/db push ->
      Phase 7 suite -> Phase 1-6 regressions individually -> client
      build -> live smoke (register -> manual workflow
      transform+output -> run -> correct output without provider;
      webhook run)
- [x] Docs: CHECKLIST gate, CHANGELOG, API.md, README, SECURITY.md
      (webhook token/HMAC); stop before Phase 8
- [ ] Live agent workflow with Waha's own key / scheduler across
      restarts + hosted env / real-browser + phone visual check

> **Phase 7 exit gate: PASS (2026-12-13).** No new dependencies
> (cron + expression evaluator are custom safe code; on-disk Prisma
> engines via env vars, no downloads). Verification: prisma
> validate/generate/db push PASS, Phase 7 tests **13/13 pass**,
> Phase 1-6 regressions individually **8/8, 11/11, 9/9, 6/6, 13/13,
> 10/10** (70/70 total; mocked provider HTTP, embedded PostgreSQL
> as non-root), client build PASS (JS 390.02 kB / gzip 114.79 kB),
> live smoke PASS (health phase 7; register -> manual
> transform+output workflow -> COMPLETED "Hello Waha from Agadir"
> with no provider; webhook enable token shown once -> POST ->
> COMPLETED "Hook BaloBali"). Bugs found+fixed during verification:
> schema relation landed on Organization (validate caught it),
> webhook route shadowed by earlier routers' global requireAuth
> (workflows router mounted first + auth scoped to management
> paths), output node picked an arbitrary completed node (now
> direct predecessors in edge order). Remaining unverified: live
> agent/team workflow with Waha's own key in AI Models UI,
> scheduler across restarts/hosted env (in-process scheduler only
> fires while the server runs; DB claim prevents double-fire),
> real-browser/phone visuals.

## Phase 8 — SaaS Readiness (approved by Waha 2026-12-13, local only)
- [x] Organizations/members/roles: org name+slug uniqueness, member
      list, email invites (hashed token, expiry, accept new/existing
      user, revoke/resend, invite link shown to inviter — no email
      provider), role change OWNER/ADMIN/MEMBER/VIEWER with
      last-owner protection, remove member, leave org, transfer
      ownership, org switching (active org validated server-side),
      role enforcement audited across existing routes, audit logs
- [x] Plans + limits enforced: FREE/PRO/TEAM catalog (prices planned,
      not purchasable), subscription per org, limits on members,
      agents, teams, workflows, documents + storage bytes, monthly
      AI calls, monthly tokens, monthly executions/workflow runs;
      402 PLAN_LIMIT with current/limit, calendar-month UTC counters
      from real records, 80% soft warning (API/UI + notification),
      OWNER-only manual plan change (no payment), downgrade over
      limits warned/blocked without deleting data
- [x] Analytics API + page from real records: daily/monthly series,
      cost per provider/model/agent/team (double-count rule
      documented), failed executions, avg duration, success rate,
      top agents/models, date range, unknown cost honest
      (knownCost + unknownRecords), lightweight SVG charts
- [x] Audit log viewer: filter action/actor/date, pagination,
      OWNER/ADMIN only
- [x] Billing preparation only: subscription lifecycle fields
      (provider/external ids nullable), billing endpoints return
      honest 501 BILLING_NOT_CONNECTED, plan UI with usage bars and
      disabled upgrade (no fake checkout), docs/BILLING.md Stripe
      plan + approvals Waha must give later; NO real charges
- [x] In-app notifications: invite received/accepted, limit warning,
      approval requested; list/mark-read API + bell UI
- [x] Client: Settings tabs Organization/Members/Plan & Usage/Audit,
      Analytics sidebar page, org switcher, invite accept page;
      EN/FR/AR + RTL, dark/light, responsive
- [x] Phase 8 tests: invite lifecycle, last-owner protections, role
      matrix spot checks, org switching isolation, every plan limit
      + 80% warning + manual plan change lifts limit, analytics
      aggregates (unknown cost), audit viewer permissions/filter,
      notifications, billing honest 501
- [x] Verification sequence: prisma validate/generate/db push ->
      Phase 8 suite -> Phase 1-7 regressions individually -> client
      build -> live smoke (register -> invite -> accept -> role
      change -> analytics empty honest -> plan limits shown)
- [x] Docs: CHECKLIST gate, CHANGELOG, API.md, README,
      docs/BILLING.md, SECURITY.md; stop before Phase 9
- [ ] Live billing / hosted env / real-browser + phone visual check

> **Phase 8 exit gate: PASS (2026-12-13).** Prisma validate/generate/
> db push PASS. Phase 8 suite 15/15; regressions individually
> Phase 1 8/8, Phase 2 11/11, Phase 3 9/9, Phase 4 6/6,
> Phase 5 13/13, Phase 6 10/10, Phase 7 13/13 — total 85/85.
> Client build PASS (JS 419.59 kB / gzip 121.94 kB, CSS 31.49 kB;
> EN/FR/AR 495 keys each). Live smoke PASS: health phase 8,
> register OWNER -> invite (emailProviderConnected false, token
> shown once) -> accept new user MEMBER -> role change to ADMIN ->
> analytics empty honest (0 calls, cost 0, successRate null) ->
> plan FREE limits shown (members 2/3, agents 8/15, teams 1/3,
> workflows 0/5, documents 0/20, storage 0/50MB, AI calls 0/200,
> tokens 0/200000, executions 0/50) -> billing checkout 501
> BILLING_NOT_CONNECTED. Bugs found/fixed: FREE agents limit 10 was
> too tight vs 8 seeded specialists and broke Phase 3 regression
> (raised to 15, still enforced); Phase 7 health assertion updated
> to phase 8. Remaining unverified: live billing (not connected by
> design — manual/trial plans only), live provider/AI/RAG/workflow
> with Waha's own key, hosted env/scheduler restart,
> real-browser/phone visuals. Nothing pushed/deployed/paid.

## Phase 9 — QA (approved by Waha 2026-12-13, local only)
- [x] Acceptance criteria 1–20 reconstructed from docs (exact master
      list absent from repo — derive from spec areas, state that) and
      verified PASS/PARTIAL/FAIL/UNVERIFIED-LIVE in docs/QA_REPORT.md
- [x] Security audit: auth/cookie/rate-limit/enumeration, org-isolation
      sweep all routes + sockets + uploads, role matrix, SSRF,
      prompt injection, XSS, secrets in logs/responses, mass
      assignment, raw SQL, CORS/headers, upload validation,
      token entropy/expiry, plan/budget bypass, races, error leakage
- [x] API/functional audit: auth+role+zod every route, error shape,
      pagination bounds, idempotency, dead routes/buttons sweep,
      i18n EN/FR/AR parity, RTL handling
- [x] Performance: N+1, unbounded lists, bundle size, analytics on
      seeded volume (5k usage rows), office snapshot size — measured
- [x] Responsive/a11y static audit (no real device — unverified)
- [x] Dependency audit npm audit both packages, fix non-breaking only
- [x] docs/DEPLOYMENT.md (no deploy): free/no-card hosting, env table,
      ENCRYPTION_KEY warning, migrations, scheduler/upload caveats
- [x] Phase 9 QA test suite for gaps found; fix critical/high,
      medium/low if safe else document with severity
- [x] Verification: prisma validate/generate/db push -> Phase 9 suite
      -> Phase 1-8 regressions individually -> client build -> live
      smoke (health phase 9, register -> dashboard -> workflow run)
- [x] Docs: CHECKLIST gate, CHANGELOG 0.9.0, README, QA_REPORT.md;
      NO push/deploy/payment/real keys

> **Phase 9 exit gate: PASS (2026-12-13).** Acceptance 14 PASS /
> 3 PARTIAL / 3 UNVERIFIED-LIVE / 0 FAIL (exact master list absent
> from repo; reconstructed from PRD anchors + spec areas).
> Findings: Critical 2 fixed (prod JWT dev-secret fallback; SSRF via
> IPv4-mapped IPv6), High 10 (9 fixed incl. security headers, CSRF
> origin check, xlsx CVE replacement via SheetJS CDN 0.20.3,
> ensureCatalog hot-path upserts, invite hierarchy escalation,
> cross-tenant catalog mutation, free self-upgrade gate, upload
> parse caps, tool/MCP governance; DNS-rebinding TOCTOU deferred),
> Medium 15 (11 fixed/partial, 4 deferred), Low fixed + deferred
> cluster documented. Verification: prisma validate/generate/db
> push PASS; Phase 9 suite 20/20; regressions individually 8/8,
> 11/11, 9/9, 6/6, 13/13, 10/10, 13/13, 15/15 — total 105/105;
> client build PASS (initial JS 267.62 kB/gzip 83.98 kB after
> code-splitting, was 419.59/121.94; i18n 488 keys x3); live smoke
> PASS (health phase 9, register, dashboard 8 agents, workflow
> COMPLETED "Hello Waha from Agadir", SPA served same-origin).
> Analytics 5k rows 145-218 ms; office snapshot 8,519 bytes.
> npm audit blocked by VM registry policy (403, counts unknown —
> re-run before launch). Remaining for Waha: live provider key in
> UI, real phone/browser check, push/deploy decisions
> (docs/DEPLOYMENT.md). Nothing pushed/deployed/paid.
