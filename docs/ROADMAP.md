# AgentHub — Roadmap

| Phase | Scope | Gate |
|---|---|---|
| 0 | Technical analysis + docs | This document set |
| 1 ✅ PASS | Foundation: setup, design system, nav, auth, dashboard, DB, API foundation, Team Room (real agents), Agents list/detail, Models registry (not connected), Settings (persisted) | Tests green, build green — **this delivery** |
| 2 ✅ PASS | AI Gateway: BYOK connect/validate, encrypted credentials, model catalog refresh, generate+stream, usage recording | Real response with Waha's own key |
| 3 ✅ PASS | Agent management: builder (simple+advanced), 30 templates, test playground, individual chat | Create agent → chat with real model |
| 4 ✅ PASS | Virtual office polish: desk layout, grid/list/board, live status via Socket.IO | Status reflects real execution |
| 5 ✅ PASS | Orchestration: planner, sequential/parallel/autonomous, budgets, cancel/pause, task board, logs | Multi-agent objective completes within budget |
| 6 ✅ PASS | Tools + knowledge: uploads, extraction, chunking, pgvector RAG, tool permissions, initial MCP | Agent answers from uploaded doc with sources |
| 7 ✅ PASS | Workflows: engine + basic editor, triggers, logs | Saved workflow executes end-to-end |
| 8 ✅ PASS | SaaS readiness: orgs/roles UI, usage limits, billing preparation | Limits enforced; billing only with approval |
| 9 ✅ PASS | QA: functional/API/security/perf/responsive audits, deployment readiness (no deploy) | Acceptance 14 PASS / 3 PARTIAL / 3 UNVERIFIED-LIVE, 0 FAIL — see docs/QA_REPORT.md |

Each phase needs Waha's go-ahead before starting; no push/deploy/card/keys
without separate approval.
