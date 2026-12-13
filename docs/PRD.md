# AgentHub — Product Requirements (summary)

**Vision:** a virtual company where specialized AI agents work as digital
employees: users connect their own AI models (BYOK), build agents and teams,
and delegate objectives in Manual or Autonomous mode with full visibility,
budgets and approval control.

**Users:** solo founders / small teams (first user: Waha, with his existing
8-specialist Team Room roster) who want multi-model access without paying
for many separate AI subscriptions.

**Core value:** one workforce UI over many providers; orchestration that is
structured (plan → dependencies → review → deliverable), not parallel chat
bubbles; honest usage/cost accounting; Arabic/French/English + RTL.

**MVP (Phases 1–5):** auth + orgs, BYOK provider gateway (OpenRouter first),
agent builder + templates, Team Room with real statuses, orchestration
(sequential/parallel/autonomous with budgets), task monitoring.
**Later:** tools/MCP + knowledge/RAG (6), workflows (7), SaaS billing (8),
hardening/QA (9).

**Non-goals for MVP:** platform-paid AI keys, code sandbox, browser
automation, marketplace payments, mobile apps.

**Success criteria:** the 20 acceptance tests in the master prompt, phased
in `docs/CHECKLIST.md`. Phase 1 covers #1 (register/login), #13 partially
(office shows real stored states; live execution states arrive Phase 5),
#17 (no credentials exist yet to leak; encryption design in Phase 2),
#18 (org isolation, tested), #19 (responsive UI), #20 (no dead buttons —
only working routes exist).
