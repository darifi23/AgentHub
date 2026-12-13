// Phase 5 — Orchestration API. Objectives become Executions with real
// Task rows; all model work runs through the Phase 2 gateway in the
// DB-backed engine (lib/orchestration.js). Creation preflights the
// gateway target for every assigned agent, so with no provider connected
// the caller gets a clear 409 and nothing is created or executed.
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { resolveGatewayTarget, GatewayError } from '../lib/gateway.js';
import { ProviderError } from '../lib/providers/index.js';
import {
  OrchestrationError, validateDag, generatePlan, persistPlanTasks,
  startExecution, requestCancel, usageTotals, executionEvent,
} from '../lib/orchestration.js';
import { emitExecutionUpdated, emitTaskUpdated } from '../lib/realtime.js';
import { assertWithinLimit } from '../lib/plans.js';

const router = Router();
router.use(requireAuth);
const members = requireRole('OWNER', 'ADMIN', 'MEMBER');
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const fetchImpl = (req) => req.app.locals.fetchImpl || globalThis.fetch;
const orgId = (req) => req.organization.id;

function handleError(err, res, next) {
  if (err instanceof ProviderError) {
    return res.status(err.httpStatus).json({
      error: { code: `PROVIDER_${err.code}`, message: err.message, provider: err.provider, retryable: err.retryable },
    });
  }
  if (err instanceof GatewayError || err instanceof OrchestrationError) {
    return res.status(err.httpStatus || 400).json({ error: { code: err.code, message: err.message } });
  }
  return next(err);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { handleError(err, res, next); }
};

async function audit(req, action, execution, metadata = {}) {
  await prisma.auditLog.create({
    data: {
      organizationId: orgId(req), userId: req.user.id, action,
      entity: 'Execution', entityId: execution.id,
      metadata: { mode: execution.mode, ...metadata },
    },
  }).catch(() => {});
}

const subtaskSchema = z.object({
  key: z.string().trim().min(1).max(60).optional(),
  title: z.string().trim().min(1).max(200),
  instruction: z.string().trim().min(1).max(8000),
  agentId: z.string().uuid(),
  dependsOn: z.array(z.string().max(60)).max(20).default([]),
}).strict();

const createSchema = z.object({
  mode: z.enum(['individual', 'manual', 'sequential', 'parallel', 'autonomous', 'supervisor']),
  title: z.string().trim().min(1).max(200).optional(),
  objective: z.string().trim().min(3).max(8000),
  agentId: z.string().uuid().optional(),
  agentIds: z.array(z.string().uuid()).max(20).default([]),
  teamId: z.string().uuid().optional(),
  supervisorAgentId: z.string().uuid().optional(),
  subtasks: z.array(subtaskSchema).max(30).default([]),
  providerSlug: z.string().min(1).optional(),
  modelSlug: z.string().min(1).optional(),
  maxAgentCalls: z.number().int().min(1).max(100).default(20),
  maxSteps: z.number().int().min(1).max(50).default(20),
  maxRetries: z.number().int().min(0).max(5).default(1),
  taskTimeoutMs: z.number().int().min(50).max(600000).default(120000),
  overallTimeoutMs: z.number().int().min(200).max(3600000).default(900000),
  tokenBudget: z.number().int().min(1).max(10000000).nullable().default(null),
  costBudgetUsd: z.number().positive().max(10000).nullable().default(null),
  concurrency: z.number().int().min(1).max(10).default(3),
  retryBackoffMs: z.number().int().min(0).max(10000).default(500),
  requireApprovalBeforeExecution: z.boolean().default(false),
  requireApprovalBeforeCompile: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
}).strict();

const agentInclude = {
  provider: { select: { slug: true } }, model: { select: { slug: true } },
};

async function loadAgents(req, ids) {
  const unique = [...new Set(ids)];
  const agents = await prisma.agent.findMany({
    where: { id: { in: unique }, organizationId: orgId(req) },
    include: agentInclude,
  });
  if (agents.length !== unique.length) {
    throw new OrchestrationError('AGENT_NOT_FOUND',
      'One or more selected agents were not found in your organization', 404);
  }
  for (const agent of agents) {
    if (agent.isArchived) {
      throw new OrchestrationError('AGENT_ARCHIVED',
        `Agent "${agent.name}" is archived and cannot execute tasks`, 409);
    }
    if (agent.permissions?.canChat === false) {
      throw new OrchestrationError('AGENT_DISABLED',
        `Agent "${agent.name}" has execution disabled in its permissions`, 403);
    }
  }
  const byId = new Map(agents.map((a) => [a.id, a]));
  return unique.map((id) => byId.get(id));
}

// Every assigned agent must resolve to a connected provider/model before
// anything is persisted — no provider, no fake execution.
async function preflight(req, agents, data) {
  const seen = new Set();
  for (const agent of agents) {
    const providerSlug = agent.provider?.slug || data.providerSlug;
    const modelSlug = agent.model?.slug || data.modelSlug;
    const key = `${providerSlug || ''}|${modelSlug || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await resolveGatewayTarget(req.organization, { providerSlug, modelSlug });
  }
}

async function executionDetail(req, id) {
  const execution = await prisma.execution.findFirst({
    where: { id, organizationId: orgId(req) },
    include: {
      agent: { select: { id: true, name: true, role: true, avatar: true, status: true } },
      tasks: {
        where: { kind: { in: ['subtask', 'compile'] } },
        orderBy: { sortOrder: 'asc' },
        include: {
          assignedAgent: {
            select: { id: true, name: true, role: true, avatar: true, status: true },
          },
          dependencies: { select: { dependsOnTaskId: true } },
        },
      },
      events: { orderBy: { createdAt: 'asc' }, take: 500 },
    },
  });
  if (!execution) throw new OrchestrationError('NOT_FOUND', 'Execution not found', 404);
  const usage = await usageTotals(execution.id);
  return {
    execution: {
      ...execution,
      tasks: execution.tasks.map((t) => ({
        ...t,
        budgetCost: t.budgetCost === null ? null : Number(t.budgetCost),
        dependsOnTaskIds: t.dependencies.map((d) => d.dependsOnTaskId),
        dependencies: undefined,
      })),
      usage,
    },
  };
}

const summaryOf = (e) => ({
  id: e.id, title: e.title, objective: e.objective, mode: e.mode,
  status: e.status, error: e.error, errorCode: e.errorCode,
  agentCallsUsed: e.agentCallsUsed, stepsUsed: e.stepsUsed,
  config: e.config, plan: e.plan, finalOutput: e.finalOutput,
  taskCount: e._count?.tasks ?? undefined,
  createdAt: e.createdAt, startedAt: e.startedAt, finishedAt: e.finishedAt,
});

router.post('/executions', members, limiter, wrap(async (req, res) => {
  const data = createSchema.parse(req.body);
  const config = {
    maxAgentCalls: data.maxAgentCalls, maxSteps: data.maxSteps,
    maxRetries: data.maxRetries, taskTimeoutMs: data.taskTimeoutMs,
    overallTimeoutMs: data.overallTimeoutMs, tokenBudget: data.tokenBudget,
    costBudgetUsd: data.costBudgetUsd,
    concurrency: data.mode === 'sequential' ? 1 : data.concurrency,
    retryBackoffMs: data.retryBackoffMs,
    requireApprovalBeforeExecution: data.requireApprovalBeforeExecution,
    requireApprovalBeforeCompile: data.requireApprovalBeforeCompile,
    approvedCompile: false, approvalStage: null,
    teamId: data.teamId ?? null,
    supervisorAgentId: data.supervisorAgentId ?? null,
    providerSlug: data.providerSlug ?? null, modelSlug: data.modelSlug ?? null,
  };

  // Idempotent create: same key returns the existing execution.
  if (data.idempotencyKey) {
    const existing = await prisma.execution.findUnique({
      where: { idempotencyKey: data.idempotencyKey },
    });
    if (existing) {
      if (existing.organizationId !== orgId(req)) {
        throw new OrchestrationError('IDEMPOTENCY_CONFLICT',
          'This idempotency key is already in use', 409);
      }
      return res.status(200).json(await executionDetail(req, existing.id));
    }
  }

  // Resolve team / pool / supervisor.
  let team = null;
  let pool = [];
  if (data.teamId) {
    team = await prisma.team.findFirst({
      where: { id: data.teamId, organizationId: orgId(req) },
      include: { members: { include: { agent: { include: agentInclude } } } },
    });
    if (!team) throw new OrchestrationError('TEAM_NOT_FOUND', 'Team not found', 404);
    pool = team.members.map((m) => m.agent).filter((a) => !a.isArchived);
  }
  if (data.agentIds.length) pool = await loadAgents(req, data.agentIds);
  let supervisor = null;
  const supervisorId = data.supervisorAgentId
    || (data.mode === 'supervisor' ? team?.leaderAgentId : null);
  if (supervisorId) [supervisor] = await loadAgents(req, [supervisorId]);
  if (data.mode === 'supervisor' && !supervisor) {
    throw new OrchestrationError('SUPERVISOR_REQUIRED',
      'Supervisor mode needs a supervisor agent (or a team with a leader)', 400);
  }
  if (supervisor && !pool.some((a) => a.id === supervisor.id)) pool = [supervisor, ...pool];

  // Build subtasks per mode.
  let subtasks = [];
  let compileAgentId = null;
  const needsPlan = ['autonomous', 'supervisor'].includes(data.mode);
  if (data.mode === 'individual') {
    const agentId = data.agentId || data.agentIds[0];
    if (!agentId) throw new OrchestrationError('AGENT_REQUIRED', 'Individual mode needs agentId', 400);
    const [agent] = await loadAgents(req, [agentId]);
    pool = [agent];
    subtasks = [{
      key: 'task-1', title: data.title || 'Objective',
      instruction: data.objective, agentId: agent.id, dependsOn: [],
    }];
  } else if (['manual', 'sequential', 'parallel'].includes(data.mode)) {
    if (data.subtasks.length) {
      subtasks = data.subtasks.map((st, i) => ({
        key: st.key || `task-${i + 1}`, title: st.title,
        instruction: st.instruction, agentId: st.agentId,
        dependsOn: data.mode === 'parallel' ? [] : st.dependsOn,
      }));
      if (data.mode === 'sequential' && subtasks.every((s) => s.dependsOn.length === 0)) {
        subtasks = subtasks.map((s, i) => ({
          ...s, dependsOn: i === 0 ? [] : [subtasks[i - 1].key],
        }));
      }
    } else if (pool.length) {
      subtasks = pool.map((agent, i) => ({
        key: `task-${i + 1}`,
        title: `${agent.role} — stage ${i + 1}`,
        instruction: data.mode === 'sequential'
          ? `Work on the objective from your specialty (${agent.role}). Use the previous stage output when provided, improve/extend it, and hand off a complete result.`
          : `Work on the objective independently from your specialty (${agent.role}). Produce your complete contribution.`,
        agentId: agent.id,
        dependsOn: data.mode === 'sequential' && i > 0 ? [`task-${i}`] : [],
      }));
    } else {
      throw new OrchestrationError('SUBTASKS_REQUIRED',
        'Provide subtasks, agentIds, or a team for this mode', 400);
    }
    validateDag(subtasks);
    pool = await loadAgents(req, subtasks.map((s) => s.agentId));
  } else if (needsPlan) {
    if (!pool.length) {
      pool = await prisma.agent.findMany({
        where: { organizationId: orgId(req), isArchived: false },
        include: agentInclude, orderBy: { createdAt: 'asc' }, take: 20,
      });
      pool = pool.filter((a) => a.permissions?.canChat !== false);
    }
    if (!pool.length) {
      throw new OrchestrationError('NO_AGENTS', 'No available agents to plan with', 409);
    }
    compileAgentId = supervisor?.id || team?.leaderAgentId || pool[0].id;
  }
  if (subtasks.length + (compileAgentId ? 1 : 0) > data.maxSteps) {
    throw new OrchestrationError('PLAN_INVALID',
      `Plan needs more steps than maxSteps=${data.maxSteps}`, 422);
  }

  // Preflight every agent that will call a model (planner included).
  const preflightAgents = needsPlan
    ? [...new Map([...(supervisor ? [supervisor] : []), ...pool].map((a) => [a.id, a])).values()]
    : pool;
  await preflight(req, preflightAgents, data);
  await assertWithinLimit(orgId(req), 'monthlyExecutions', 1); // Phase 8 plan limit

  const idempotencyKey = data.idempotencyKey
    || `exec-${orgId(req)}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const root = await prisma.task.create({
    data: {
      organizationId: orgId(req), teamId: data.teamId ?? null,
      title: data.title || data.objective.slice(0, 120),
      description: data.objective, status: 'QUEUED', mode: data.mode,
      kind: 'objective', key: '__root', input: { objective: data.objective },
    },
  });
  let execution;
  try {
    execution = await prisma.execution.create({
      data: {
        organizationId: orgId(req), taskId: root.id,
        agentId: supervisor?.id ?? null, createdById: req.user.id,
        title: data.title || data.objective.slice(0, 120),
        objective: data.objective, mode: data.mode,
        status: 'QUEUED', idempotencyKey, config,
      },
    });
  } catch (err) {
    await prisma.task.delete({ where: { id: root.id } }).catch(() => {});
    if (err.code === 'P2002' && data.idempotencyKey) {
      const existing = await prisma.execution.findUnique({
        where: { idempotencyKey: data.idempotencyKey },
      });
      if (existing?.organizationId === orgId(req)) {
        return res.status(200).json(await executionDetail(req, existing.id));
      }
    }
    throw err;
  }
  await prisma.task.update({ where: { id: root.id }, data: { executionId: execution.id } });
  await audit(req, 'execution.created', execution);
  await executionEvent(execution, 'execution.created', `Objective created (${data.mode})`);

  try {
    if (needsPlan) {
      const plan = await generatePlan({
        organization: req.organization, fetchImpl: fetchImpl(req),
        execution, pool, supervisor,
      });
      await persistPlanTasks(execution, plan.subtasks, { compileAgentId });
      execution = await prisma.execution.update({
        where: { id: execution.id },
        data: {
          plan: { summary: plan.summary, subtasks: plan.subtasks, compileAgentId },
          status: 'WAITING_APPROVAL',
          config: { ...config, approvalStage: 'plan' },
        },
      });
      await executionEvent(execution, 'execution.planned',
        `Plan ready: ${plan.subtasks.length} subtasks — waiting for approval`);
    } else {
      await persistPlanTasks(execution, subtasks, {});
      if (data.requireApprovalBeforeExecution) {
        execution = await prisma.execution.update({
          where: { id: execution.id },
          data: {
            status: 'WAITING_APPROVAL',
            config: { ...config, approvalStage: 'execution' },
          },
        });
        await executionEvent(execution, 'execution.waiting_approval',
          'Waiting for human approval before execution');
      }
    }
  } catch (err) {
    // Planning failed (provider/budget/plan): keep the execution as an
    // honest FAILED record with no subtask results invented.
    execution = await prisma.execution.update({
      where: { id: execution.id },
      data: {
        status: 'FAILED', error: err.message, errorCode: err.code || 'PLAN_FAILED',
        finishedAt: new Date(),
      },
    });
    await executionEvent(execution, 'execution.failed', err.message);
    emitExecutionUpdated(orgId(req), execution);
    return res.status(err.httpStatus || 502).json({
      error: { code: err.code || 'PLAN_FAILED', message: err.message },
      ...(await executionDetail(req, execution.id)),
    });
  }

  emitExecutionUpdated(orgId(req), execution);
  if (execution.status === 'QUEUED') {
    // Fire-and-forget in-process runner; progress via socket + polling.
    startExecution(execution.id, { organization: req.organization, fetchImpl: fetchImpl(req) });
  }
  return res.status(201).json(await executionDetail(req, execution.id));
}));

router.get('/executions', wrap(async (req, res) => {
  const q = z.object({
    status: z.enum(['QUEUED', 'RUNNING', 'PAUSED', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }).strict().parse(req.query);
  const executions = await prisma.execution.findMany({
    where: { organizationId: orgId(req), ...(q.status ? { status: q.status } : {}) },
    orderBy: { createdAt: 'desc' }, take: q.limit,
    include: { _count: { select: { tasks: true } } },
  });
  res.json({ executions: executions.map(summaryOf) });
}));

async function loadExecution(req) {
  const execution = await prisma.execution.findFirst({
    where: { id: req.params.id, organizationId: orgId(req) },
  });
  if (!execution) throw new OrchestrationError('NOT_FOUND', 'Execution not found', 404);
  return execution;
}

router.get('/executions/:id', wrap(async (req, res) => {
  res.json(await executionDetail(req, req.params.id));
}));

// Re-plan (autonomous/supervisor, before approval) or edit the plan.
router.post('/executions/:id/plan', members, limiter, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (!['autonomous', 'supervisor'].includes(execution.mode)) {
    throw new OrchestrationError('PLAN_NOT_SUPPORTED', 'Only autonomous/supervisor executions are planned by a model', 409);
  }
  if (execution.status !== 'WAITING_APPROVAL') {
    throw new OrchestrationError('PLAN_LOCKED', 'Plan can only change while waiting for approval', 409);
  }
  const cfg = execution.config || {};
  let pool;
  if (cfg.teamId) {
    const team = await prisma.team.findFirst({
      where: { id: cfg.teamId, organizationId: orgId(req) },
      include: { members: { include: { agent: { include: agentInclude } } } },
    });
    pool = (team?.members || []).map((m) => m.agent).filter((a) => !a.isArchived);
  } else {
    pool = await prisma.agent.findMany({
      where: { organizationId: orgId(req), isArchived: false },
      include: agentInclude, orderBy: { createdAt: 'asc' }, take: 20,
    });
  }
  let supervisor = null;
  if (execution.agentId) [supervisor] = await loadAgents(req, [execution.agentId]);
  if (supervisor && !pool.some((a) => a.id === supervisor.id)) pool = [supervisor, ...pool];
  const plan = await generatePlan({
    organization: req.organization, fetchImpl: fetchImpl(req), execution, pool, supervisor,
  });
  const compileAgentId = execution.plan?.compileAgentId || supervisor?.id || pool[0].id;
  await persistPlanTasks(execution, plan.subtasks, { compileAgentId });
  const updated = await prisma.execution.update({
    where: { id: execution.id },
    data: { plan: { summary: plan.summary, subtasks: plan.subtasks, compileAgentId } },
  });
  await executionEvent(updated, 'execution.planned', `Plan regenerated: ${plan.subtasks.length} subtasks`);
  await audit(req, 'execution.replanned', updated);
  res.json(await executionDetail(req, execution.id));
}));

router.patch('/executions/:id/plan', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (execution.status !== 'WAITING_APPROVAL') {
    throw new OrchestrationError('PLAN_LOCKED', 'Plan can only be edited while waiting for approval', 409);
  }
  const data = z.object({
    subtasks: z.array(subtaskSchema.extend({
      key: z.string().trim().min(1).max(60),
    })).min(1).max(30),
  }).strict().parse(req.body);
  validateDag(data.subtasks);
  await loadAgents(req, data.subtasks.map((s) => s.agentId));
  const compileAgentId = execution.plan?.compileAgentId || null;
  if (data.subtasks.length + (compileAgentId ? 1 : 0) > (execution.config?.maxSteps ?? 20)) {
    throw new OrchestrationError('PLAN_INVALID', 'Edited plan exceeds maxSteps', 422);
  }
  await persistPlanTasks(execution, data.subtasks, { compileAgentId });
  const updated = await prisma.execution.update({
    where: { id: execution.id },
    data: {
      plan: {
        summary: execution.plan?.summary || '', subtasks: data.subtasks, compileAgentId,
      },
    },
  });
  await executionEvent(updated, 'execution.plan_edited', 'Plan edited by user');
  await audit(req, 'execution.plan_edited', updated);
  res.json(await executionDetail(req, execution.id));
}));

router.post('/executions/:id/approve', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (execution.status !== 'WAITING_APPROVAL') {
    throw new OrchestrationError('NOT_WAITING_APPROVAL',
      `Execution is ${execution.status}, not waiting for approval`, 409);
  }
  const cfg = { ...(execution.config || {}) };
  if (cfg.approvalStage === 'compile') {
    cfg.approvedCompile = true;
    await prisma.task.updateMany({
      where: { executionId: execution.id, kind: 'compile', status: 'WAITING_APPROVAL' },
      data: { status: 'QUEUED' },
    });
  }
  cfg.approvalStage = null;
  const updated = await prisma.execution.update({
    where: { id: execution.id },
    data: { status: 'QUEUED', config: cfg, approvedAt: new Date(), pauseRequested: false },
  });
  await executionEvent(updated, 'execution.approved', 'Approved by user');
  await audit(req, 'execution.approved', updated);
  emitExecutionUpdated(orgId(req), updated);
  startExecution(execution.id, { organization: req.organization, fetchImpl: fetchImpl(req) });
  res.json(await executionDetail(req, execution.id));
}));

router.post('/executions/:id/start', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (execution.status === 'WAITING_APPROVAL') {
    throw new OrchestrationError('APPROVAL_REQUIRED',
      'Execution is waiting for human approval — approve it first', 409);
  }
  if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(execution.status)) {
    throw new OrchestrationError('EXECUTION_FINISHED',
      `Execution already ${execution.status.toLowerCase()}`, 409);
  }
  if (execution.status === 'PAUSED') {
    await prisma.execution.update({
      where: { id: execution.id }, data: { status: 'QUEUED', pauseRequested: false },
    });
  }
  // Idempotent: starting a running execution is a no-op.
  startExecution(execution.id, { organization: req.organization, fetchImpl: fetchImpl(req) });
  res.json(await executionDetail(req, execution.id));
}));

router.post('/executions/:id/pause', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (!['RUNNING', 'QUEUED'].includes(execution.status)) {
    throw new OrchestrationError('NOT_RUNNING',
      `Only a running or queued execution can pause (now ${execution.status})`, 409);
  }
  if (execution.status === 'QUEUED') {
    const updated = await prisma.execution.update({
      where: { id: execution.id }, data: { status: 'PAUSED', pauseRequested: false },
    });
    await executionEvent(updated, 'execution.paused', 'Paused before start');
    emitExecutionUpdated(orgId(req), updated);
  } else {
    // Runner honours this between steps; in-flight calls finish.
    await prisma.execution.update({
      where: { id: execution.id }, data: { pauseRequested: true },
    });
    await executionEvent(execution, 'execution.pause_requested', 'Pause requested');
  }
  await audit(req, 'execution.pause_requested', execution);
  res.json(await executionDetail(req, execution.id));
}));

router.post('/executions/:id/resume', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (execution.status !== 'PAUSED') {
    throw new OrchestrationError('NOT_PAUSED',
      `Only a paused execution can resume (now ${execution.status})`, 409);
  }
  const updated = await prisma.execution.update({
    where: { id: execution.id },
    data: { status: 'QUEUED', pauseRequested: false },
  });
  await executionEvent(updated, 'execution.resumed', 'Resumed by user');
  await audit(req, 'execution.resumed', updated);
  emitExecutionUpdated(orgId(req), updated);
  startExecution(execution.id, { organization: req.organization, fetchImpl: fetchImpl(req) });
  res.json(await executionDetail(req, execution.id));
}));

router.post('/executions/:id/cancel', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(execution.status)) {
    throw new OrchestrationError('EXECUTION_FINISHED',
      `Execution already ${execution.status.toLowerCase()}`, 409);
  }
  await audit(req, 'execution.cancel_requested', execution);
  await requestCancel(execution);
  res.json(await executionDetail(req, execution.id));
}));

router.post('/executions/:id/tasks/:taskId/retry', members, wrap(async (req, res) => {
  const execution = await loadExecution(req);
  const task = await prisma.task.findFirst({
    where: { id: req.params.taskId, executionId: execution.id, organizationId: orgId(req) },
  });
  if (!task) throw new OrchestrationError('NOT_FOUND', 'Task not found', 404);
  if (task.status !== 'FAILED') {
    throw new OrchestrationError('TASK_NOT_FAILED',
      `Only a failed task can be retried (now ${task.status})`, 409);
  }
  // Reset this task and anything cancelled because it failed.
  await prisma.task.update({
    where: { id: task.id },
    data: { status: 'QUEUED', error: null, completedAt: null, attempts: 0 },
  });
  const blocked = await prisma.task.findMany({
    where: {
      executionId: execution.id, status: 'CANCELLED',
      error: 'A prerequisite subtask failed',
    },
  });
  for (const t of blocked) {
    const updated = await prisma.task.update({
      where: { id: t.id }, data: { status: 'PENDING', error: null, completedAt: null },
    });
    emitTaskUpdated(orgId(req), updated);
  }
  const updated = await prisma.execution.update({
    where: { id: execution.id },
    data: {
      status: 'QUEUED', error: null, errorCode: null, finishedAt: null,
      cancelRequested: false, pauseRequested: false,
      attempt: { increment: 1 },
    },
  });
  await executionEvent(updated, 'task.retry_requested',
    `Retry requested for "${task.title}"`, { taskId: task.id });
  await audit(req, 'execution.task_retry', updated, { taskId: task.id });
  emitExecutionUpdated(orgId(req), updated);
  startExecution(execution.id, { organization: req.organization, fetchImpl: fetchImpl(req) });
  res.json(await executionDetail(req, execution.id));
}));

// Task board data across the org (real rows only; empty is honest).
router.get('/tasks', wrap(async (req, res) => {
  const q = z.object({
    status: z.enum(['PENDING', 'QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  }).strict().parse(req.query);
  const tasks = await prisma.task.findMany({
    where: {
      organizationId: orgId(req), kind: { in: ['subtask', 'compile'] },
      ...(q.status ? { status: q.status } : {}),
    },
    orderBy: { createdAt: 'desc' }, take: q.limit,
    include: {
      assignedAgent: { select: { id: true, name: true, role: true, avatar: true, status: true } },
      executionRef: { select: { id: true, title: true, mode: true, status: true } },
      dependencies: { select: { dependsOnTaskId: true } },
    },
  });
  const counts = await prisma.task.groupBy({
    by: ['status'],
    where: { organizationId: orgId(req), kind: { in: ['subtask', 'compile'] } },
    _count: true,
  });
  res.json({
    tasks: tasks.map((t) => ({
      ...t, budgetCost: t.budgetCost === null ? null : Number(t.budgetCost),
      dependsOnTaskIds: t.dependencies.map((d) => d.dependsOnTaskId),
      dependencies: undefined,
    })),
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
  });
}));

export default router;
