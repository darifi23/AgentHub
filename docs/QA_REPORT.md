# AgentHub — Phase 9 QA Report (2026-12-13, local only)

Scope approved by Waha: QA of Phases 1–8, fix critical/high, medium/
low if safe else document. **Nothing pushed, deployed, paid, or
connected with a real key.** Provider HTTP is mocked in tests; the
database is real embedded PostgreSQL.

## Acceptance criteria 1–20

The exact master-prompt list is **not in the repo** (`docs/PRD.md`
references "the 20 acceptance tests in the master prompt" and anchors
#1 register/login, #13 office live states, #17 credential encryption,
#18 org isolation, #19 responsive, #20 no dead buttons). The table
below reconstructs the 20 from those anchors + the spec areas in
`docs/ROADMAP.md`/`docs/CHECKLIST.md`, keeping the anchored numbers.

| # | Criterion | Verdict | Evidence |
|---|---|---|---|
| 1 | Register/login, org auto-created, session cookie | PASS | Phase 1+9 tests; smoke register 201 |
| 2 | Connect BYOK provider, validate before storing | UNVERIFIED-LIVE | Mocked validate/connect Phase 2+9; needs Waha's free key in UI |
| 3 | Model catalog, default model, generate/stream, usage+cost | UNVERIFIED-LIVE | Mocked Phase 2; unknown cost honest; live call pending key |
| 4 | Agent builder: templates/describe/advanced, versions | PASS | Phase 3 (30 templates, draft review, restore) |
| 5 | Playground + persistent individual agent chat | UNVERIFIED-LIVE | Mocked streaming/status Phase 3; live model pending key |
| 6 | Teams/departments, leader, members | PASS | Phase 4+9 cross-org sweep |
| 7 | Orchestration manual/sequential/parallel | PASS | Phase 5 mocked gateway, DAG, hand-off |
| 8 | Autonomous planner + supervisor, plan preview/approve | PASS | Phase 5 mocked planner; live planner pending key (see #2) |
| 9 | Budgets, timeouts, cancel/pause/resume/retry, approvals | PASS | Phase 5 budget-stop + race tests |
| 10 | Task board, timeline, compiled deliverable download | PASS | Phase 5 |
| 11 | Knowledge upload/extract/chunk/RAG with sources | PARTIAL | Lexical RAG PASS Phase 6+9; semantic embeddings need live key + reprocess |
| 12 | Tools per-agent permission + approval, MCP | PASS | Phase 6; web_search honestly NOT_CONNECTED |
| 13 | Virtual office reflects real execution status live | PASS | Phase 4 socket isolation/snapshot; Phase 9 snapshot 8.5 KB/18 ms |
| 14 | Workflows: editor, triggers, execution, logs | PASS | Phase 7; smoke run COMPLETED "Hello Waha from Agadir" |
| 15 | Orgs/members/roles/invites, last-owner protection | PASS | Phase 8+9 viewer sweep, invite expiry |
| 16 | Plans/limits enforced, analytics, audit, notifications | PARTIAL | All PASS Phase 8+9 except billing: preparation only, 501 by design |
| 17 | Credentials encrypted, never leaked in API/logs | PASS | AES-256-GCM Phase 2; Phase 9 secret-absence test |
| 18 | Org isolation + role enforcement on every route | PASS | Phase 9 parametrized cross-org sweep (18 attempts → 404) |
| 19 | Responsive EN/FR/AR + RTL, dark/light | PARTIAL | Static audit PASS (488 keys ×3, dir handling); real phone/browser unverified |
| 20 | No dead buttons, placeholders, or fake data | PASS | Grep sweep: no TODO/lorem/dangerouslySetInnerHTML; not-connected states honest |

**Counts: PASS 14 · PARTIAL 3 · UNVERIFIED-LIVE 3 · FAIL 0.**

## Findings

Severity counts and fix status (details below): **Critical 2, both
fixed. High 10, 9 fixed, 1 deferred** (DNS-rebinding TOCTOU).
Medium 15 (11 fixed/partially fixed, 4 deferred). Low: fixed items
listed + deferred cluster documented. Three independent read-only
audits (security, client/API, performance/dependencies) fed this
list; late security findings were fixed and re-tested after the
first verification pass.

### Critical
1. **Production JWT dev-secret fallback** — `middleware/auth.js`
   signed/verified with the public string `dev-only-change-me` when
   `JWT_SECRET` was unset: anyone could forge an OWNER session on a
   misconfigured deploy. **Fixed**: central `jwtSecret()` refuses
   missing/short/dev secret in production, startup asserts it,
   realtime + invite-accept use the same verifier. Phase 9 test.

2. **SSRF via IPv4-mapped IPv6** — URL normalization turns
   `[::ffff:127.0.0.1]` into `::ffff:7f00:1`, which the string-based
   private-IP check missed; compatible `::7f00:1` and NAT64
   `64:ff9b::a9fe:a9fe` (cloud metadata) also passed. Any MEMBER
   could reach loopback via url_reader/MCP. **Fixed**: byte-level
   IPv6 parser unwrapping mapped/compatible/NAT64/6to4 forms, full
   private/reserved range table; Phase 9 regression tests.

### High
2. **No security headers** — no CSP/nosniff/frame/referrer policy.
   **Fixed** in `app.js` (deny-all CSP for API, self CSP for the
   optionally served SPA, HSTS on https, Permissions-Policy).
3. **No CSRF defense beyond SameSite=Lax** — **Fixed**: mutating
   requests with a foreign `Origin` get 403 `CSRF_ORIGIN`; webhook
   paths (token/HMAC, no cookie) exempt. Phase 9 test.
4. **`xlsx@0.18.5` known-vulnerable** (CVE-2023-30533 prototype
   pollution, CVE-2024-22363 ReDoS; parses user uploads; no fix on
   npm registry). **Fixed**: replaced with official SheetJS CDN
   `xlsx@0.20.3` tarball in `server/package.json`; Phase 6 xlsx
   extraction re-verified.
5. **`ensureCatalog` 12 sequential write upserts on hot paths**
   (GET /providers, GET /models, before every AI call). **Fixed**:
   memoized per process with 5-minute re-check + count guard.

6. **Invite hierarchy escalation** — an ADMIN could invite another
   ADMIN, or resend an OWNER invite and receive the fresh token,
   accepting as OWNER. **Fixed**: `assertCanInvite()` (OWNER any
   role; ADMIN only MEMBER/VIEWER) on create/resend/revoke; resend
   reviving expired/revoked invites is member-limit checked.
   Phase 9 tests.
7. **Cross-tenant catalog mutation** — one org's provider refresh
   disabled global models missing from its key's catalog, breaking
   other orgs. **Fixed**: refresh is additive/upsert-only, never
   disables. Phase 2 assertions updated.
8. **Free self-upgrade FREE→TEAM** — manual plan change was a
   pre-billing convenience that would be a launch blocker.
   **Fixed gate**: production `PATCH /plan` → 403
   `MANUAL_PLAN_CHANGE_DISABLED` unless
   `ALLOW_MANUAL_PLAN_CHANGE=true`. Phase 9 test.
9. **Upload decompression/parse DoS** — extension-only validation,
   no page/sheet/cell/char/chunk caps; all chunks in one embedding
   call. **Fixed**: magic-byte checks (PDF `%PDF`, DOCX/XLSX PK),
   500-page / 50-sheet / 1M-cell / 2M-char / 2,000-chunk caps,
   embeddings batched by 100. Parse still runs in-process
   (worker/timeout isolation deferred).
10. **Tool/MCP governance at MEMBER level** — a MEMBER could
    register an MCP server, grant tools, and approve their own
    calls. **Partially fixed**: tool grant/revoke and MCP
    create/discover/delete are ADMIN-only; tool-call list is
    MEMBER+ (was viewer-readable). Approver≠requester separation
    **deferred** (solo-founder workflow; revisit before multi-user
    launch). Phase 9 tests.
11. **DNS-rebinding TOCTOU** — SSRF check resolves DNS, then fetch
    re-resolves; a rebinding record can still reach private IPs.
    **Deferred**: needs IP pinning/custom dispatcher or a
    validating egress proxy. Documented in `docs/SECURITY.md`.

### Medium
6. Login account-enumeration timing (bcrypt skipped for unknown
   email). **Fixed**: dummy-hash compare, identical error. Phase 9.
7. Webhook token accepted via `?token=` query string (leaks into
   logs). **Fixed**: header/Bearer only; API.md updated. Phase 9.
8. Analytics silently truncated at 50k usage rows; execution/run
   queries unbounded. **Fixed**: 50k cap + honest `truncated` flag;
   measured 5,000 rows in 153 ms with exact totals. SQL groupBy
   rewrite deferred (see Deferred).
9. Missing DB indexes (Document had none; UsageRecord agent/provider;
   Execution/WorkflowExecution org+createdAt; TeamMember agent;
   Conversation agent; Notification user+createdAt). **Fixed** in
   schema (db push verified).
10. Invite accept created the user account *before* the member-limit
    check — a full org left an orphan user with no membership who
    could never log in. **Fixed**: limit checked first.
11. Unique-constraint races (register/invite/slug) returned 500.
    **Fixed**: Prisma P2002 → 409 `CONFLICT` globally.
12. Invalid JSON body returned 500. **Fixed**: 400 `INVALID_JSON`;
    oversized body 413. Consistent `{error:{code,message}}` shape
    verified across 404/401/400 in Phase 9.
13. Client shipped as one 419.59 kB chunk (gzip 121.94 kB) including
    socket.io on the login page. **Fixed**: route-level `React.lazy`
    for agents/office/tasks/knowledge/workflows; initial JS now
    267.62 kB (gzip 83.98 kB), page chunks 17–31 kB lazy.
14. Client assumed same-origin `/api` with no production serving
    story. **Fixed**: `SERVE_CLIENT=true` serves `client/dist` +
    SPA fallback same-origin; `COOKIE_SAMESITE`/`TRUST_PROXY` env
    support; `docs/DEPLOYMENT.md` written. Phase 9 test.
15. Plan-limit check-then-create is not atomic — concurrent creates
    could exceed a limit by a small margin. **Deferred**: needs
    serializable transactions/advisory locks per org; impact is
    quota overage, not data/security. Documented here. Easy bypass
    paths closed in Phase 9: agent restore/version-restore and
    invite-resend-revive now assert the agents/members limit;
    webhook token rotation/HMAC secret ops are ADMIN-only and
    workflow version-restore clears webhook credentials when the
    restored trigger is not a webhook.
16. Cookie `Secure` not forced in production. **Fixed**:
    `cookieOptions()` forces Secure when `NODE_ENV=production`.
    JWT revocation/tokenVersion + shorter expiry deferred (7-day
    JWT, logout clears cookie only).
17. Unlimited organization creation (incl. VIEWERs), each with a
    FREE plan + 8 seeded agents. **Fixed**: `MAX_ORGS_PER_USER`
    (default 10 memberships) → 403 `ORG_LIMIT`. Phase 9 test.
18. Shared-KB integrity: any MEMBER can edit/delete ORGANIZATION/
    TEAM/AGENT knowledge bases, and tool document loaders
    (`structured_data`/`document_analyzer`) ignored KB visibility,
    so a PERSONAL document was readable by UUID. **Tool loaders
    fixed** (KB visibility enforced, PERSONAL = owner only);
    shared-KB mutation policy (owner/ADMIN vs collaboration)
    **deferred** — needs a product decision.
19. Cross-org metadata leak: `GET /tools` returned grantedAgentIds
    from all orgs on built-in tools. **Fixed**: permissions scoped
    to the caller's organization. Phase 9 test.
20. Tool-call approval race (check-then-unconditional-update).
    **Fixed**: atomic claim `updateMany … status=PENDING_APPROVAL`
    for approve/reject. Workflow approval/node-retry/execution
    approve races **deferred** (same pattern to apply).
21. Provider timeout covered only response headers; body/SSE
    unbounded. **Fixed**: timer stays armed through body
    consumption, JSON body cap 10 MB, SSE frame cap 1 MB.
22. Rate limiters returned plain-text 429, breaking the JSON error
    shape. **Fixed**: shared JSON `RATE_LIMITED` handler on every
    limiter. Dead duplicate `PATCH /organization` route removed.

### Low
16. Unbounded lists: agent versions, KB documents, knowledge bases.
    **Fixed**: take 100/500/200 caps.
17. Icon-only buttons without aria-label / tiny touch targets
    (office close, delete conversation/KB). **Fixed**: aria-labels
    (new `close`/`previousPage`/`nextPage` i18n keys ×3), larger padding.
18. Health endpoint phase field stale. **Fixed**: phase 9 (+ test
    assertion updated).
19. Office snapshot: 8 queries incl. all-time usage groupBys on every
    socket connect. **Deferred** (measured 8,519 bytes / 18 ms at
    starter scale; merge groupBys + per-org cache before scale).
20. Knowledge search loads up to 2,000 chunks with embeddings in
    memory; beyond that newer docs can be missed silently.
    **Deferred** (needs pgvector hosted or ANN index; documented).
21. Client a11y cluster. **Fixed**: `.btn`/`.btn-ghost`
    `:focus-visible` rings, dark-mode muted-text contrast override
    (slate-500 on slate-900 was 3.75:1), audit pager + tool-grant
    toggle aria-labels/`aria-pressed`, Settings tab syncs with URL,
    10 dead i18n keys removed (488 keys/locale, parity exact).
    **Deferred**: 69 form labels without `htmlFor`/input ids,
    non-button clickables, agent panel dialog semantics, ~36px
    touch targets, hardcoded English enum labels in FR/AR,
    workflow-editor phone canvas (horizontal scroll, drag hijacks
    scroll — stated in UI).
22. Register `409 EMAIL_TAKEN` enumeration; IP-only rate limits;
    no password change/reset (no email provider); bcrypt 72-byte
    truncation. **Deferred/documented** (generic register needs an
    email-verification flow).
23. Budget/token checks run after calls, so parallel bursts can
    overshoot execution budgets and plan counters; RAG embedding
    usage is not attributed to executions; no org spend cap.
    **Deferred** (atomic reservation; BYOK credits are the org's
    own, monthly counters still bound total volume).
24. Sequential write loops (team members, subtasks, node runs) —
    round-trip bound, correctness fine. **Deferred** (`createMany`
    polish).

## Security audit summary (checked, clean unless listed above)

- Auth: bcrypt cost 12, httpOnly cookie, 7-day JWT, per-request
  membership re-validation, auth rate limit 50/15min + headers.
- Org isolation: parametrized sweep Phase 9 (agent/workflow/run/KB/
  team/execution/conversation GET/PATCH/DELETE/run/cancel → 404;
  lists leak no foreign ids). Socket rooms org-scoped, membership
  verified in DB (Phase 4). Uploads under `uploads/<orgId>/` random
  names, never served statically; traversal filename neutralized,
  bad extension 415, fake PDF → honest FAILED (Phase 9).
- Roles: viewer write sweep Phase 9 (7 write routes → 403; reads +
  analytics 200; audit 403). Member/admin/owner matrix Phase 8.
- SSRF: url_reader/MCP DNS-resolved private-IP blocking incl.
  redirects (Phase 6 tests); residual DNS-rebinding TOCTOU
  documented in `docs/SECURITY.md`.
- Prompt injection: knowledge/tool output delimited + untrusted-data
  system note (Phase 6). XSS: no `dangerouslySetInnerHTML`/`innerHTML`
  anywhere; markdown rendered as React elements, https links only.
- Secrets: provider/MCP/webhook secrets encrypted or hashed, shown
  once, absent from responses/audit (Phase 9 test). No secret logging
  found (`console.*` sweep clean apart from startup/scheduler errors).
- Mass assignment: strict zod schemas (53 `.strict()`); Phase 9
  attempts (role/passwordHash/organizationId/plan injection) → 400.
- SQL injection: only raw query is parameterized `SELECT 1` health.
- Tokens: invite/webhook 256-bit random, SHA-256 at rest, expiry +
  revocation enforced (Phase 8+9).
- Error leakage: generic 500, no stack in responses (Phase 9).
- Races: execution/workflow claiming atomic (Phase 5/7); invite/
  register unique races now 409 (finding 11); plan limits deferred
  (finding 15).

## API / functional audit

129 routes; auth via router-level `requireAuth` (public: health,
auth, invite preview/accept, webhook trigger, billing webhook 501).
Pagination caps verified Phase 9 (agents/executions/audit/
notifications limit overflow → 400). Idempotency: executions +
webhook runs (Phase 5/7). Dead-code sweep: no TODO/FIXME/lorem/
console.log in client; all sidebar routes exist; upgrade/billing
buttons honestly disabled. i18n: **488/488/488 keys**, 414 `t.*` keys
used, 0 undefined (dynamic `status_*`/`mode_*` keys account for the
rest); `document.dir` RTL for Arabic, workflow canvas forced LTR.

## Performance (measured)

- Analytics, 5,000 seeded usage rows: **145–218 ms** across runs, exact totals,
  unknown-cost honest, `truncated:false`.
- Office snapshot (8 seeded agents): **8,519 bytes, 19–20 ms**;
  dashboard **9–10 ms**.
- Client bundle: initial JS **267.62 kB / gzip 83.98 kB** (was
  419.59 / 121.94); CSS 32.57 kB / gzip 5.82 kB; lazy page chunks
  agents 30.68, workflows 24.60, office 21.28, tasks 17.49,
  knowledge 17.27 kB; socket.io shared chunk 41.94 kB lazy.
- N+1: no per-row read N+1 in list rendering (groupBy/aggregate);
  write loops + office groupBys deferred (findings 19/21).

## Responsive / a11y (static only — no real device)

Breakpoints present in every page module; sidebar collapses to a
mobile header with menu button; workflow editor canvas scrolls
horizontally on phone (stated in UI). Focus ring on inputs
(`index.css`); aria-labels on menu/notifications/org-switcher/chart
+ Phase 9 close/delete fixes. Muted `text-slate-500` on white is
~4.8:1 (passes AA); dark-mode muted contrast fixed in Phase 9
(finding 21); remaining label-association/touch-target items
deferred there. **Unverified on a real phone/browser** — Waha's check.

## Dependencies

`npm audit` **could not run** in this VM: registry audit endpoint
returns `403 policy_denied` for both packages — counts unknown, not
zero; re-run on a normal network before launch. `npm outdated`:
everything at Wanted; only breaking majors available (Prisma 7,
Express 5, Zod 4, React 19, Vite 8, Tailwind 4) — none applied.
Known-vulnerable `xlsx` fixed via SheetJS CDN 0.20.3 (finding 4).
Licenses: MIT/Apache-2.0/ISC/BSD only, no copyleft obligation
(jszip dual MIT/GPL — MIT arm applies).

## Verification (exact)

- Prisma validate/generate/db push: PASS (on-disk engines).
- Phase 9 suite: **20/20** (headers, CSRF, error shape, cross-org
  sweep, viewer sweep, pagination, mass assignment, webhook header
  token, prod JWT secret, login enumeration, invite expiry, upload
  traversal/type/magic bytes, secret absence, analytics 5k, office
  size, i18n, SERVE_CLIENT, SSRF mapped-IPv6, invite hierarchy,
  tool/MCP governance + cross-org grant leak, production plan gate
  + org cap).
- Regressions individually: Phase 1 8/8, 2 11/11, 3 9/9, 4 6/6,
  5 13/13, 6 10/10, 7 13/13, 8 15/15.
- **Total: 105/105.**
- Client build: PASS (chunks above).
- Live smoke (real entrypoint + embedded PG, `SERVE_CLIENT=true`):
  health `{status:ok,database:connected,phase:9}` → register 201 →
  dashboard 8 agents/0 providers/cost null → workflow create 201 →
  run COMPLETED "Hello Waha from Agadir" → SPA served 200.
- Note: several verification commands' approval cards timed out
  in the harness while the commands themselves completed and
  reported results; counts above are from actual test output.

## Remaining for Waha

1. Connect his own free OpenRouter/Gemini key in AI Models UI (never
   chat) → closes criteria #2/#3/#5 + semantic RAG reprocess.
2. Real phone/browser visual check (responsive, RTL, workflow editor).
3. Decide GitHub push, then deployment per `docs/DEPLOYMENT.md`
   (free/no-card path; scheduler sleep + ephemeral uploads caveats).
4. Later approvals: email provider (invites/password reset), Stripe
   billing, object storage, always-on host for schedules.
