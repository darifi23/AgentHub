# AgentHub

Multi-agent AI workforce + AI model aggregation platform (BYOK).
**Current state: Phases 1–9 exit gates all PASS (2026-12-13;
105/105 backend tests + live smoke). Phase 9 QA audited everything:
acceptance 14 PASS / 3 PARTIAL / 3 UNVERIFIED-LIVE / 0 FAIL, critical
JWT-secret fallback + IPv4-mapped-IPv6 SSRF fixed, invite hierarchy
+ tool/MCP governance hardened, security headers + CSRF origin
check, vulnerable xlsx replaced, client code-split — see
`docs/QA_REPORT.md`; deployment plan (not deployed) in
`docs/DEPLOYMENT.md`. Phases 1–8 delivered:** organizations/members/roles with email invites
(link shown once — no email provider yet), enforced FREE/PRO/TEAM
plan limits with usage bars (billing NOT connected: manual/trial
plan changes only, upgrade disabled, no charges — see
`docs/BILLING.md`), analytics from real usage records, audit log
viewer, in-app notifications, and visual workflow
automation (manual/scheduled/webhook triggers, agent and team
steps, conditions, transforms, human approvals, outputs) with a
DB-backed engine, and knowledge bases with scoped document
upload/extraction/chunking, lexical + semantic (embeddings via your
connected provider; JSON vectors + in-app cosine — pgvector probed
unavailable in embedded PostgreSQL) retrieval with cited sources in
chat/playground/tasks, a per-agent tool permission framework with
approval gates (SSRF-protected URL reader, document analyzer,
structured data, knowledge search; web search honestly not
connected), and MCP server registration/discovery/calls,
multi-agent orchestration (individual/manual/sequential/parallel/
autonomous/supervisor modes, structured plan preview + approval,
hard call/step/token/cost budgets, cancel/pause/resume/retry, task
board, execution timeline, compiled final deliverable), a live
virtual office (desk/grid/list/board views, real-time Socket.IO
status from actual executions, team/department management,
per-agent performance from usage records), agent CRUD with version
history, 30 starter templates, AI-drafted agent creation, test
playground, and persistent individual agent chat on the Phase 2
gateway. BYOK connect/validate/
disconnect for OpenRouter, OpenAI, Anthropic and Google Gemini with
AES-256-GCM encrypted credentials, catalog refresh, default
provider/model, generate + streaming, and usage records. Adapter
behavior is verified with mocked provider HTTP in tests; no live
provider call has happened yet — that needs your own key, connected in
the UI (never in chat). See `docs/CHECKLIST.md`.

## What works now
Register/login (org auto-created), dashboard with real DB stats, Team Room
virtual office with your 8 specialists (Yassine, Salma, Omar, Nadia,
Karim, Sara, Mehdi, Lina) seeded from the database — desk/grid/list/
board views, team/search/status filters, live status over authenticated
Socket.IO org rooms (a status only changes when an agent really runs;
"Available" means idle, and no progress is ever invented), agent detail
panel with performance + quick chat, and team management (create teams,
add/remove agents, assign a leader). Agents list/detail and settings
that persist (name, organization, EN/FR/AR + RTL, dark/light). AI Models page: connect your own provider key (validated live,
stored encrypted, masked hint only), refresh the model catalog, set a
default provider/model, and test-generate with streaming + usage shown.
Providers stay honestly "not connected" until you add a key.
AI Agents page: create agents from 30 templates, by describing them in
plain language (your connected model drafts the configuration for your
review), or with the advanced form; edit, duplicate, archive, and
restore earlier versions. Each agent has a test playground and a
persistent chat (also under **AI Chat** in the sidebar) that streams
replies through your connected provider and records usage. Without a
connected provider, draft/playground/chat return a clear error instead
of faking a reply.
Tasks page: give your team an objective — pick a mode (individual,
manual, sequential, parallel, autonomous AI planner, or supervisor +
workers), set budgets and approval gates, review/edit the generated
plan for autonomous modes, then watch subtasks execute on the task
board with live status, per-task outputs, usage/cost totals and a
compiled final deliverable you can copy or download as Markdown.
Workflows page: build automations on a visual canvas (drag nodes,
connect them, configure each step) — manual, scheduled (cron +
timezone) or webhook triggers; agent steps with
`{{input}}`/`{{node.x.output}}` variables, team executions,
conditions, transforms, human approval gates and a final output
you can copy/download. A transform + output workflow runs with no
AI provider at all; agent/team steps need your connected key and
fail honestly without one. Webhook tokens/secrets are shown once
and stored hashed/encrypted; schedules fire only while the server
is running.
Pause, resume, cancel and retry are wired to the real engine;
without a connected provider, creating an objective returns a clear
error and nothing runs.
Knowledge Base page: create personal/organization/team/agent-scoped
knowledge bases, upload PDF/DOCX/TXT/CSV/XLSX/Markdown documents
(extracted and chunked on the server, files never served directly),
and test search — the retrieval mode (lexical/semantic/hybrid) is
always labeled, and results show their source document and chunk.
Agents automatically cite accessible knowledge in chat, playground
and tasks; retrieved text is treated as untrusted data, never as
instructions. Tools & Integrations page: grant tools per agent in
the permission matrix, test tools directly, approve or reject
pending sensitive calls, and register MCP servers (auth header
stored encrypted) to discover and call their tools under the same
permission + approval rules.
Settings now has Organization / Members / Plan & Usage / Audit
tabs: rename the org or change its slug, invite teammates by email
(you get a one-time link to share — no email is sent), change roles
(last owner is protected), transfer ownership, switch between
organizations from the sidebar, see plan usage bars with 80%
warnings, and (owner only) manually switch plan with no payment.
The Analytics page shows calls/tokens/cost/success rate and
per-provider/model/agent/team breakdowns from real records;
unknown cost is shown as unknown, never invented. The bell shows
invite, limit-warning and approval-requested notifications.

## Run locally
Requirements: Node ≥ 20. No Docker needed.

```bash
# 1) Start a local PostgreSQL (embedded, dev-only) — keep this terminal open
npm --prefix server install
npm --prefix server run db:dev

# 2) In another terminal: create tables + start the API
cp .env.example server/.env
#    then edit server/.env: set JWT_SECRET and ENCRYPTION_KEY
#    (generate the encryption key with: openssl rand -base64 32)
cd server && DATABASE_URL=postgresql://agenthub:agenthub@localhost:55432/agenthub npx prisma generate
DATABASE_URL=postgresql://agenthub:agenthub@localhost:55432/agenthub npx prisma db push
DATABASE_URL=postgresql://agenthub:agenthub@localhost:55432/agenthub npm run dev   # http://localhost:4000

# 3) Frontend
npm --prefix client install
npm --prefix client run dev   # http://localhost:5173
```

Alternative database: set `DATABASE_URL` in `server/.env` to any PostgreSQL
(e.g. a free Neon/Supabase database) and skip `db:dev`.
Note: PostgreSQL refuses to run as root — run `db:dev` as your normal user.

## Connect an AI provider (BYOK)
1. Get a free key: OpenRouter (https://openrouter.ai/keys) or Google
   Gemini (https://aistudio.google.com/apikey) — OpenAI/Anthropic also work.
2. Make sure `ENCRYPTION_KEY` is set in `server/.env` (see above).
3. In the app: **AI Models** → paste the key into the provider's password
   field → **Connect**. The key is validated with the provider, stored
   encrypted on the server, and never shown again (only a masked hint).
   Never paste a provider key into chat.
4. Pick a default model, then use **Test generation** to stream a reply.

## Tests
```bash
npm --prefix server test     # integration tests; starts its own embedded PostgreSQL if DATABASE_URL is unset
npm --prefix client run build
```

## Docs
`docs/TECHNICAL_ANALYSIS.md` · `docs/PRD.md` · `docs/ROADMAP.md` ·
`docs/CHECKLIST.md` · `ARCHITECTURE.md` · `DATABASE.md` · `API.md` ·
`docs/SECURITY.md` · `docs/PROVIDER_STRATEGY.md` · `docs/ORCHESTRATION.md` ·
`docs/UI_PAGE_MAP.md` · `docs/BILLING.md` · `CHANGELOG.md`
