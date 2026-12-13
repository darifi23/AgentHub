# Database

Canonical: PostgreSQL via `server/prisma/schema.prisma` (34 models).
Local dev without Docker/system PostgreSQL: `npm --prefix server run db:dev`
starts an embedded PostgreSQL (real binaries via npm, dev-only, run as a
normal non-root user), or set `DATABASE_URL` to any PostgreSQL (free
Neon/Supabase tier works). One schema only — no SQLite variant.

```mermaid
erDiagram
  User ||--o{ Membership : has
  Organization ||--o{ Membership : has
  Organization ||--o{ Agent : owns
  Organization ||--o{ Team : owns
  Organization ||--o{ ProviderCredential : owns
  AIProvider ||--o{ AIModel : offers
  AIProvider ||--o{ ProviderCredential : "connected via"
  Agent ||--o{ AgentVersion : versions
  Team ||--o{ TeamMember : contains
  Agent ||--o{ TeamMember : "member of"
  Agent |o--o{ Team : leads
  Organization ||--o{ Conversation : owns
  Conversation ||--o{ Message : contains
  Organization ||--o{ Task : owns
  Task ||--o{ Task : "parent/children"
  Task ||--o{ TaskDependency : depends
  Task ||--o{ Execution : runs
  Agent ||--o{ Execution : performs
  Execution ||--o{ ExecutionEvent : logs
  Tool ||--o{ AgentToolPermission : granted
  Agent ||--o{ AgentToolPermission : "may use"
  Organization ||--o{ Workflow : owns
  Workflow ||--o{ WorkflowNode : contains
  Workflow ||--o{ WorkflowExecution : runs
  Organization ||--o{ KnowledgeBase : owns
  KnowledgeBase ||--o{ Document : contains
  Document ||--o{ DocumentChunk : chunks
  Organization ||--o{ UsageRecord : records
  User ||--o{ Notification : receives
  Organization ||--o{ AuditLog : audits
  Organization ||--|| Subscription : has
  Organization ||--o{ OrganizationInvite : invites
  User ||--o{ OrganizationInvite : "sent by"
```

Phase 8: `OrganizationInvite` (email, role, SHA-256 `tokenHash`
unique — raw token never stored, `expiresAt`, `acceptedAt/By`,
`revokedAt`); `Subscription` gained lifecycle fields (`plan`
FREE/PRO/TEAM, `status`, `planSource` manual/trial, nullable
`billingProvider`/`externalCustomerId`/`externalSubscriptionId`,
period/trial dates, `cancelAtPeriodEnd` — external ids stay null
until real billing is approved, see `docs/BILLING.md`);
`Notification` gained `data` JSON + `readAt`; `Membership`
`updatedAt`; extra `AuditLog` indexes for the viewer.

Conventions: UUID PKs (`@db.Uuid`), `organizationId` on every tenant row,
enums for statuses/roles, `Json` (JSONB) for flexible config, `Decimal(12,6)`
for money (never floats), nullable `estimatedCost` (null = unknown),
indexes on `(organizationId,status)`, `(organizationId,createdAt)` paths,
unique constraints for memberships/team members/credentials/dependencies,
`Execution.idempotencyKey` unique for safe retries. `DocumentChunk.embedding`
is JSON until the Phase 6 pgvector migration. Migrations: use
`prisma migrate dev` once a persistent dev DB exists; Phase 1 used
`db push` against embedded PostgreSQL for verification.
