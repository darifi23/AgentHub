# API

Base: `/api/v1`. JSON. Auth: httpOnly cookie `agenthub_token` (JWT, 7d) or
`Authorization: Bearer`. Errors: `{error:{code,message,details?}}`.
All org data is scoped to the caller's membership organization; cross-org
ids return 404. Inputs validated with zod (unknown keys rejected on PATCH).

## Implemented in Phase 1
| Method | Route | Notes |
|---|---|---|
| GET | `/health` | `{status,database,phase}`; 503 if DB down |
| POST | `/api/v1/auth/register` | `{name,email,password,organizationName?}` → 201 `{user,organization,role}`; creates org+OWNER+FREE sub+8 agents+team; rate-limited |
| POST | `/api/v1/auth/login` | `{email,password}` → session cookie |
| POST | `/api/v1/auth/logout` | clears cookie |
| GET | `/api/v1/auth/me` | `{user,organization,role}` |
| GET | `/api/v1/dashboard` | real DB counts + usage sums (`estimatedCost:null` = unknown) + recent executions/conversations |
| GET | `/api/v1/agents` | org agents (see Phase 3 for filters/pagination) |
| GET | `/api/v1/agents/:id` | detail + recent tasks/executions; 404 cross-org |
| GET | `/api/v1/teams` | org teams with leader + members |
| GET | `/api/v1/providers` | registry + models + `credentialStatus`, `keyHint`, `lastValidatedAt`, defaults |
| GET | `/api/v1/models` | model registry with provider |
| PATCH | `/api/v1/me` | `{name?,locale?,theme?}` persisted |
| PATCH | `/api/v1/organization` | OWNER/ADMIN only, `{name}` |

Socket.IO: connect with the session cookie; server verifies org
membership in the DB, joins the `org:<id>` room and emits `connected`
plus an `office:snapshot` DB resync (see Phase 4).

## Implemented in Phase 2 — AI Gateway
Credential management is OWNER/ADMIN only; generation is MEMBER+.
Keys are sent in the JSON body from the UI password field, validated live
against the provider before anything is stored, encrypted AES-256-GCM at
rest, and never returned (masked `keyHint` only). Provider errors are
normalized: `{error:{code:"PROVIDER_AUTH|PROVIDER_RATE_LIMIT|PROVIDER_MODEL_NOT_FOUND|PROVIDER_CONTEXT_LENGTH|PROVIDER_PROVIDER_DOWN|PROVIDER_UNKNOWN",message,provider,retryable}}`.

| Method | Route | Notes |
|---|---|---|
| POST | `/api/v1/providers/:slug/connect` | `{apiKey}` → 201 status + `modelsRefreshed`; bad key → 422 `PROVIDER_AUTH`, nothing stored; rate-limited |
| POST | `/api/v1/providers/:slug/validate` | re-check stored key; revoked key → status `INVALID`, 422 |
| POST/DELETE | `/api/v1/providers/:slug/disconnect` / `/connect` | clears encrypted key + defaults if it was default |
| POST | `/api/v1/providers/:slug/refresh-models` | refresh catalog into registry; unlisted models disabled |
| POST | `/api/v1/models/refresh` | `{providerSlug}` alias of the above |
| PATCH | `/api/v1/providers/default` | `{providerSlug, modelSlug?}` persisted per org |
| POST | `/api/v1/gateway/generate` | `{providerSlug?,modelSlug?,prompt?/messages?,system?,temperature?,maxTokens?}` → `{text,usage:{inputTokens,outputTokens,estimatedCost},durationMs}`; writes a usage record |
| POST | `/api/v1/gateway/stream` | same body → SSE `meta`/`delta`/`done`/`error` events; one usage record |
| GET | `/api/v1/usage?limit=` | org usage records, newest first |
| GET | `/api/v1/usage/summary` | totals + by-provider; `estimatedCost:null` if any record's cost is unknown (`knownCost` + `unknownCostRecords` also returned) |

Selection resolution: explicit provider/model > org default; no silent
model guessing (`409 NO_PROVIDER_SELECTED` / `NO_MODEL_SELECTED` /
`PROVIDER_NOT_CONNECTED`).

## Implemented in Phase 3 — Agent Management
Reads are any org member; writes/chat are MEMBER+ (VIEWER is read-only).
Agent fields: `name, role, category` (10 categories), `description,
avatar` (`color:icon` key), `systemPrompt, personality, providerId?,
modelId?` (null = org default; model implies its provider, mismatched
pair → 400 `ASSIGNMENT_MISMATCH`), `temperature, maxTokens, maxSteps,
memoryConfig{enabled,scope,retentionDays,notes},
permissions{canChat,canUseTools,requiresApproval,allowedToolSlugs}`.
Anything needing a model goes through the Phase 2 gateway and returns
`409 NO_PROVIDER_SELECTED` when nothing is connected — never a fake reply.

| Method | Route | Notes |
|---|---|---|
| GET | `/api/v1/agents?search=&category=&status=&archived=&page=&limit=` | non-archived by default; `status=ARCHIVED` lists archived; `{agents,pagination}` |
| POST | `/api/v1/agents` | create → 201; version 1 snapshot written |
| GET | `/api/v1/agents/:id` | detail + teams/tasks/executions + counts |
| PATCH | `/api/v1/agents/:id` | partial update; new AgentVersion only when a field actually changes |
| POST | `/api/v1/agents/:id/duplicate` | `{name?}` → 201 copy (fresh version 1) |
| POST | `/api/v1/agents/:id/archive` / `/restore` | archive sets status OFFLINE; restore sets AVAILABLE |
| GET | `/api/v1/agents/:id/versions` | newest first; seeded agents get baseline v1 |
| POST | `/api/v1/agents/:id/versions/:version/restore` | applies snapshot as a new version; stale assignment cleared with `warning` |
| GET | `/api/v1/agent-templates?category=&search=` | 30 templates (3/category) + category list |
| GET | `/api/v1/agent-templates/:slug` | one template with full system prompt |
| POST | `/api/v1/agent-templates/:slug/instantiate` | `{name?,providerId?,modelId?}` → 201 editable agent copy |
| POST | `/api/v1/agents/draft` | `{description,providerSlug?,modelSlug?}` → structured draft for review, **not saved**; 502 `DRAFT_INVALID` if the model returns invalid JSON |
| POST | `/api/v1/agents/playground/stream` | `{agentId}` or `{draft:{systemPrompt,...}}` + `prompt`/`messages` → SSE; usage recorded, no conversation saved |
| POST | `/api/v1/conversations` | `{agentId,title?}` → 201 (own conversations only) |
| GET | `/api/v1/conversations?agentId=&search=` | own list; search matches title or message content |
| GET | `/api/v1/conversations/:id` | conversation + messages (asc) |
| PATCH | `/api/v1/conversations/:id` | `{title}` rename |
| DELETE | `/api/v1/conversations/:id` | deletes conversation + messages |
| POST | `/api/v1/conversations/:id/messages/stream` | `{content}` → SSE `meta`/`delta`/`done`/`error`; history + system prompt sent, user/assistant messages + usage saved, agent status THINKING/WORKING → AVAILABLE (FAILED + error message on provider failure) |

## Implemented in Phase 4 — Virtual Office
Reads are any org member; team writes are MEMBER+ (VIEWER read-only).
Every status/activity value comes from a real DB transition —
`currentActivity` (`chat`|`playground`) is non-null only while the
agent is THINKING/WORKING; there are no progress percentages or
invented current tasks.

| Method | Route | Notes |
|---|---|---|
| GET | `/api/v1/office?includeArchived=` | `{agents,teams,summary,generatedAt}`; agents carry teams, effective provider/model (+`source`), status, currentActivity, lastActivityAt, usage `{calls,successes,failures,successRate,inputTokens,outputTokens,estimatedCost,knownCost,unknownCostRecords}` (cost null if any record unknown) |
| GET | `/api/v1/teams` | teams with leader, members, memberCount, statusSummary |
| POST | `/api/v1/teams` | `{name,description?,instructions?,memberAgentIds?,leaderAgentId?}` → 201; leader must be a member (409 `LEADER_NOT_MEMBER`), archived member → 409 |
| GET | `/api/v1/teams/:id` | one team; 404 cross-org |
| PATCH | `/api/v1/teams/:id` | `{name?,description?,instructions?,leaderAgentId?}` (null clears leader) |
| DELETE | `/api/v1/teams/:id` | deletes team + memberships (agents untouched) |
| POST | `/api/v1/teams/:id/members` | `{agentId,roleInTeam?}` → 201; duplicate → 409 `ALREADY_MEMBER` |
| DELETE | `/api/v1/teams/:id/members/:agentId` | removing the leader clears `leaderAgentId` |
| PUT | `/api/v1/teams/:id/leader` | `{leaderAgentId\|null}`; non-member → 409 |

Socket.IO events (org room only): `connected {organizationId}`;
`office:snapshot` (full office payload) on connect/reconnect and in
reply to client `office:resync`; `agent:status {agentId,status,
activity,isArchived,currentActivity,timestamp}` on real transitions
(activity: `chat|playground|task|created|duplicated|template_created|
archived|restored|updated|version_restored`); `team:updated
{teamId,activity,timestamp}` on team changes. Unauthenticated or
non-member sockets are rejected.

## Orchestration (Phase 5)
All routes org-scoped; writes MEMBER+, reads any member. Creation
preflights the gateway target for every assigned agent: with no
provider connected it returns 409 `NO_PROVIDER_SELECTED` and creates
nothing. Autonomous/supervisor creation runs the planner call and
returns `WAITING_APPROVAL` with the structured plan for review/edit.

| Method | Route | Notes |
|---|---|---|
| POST | `/api/v1/executions` | `{mode,objective,title?,agentId?,agentIds?,teamId?,supervisorAgentId?,subtasks?[{key?,title,instruction,agentId,dependsOn?}],maxAgentCalls,maxSteps,maxRetries,taskTimeoutMs,overallTimeoutMs,tokenBudget,costBudgetUsd,concurrency,retryBackoffMs,requireApprovalBeforeExecution,requireApprovalBeforeCompile,idempotencyKey?}` → 201 execution detail; same idempotencyKey returns existing |
| GET | `/api/v1/executions?status=&limit=` | summaries |
| GET | `/api/v1/executions/:id` | plan, tasks (+dependencies, agent, output/error/attempts), events, usage totals, finalOutput |
| POST | `/api/v1/executions/:id/plan` | regenerate plan (autonomous/supervisor, while WAITING_APPROVAL) |
| PATCH | `/api/v1/executions/:id/plan` | `{subtasks}` edit plan before approval; DAG validated |
| POST | `/api/v1/executions/:id/approve` | approve plan/execution/compile gate and start |
| POST | `/api/v1/executions/:id/start` | idempotent; 409 `APPROVAL_REQUIRED` while waiting |
| POST | `/api/v1/executions/:id/pause` | honoured between steps |
| POST | `/api/v1/executions/:id/resume` | PAUSED → QUEUED + run |
| POST | `/api/v1/executions/:id/cancel` | aborts in-flight provider fetch |
| POST | `/api/v1/executions/:id/tasks/:taskId/retry` | reset failed task (+ dependents cancelled by it) and resume |
| GET | `/api/v1/tasks?status=&limit=` | org task board rows + counts by status |

Budget semantics: maxAgentCalls/maxSteps are claimed atomically
before each model call; token/cost budgets are checked against real
UsageRecords after each call — if a successful call's usage/cost is
unknown while that budget is set, the run stops with
`TOKEN_BUDGET_UNVERIFIABLE` / `COST_BUDGET_UNVERIFIABLE` rather than
inventing numbers. Socket.IO adds `task:updated {taskId,executionId,
status,agentId}` and `execution:updated {executionId,status,mode}`
(org room only); agent activity code `task` while executing.

## Phase 6 — Knowledge + Tools

Knowledge scope access rules: ORGANIZATION = all members/agents;
TEAM = members see, only team agents retrieve; AGENT = members see,
only that agent retrieves; PERSONAL = owner only, and an agent
retrieves it only when the requesting user is the owner. Retrieval
mode is always labeled `lexical` | `semantic` | `hybrid`; embeddings
are JSON vectors + in-app cosine (pgvector probed unavailable in
embedded PostgreSQL, never claimed).

| Method | Route | Notes |
|---|---|---|
| GET/POST | `/api/v1/knowledge-bases` | list visible / create `{name,description,scope,teamId?,agentId?}` |
| PATCH/DELETE | `/api/v1/knowledge-bases/:id` | update scope/name; delete removes documents+files |
| GET/POST | `/api/v1/knowledge-bases/:id/documents` | list / multipart upload `file` (PDF/DOCX/TXT/CSV/XLSX/MD, 10MB) → processed document (READY/FAILED honest) |
| POST | `/api/v1/documents/:id/reprocess` | re-extract/re-chunk/re-embed |
| DELETE | `/api/v1/documents/:id` | removes file + chunks |
| POST | `/api/v1/knowledge/search` | `{query,agentId?,knowledgeBaseId?,limit,mode}` → `{results[{chunkId,documentId,filename,knowledgeBaseName,chunkIndex,page,sheet,score,content}],mode,note?}` |
| GET | `/api/v1/agents/:id/access` | accessible KBs + tool grants for the agent |
| GET | `/api/v1/tools` | registry (builtin + org MCP) with grantedAgentIds + agents |
| POST | `/api/v1/tools/:slug/permissions` | `{agentId,granted}` grant/revoke |
| POST | `/api/v1/tools/:slug/execute` | `{agentId?,input}`; agent runs require a grant; approval tools → 202 pending |
| GET | `/api/v1/tool-calls?status=&agentId=` | recent tool calls |
| POST | `/api/v1/tool-calls/:id/approve` / `/reject` | human approval gate |
| GET/POST | `/api/v1/mcp-servers` | list / register `{name,url,authHeaderName?,authHeaderValue?,requireApproval}` (auth encrypted, SSRF-validated) |
| POST | `/api/v1/mcp-servers/:id/discover` | initialize + tools/list → import `mcp:<server>:<tool>` |
| DELETE | `/api/v1/mcp-servers/:id` | removes server + imported tools |

Chat/playground SSE `done` events and assistant message metadata now
include `sources[]` when knowledge context was used; orchestration
task outputs include `sources[]` likewise.

## Workflows (Phase 7)
Definition JSON: `{nodes:[{key,type,label,config,position:{x,y}}],
edges:[{id,from,to,branch?}], settings:{maxSteps,maxParallel,
overallTimeoutMs}}`. Node types: `manual_trigger`,
`scheduled_trigger` `{cron,timezone,input?}`, `webhook_trigger`
`{requireHmac}`, `agent` `{agentId,promptTemplate,useKnowledge,
preTools?}`, `team_execution` `{teamId,mode,objectiveTemplate,
maxAgentCalls,...budgets}`, `conditional` `{expression}` (safe
evaluator, no eval), `transform` `{operation: template|pick|map|
concat|json_parse|json_stringify, ...}`, `human_approval`
`{message,timeoutMinutes,onTimeout}`, `output` `{template?}`.
Common per-node config: `timeoutMs`, `maxRetries`,
`retryBackoffMs`, `failurePolicy: stop|continue`. Templates use
`{{input.field}}`, `{{node.<key>.output.text}}`, `{{vars.field}}`.
Invalid graphs return 422 `WORKFLOW_INVALID` with `details[]`.
Status: DRAFT (not enabled) / ACTIVE (enabled) / PAUSED (disabled).
Scheduled/webhook triggers only fire while ACTIVE; any workflow can
be run manually for testing. The scheduler is in-process (30s tick,
`WORKFLOW_SCHEDULER_INTERVAL_MS`) with an atomic DB claim on
`nextRunAt`, so concurrent ticks/processes cannot double-fire;
schedules do not fire while the server is down.

| Method | Route | Notes |
|---|---|---|
| GET/POST | `/api/v1/workflows` | list (status/trigger/last+next run/last execution) / create `{name,description,definition}` |
| GET/PATCH/DELETE | `/api/v1/workflows/:id` | detail+versions+runs / update (version snapshot) / delete (409 while runs active) |
| POST | `/api/v1/workflows/:id/duplicate` | copy as DRAFT; webhook token/secret never copied |
| POST | `/api/v1/workflows/:id/enable` / `/disable` | enable computes nextRunAt or generates webhook token (returned once) |
| POST | `/api/v1/workflows/:id/webhook/rotate-token` | new token once; old token invalid immediately |
| POST | `/api/v1/workflows/:id/webhook/secret` | `{generate:true}` (secret once) / `{secret}` / `{clear:true}` |
| GET | `/api/v1/workflows/:id/versions` | version snapshots |
| POST | `/api/v1/workflows/:id/versions/:version/restore` | restore as a new version |
| POST | `/api/v1/workflows/:id/run` | manual run `{input, idempotencyKey?}` → run detail |
| GET | `/api/v1/workflows/:id/runs` | run history |
| GET | `/api/v1/workflow-runs/:runId` | detail: nodeRuns, events, usage, finalOutput |
| POST | `/api/v1/workflow-runs/:runId/pause` / `/resume` / `/cancel` | run controls |
| POST | `/api/v1/workflow-runs/:runId/nodes/:nodeKey/approve` | `{approve, comment}` human approval gate |
| POST | `/api/v1/workflow-runs/:runId/nodes/:nodeKey/retry` | retry a failed node (+ downstream reset) |
| POST | `/api/v1/webhooks/workflows/:id` | webhook trigger: header `x-workflow-token` or Bearer (header only — query-string tokens rejected since Phase 9), optional `x-agenthub-signature: sha256=<hmac of raw body>`, `Idempotency-Key` deduplicates; 256KB cap; 202 `{runId}` (200 duplicate) |

Socket.IO: `workflow:updated` (org room) on run/node transitions.

## SaaS: organizations, members, plans, analytics, audit, notifications, billing (Phase 8)

Roles: OWNER > ADMIN > MEMBER > VIEWER. Viewer is read-only
everywhere (knowledge search and analytics are reads). Member
cannot manage provider credentials, invites, audit, plan or org
settings. Admin cannot grant OWNER or manage OWNER/ADMIN members.
Plan change and billing endpoints are OWNER-only. Active
organization comes from the session JWT and is validated
server-side on every request; switching re-issues the cookie.

| Method | Route | Notes |
|---|---|---|
| GET | `/api/v1/organizations` | my organizations + role + active id |
| POST | `/api/v1/organizations` | create org (seeded starter team/agents), switch to it |
| POST | `/api/v1/organizations/:id/switch` | membership validated server-side |
| PATCH | `/api/v1/organization` | OWNER/ADMIN: name and/or slug (unique, 409 SLUG_TAKEN) |
| GET | `/api/v1/members` | member list with roles |
| GET/POST | `/api/v1/organization/invites` | OWNER/ADMIN; create returns `inviteToken`+`invitePath` ONCE, `emailProviderConnected:false` (no email sent — share the link) |
| POST | `/api/v1/organization/invites/:id/resend` | rotates token, new link once |
| POST | `/api/v1/organization/invites/:id/revoke` | revoke pending invite |
| GET | `/api/v1/invites/:token` | public preview (org, email, role, status, expiry) |
| POST | `/api/v1/invites/:token/accept` | existing user must be logged in with matching email (409 LOGIN_REQUIRED / 403 mismatch); new user sends `{name,password}`; switches session to the org |
| PATCH | `/api/v1/members/:id/role` | last-owner demotion 409 LAST_OWNER |
| DELETE | `/api/v1/members/:id` | remove member (not self; use leave) |
| POST | `/api/v1/organization/leave` | last owner blocked; switches to next org or clears session |
| POST | `/api/v1/organization/transfer-ownership` | OWNER only; actor becomes ADMIN |
| GET | `/api/v1/plans` | FREE/PRO/TEAM catalog, planned prices, `purchasable:false` |
| GET | `/api/v1/plan` | current plan, subscription, period (calendar month UTC), usage + limits with 80% `warning`/`exceeded` |
| PATCH | `/api/v1/plan` | OWNER-only manual/trial change `{plan, planSource?, trialDays?}`, no payment; downgrade over limits 409 PLAN_DOWNGRADE_BLOCKED + `overLimits`, nothing deleted |
| GET | `/api/v1/billing` | `billingConnected:false` status |
| POST | `/api/v1/billing/checkout` / `/portal` / `/webhook` | honest `501 BILLING_NOT_CONNECTED` (see docs/BILLING.md) |
| GET | `/api/v1/analytics?from&to&granularity=day\|month` | totals, series, byProvider/byModel/byAgent/byTeam, top agents/models, executions/workflowRuns; unknown cost: `estimatedCost:null` + `knownCost` + `unknownCostRecords`; team attribution double-count rule in `teamAttributionNote` |
| GET | `/api/v1/audit-logs?action&actorId&from&to&page&limit` | OWNER/ADMIN only, paginated |
| GET | `/api/v1/notifications?unreadOnly&limit` | own notifications + unreadCount |
| PATCH | `/api/v1/notifications/:id/read` | own only |
| POST | `/api/v1/notifications/read-all` | mark all own read |

Plan limits are enforced at creation/call sites (members incl.
pending invites, agents, teams, workflows, documents + storage
bytes, monthly AI calls, monthly tokens, monthly executions +
workflow runs) with `402 {error:{code:'PLAN_LIMIT', details:
{limit,current,max,plan}}}`. Monthly counters come from real
UsageRecords/executions for the calendar month UTC. AI token
preflight blocks when recorded tokens already reach the cap (a
single call may push slightly past; the next call is blocked —
provider tokens are never predicted/invented).

## Planned (do not exist yet)
Phase 9: QA/deployment hardening (see docs/ROADMAP.md). Real
billing (docs/BILLING.md) needs Waha's provider approval first.
