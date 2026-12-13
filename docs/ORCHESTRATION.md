# Orchestration Design (Phase 5)

Modes: individual, manual team, sequential, parallel, autonomous,
supervisor+workers. Autonomous pipeline: objective → analysis → required
skills → agent selection → structured plan (subtasks + dependencies) →
budget check → execute (independent branches in parallel, dependents wait)
→ explicit output hand-off → supervisor review → conflict/missing-info
resolution → compiled deliverable → optional human approval.

Execution engine: DB-backed queue. `Execution` rows are claimed with
`SELECT … FOR UPDATE SKIP LOCKED`; `idempotencyKey` prevents duplicates;
in-process workers run steps; every transition writes `ExecutionEvent`,
updates `Agent.status`, and emits to the Socket.IO org room. Controls:
max agent calls, max steps, max retries, timeout, token budget, cost
budget, pause/resume, cancellation checked between steps, approval gates.
Hard rule: no unbounded loops, no agent spawning agents outside the plan.
Redis/BullMQ only if scale demands it later.

Status (2026-12-13): **implemented, Phase 5 exit gate PASS.**
Engine in `server/src/lib/orchestration.js`, API in
`server/src/routes/orchestration.js`, UI in `client/src/tasks.jsx`.
Claiming is atomic status transitions in PostgreSQL (task
PENDING/QUEUED → RUNNING, execution QUEUED → RUNNING) rather than
raw `SELECT … FOR UPDATE SKIP LOCKED` — same no-double-execution
guarantee through Prisma. Autonomous/supervisor plans are previewed
and editable before approval; a compile task (supervisor or pool
leader) reviews outputs into the final deliverable. Unknown
token/cost usage under a configured budget stops the run
(`*_BUDGET_UNVERIFIABLE`) instead of estimating. Verified: Phase 5
tests 13/13 + Phase 1–4 regression 34/34 (mocked provider fetch,
embedded PostgreSQL), client build, live no-provider smoke. A live
multi-agent run still needs Waha's own provider key in the UI.
