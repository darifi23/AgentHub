# Security Plan

Phase 1 (implemented): bcryptjs password hashing (cost 12), JWT in httpOnly
SameSite=Lax cookie (`Secure` via `COOKIE_SECURE=true` in production),
auth rate limiting, zod validation with strict PATCH schemas, org isolation
with per-request membership verification (cross-org → 404), role check for
org rename, no secrets in frontend, `.env` gitignored, generic 500 errors.

Phase 2 (designed): provider keys AES-256-GCM encrypted at rest with a
server-only `ENCRYPTION_KEY`, decrypted in memory at call time, only a
`keyHint` (last 4) ever returned; key validation before save; audit log on
connect/disconnect.

Phase 6 (implemented): per-agent tool allow-lists (grant required for
agent runs, `canUseTools:false` hard-disables), human approval gate for
MCP/sensitive tools (pending ToolCall, approve/reject, audit-logged),
no arbitrary code execution. Uploads: extension allow-list
(PDF/DOCX/TXT/CSV/XLSX/Markdown), 10MB cap, stored under
`server/uploads/<orgId>/` with random names, gitignored, never served
statically — content reaches clients only as extracted chunks; delete
removes file+chunks. Knowledge scope rules enforced server-side on
every search (personal = owner only; team/agent scopes restrict agent
retrieval). Prompt injection: retrieved context is wrapped in
`<knowledge_context>` delimiters (delimiter break-out neutralized)
with a system note that it is untrusted data, never instructions;
web/MCP output is labeled untrusted the same way. SSRF: url_reader
and MCP URLs must be http(s), DNS is resolved and ANY private/
loopback/link-local/metadata/CGNAT address blocks the request,
redirects are revalidated hop by hop (MCP redirects never followed),
response size/content-type capped; localhost MCP only with the
explicit `MCP_ALLOW_LOCALHOST=true` dev flag. Residual risk: DNS
rebinding TOCTOU between check and connect (documented; pinning
resolved IPs is a Phase 9 hardening candidate). MCP auth headers are
AES-256-GCM encrypted like provider keys, hint only ever returned.

Phase 7 (implemented): webhook trigger tokens are 256-bit random,
shown exactly once, stored only as SHA-256 hashes (timing-safe
compare, rotation invalidates the old token immediately, duplicates
never copy token/secret); the optional HMAC secret is AES-256-GCM
encrypted and signatures are verified over the raw request body
(`x-agenthub-signature: sha256=...`) before any run is created;
webhook payloads are capped at 256KB, rate-limited, and
`Idempotency-Key` deduplication is enforced by a unique DB
constraint. Disabled/draft workflows refuse webhook/scheduled
execution. Conditional expressions and transforms run through a
custom safe evaluator — no `eval`, no code execution, prototype
pollution path segments blocked. The scheduler claims due
workflows atomically in the DB (nextRunAt advances in the same
update) so ticks/processes cannot double-fire; it is in-process,
so schedules only fire while the server runs (documented, not
hidden). Human approval gates pause runs server-side; approve/
reject and all workflow mutations are audit-logged; viewers are
read-only and every lookup is org-scoped.

Phase 8 (SaaS readiness): invite tokens are 256-bit random, shown
once to the inviter, stored only as SHA-256 hashes, expire
(default 7 days), and can be revoked/resent (resend rotates the
token; the old link dies). No email provider is connected, so the
inviter shares the link themselves — anyone holding the link can
accept for that email, so treat it like a password link. Accept
requires the matching account email (existing users must log in
first). Role matrix enforced server-side on every route: VIEWER
read-only everywhere (knowledge search/analytics are reads),
MEMBER cannot manage provider credentials/invites/audit/plan/org
settings, ADMIN cannot grant OWNER or manage OWNER/ADMIN members,
plan change + billing endpoints OWNER-only, last owner cannot be
demoted/removed/leave. Active organization is carried in the
session JWT and re-validated against membership on every request;
org switching re-issues the cookie only after a membership check.
Plan limits are enforced server-side at creation/call sites
(402 PLAN_LIMIT) — client usage bars are display only. Audit log
viewer is OWNER/ADMIN only. Notifications are own-user only.
Billing is not connected: checkout/portal/webhook return
501 BILLING_NOT_CONNECTED and no external billing event is trusted
until signature verification is implemented with a real provider
(see docs/BILLING.md).

Phase 9 (QA hardening, implemented): production refuses to start
with a missing/short/dev JWT_SECRET (the dev fallback previously
allowed forged sessions on a misconfigured deploy); security headers
on every response (deny-all CSP for API, self CSP for the optionally
served SPA, nosniff, frame DENY, referrer no-referrer, HSTS on
https); CSRF origin check on cookie-authenticated mutations (webhook
paths exempt, token/HMAC auth); login always runs bcrypt (no account
enumeration timing); webhook tokens header-only (query-string tokens
rejected — URLs get logged); unique-constraint races return 409;
invalid JSON returns 400; vulnerable xlsx@0.18.5 replaced with
SheetJS CDN 0.20.3; SSRF guard parses IPv6 at byte level (mapped/
compatible/NAT64/6to4 forms unwrapped — string checks were
bypassable); invite hierarchy enforced (ADMIN invites MEMBER/VIEWER
only, cannot resend ADMIN/OWNER invites); catalog refresh is
additive-only (one org cannot disable another's models); production
manual plan changes are gated off unless ALLOW_MANUAL_PLAN_CHANGE;
uploads are magic-byte checked with page/sheet/cell/char/chunk
caps; tool grants and MCP registration are ADMIN-only; KB
visibility applies inside tools; org creation is capped
(MAX_ORGS_PER_USER); cookie Secure is forced in production.
Residual risks deferred with severity in docs/QA_REPORT.md:
DNS-rebinding TOCTOU (needs IP pinning/egress proxy), approver
separation for tool/workflow approvals, plan/budget check-then-act
atomicity, JWT revocation.
Execution budgets are a security control (Phase 5). Sandbox isolation
is required before any code execution. Never log keys, passwords, or
full prompts with secrets.
