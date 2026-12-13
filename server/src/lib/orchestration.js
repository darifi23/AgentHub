// Phase 5 — multi-agent orchestration engine.
//
// DB-backed, in-process runner (MVP decision: no Redis/BullMQ). Every
// agent call goes through the Phase 2 gateway; without a connected
// provider nothing executes and no result is invented. Bounds are hard:
// maxAgentCalls / maxSteps are claimed atomically in the DB before each
// call, token/cost budgets are checked against real UsageRecords after
// each call, and unknown usage under a budget stops the run honestly
// (a budget that cannot be verified is never silently exceeded).
// Task claiming is an atomic status transition, so a task can never run
// twice; execution start is likewise claimed QUEUED -> RUNNING.
import { z } from 'zod';
import { prisma } from './prisma.js';
import { gatewayGenerate, GatewayError } from './gateway.js';
import { ragForAgent } from './knowledge.js';
import { notifyOrgAdmins } from './plans.js';
import { ProviderError } from './providers/index.js';
import {
  emitAgentStatus, emitTaskUpdated, emitExecutionUpdated,
} from './realtime.js';

export class OrchestrationError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TERMINAL = ['COMPLETED', 'FAILED', 'CANCELLED'];

// ---------- DAG validation ----------
export function validateDag(items) {
  // items: [{ key, dependsOn: [key] }]
  const keys = new Set();
  for (const item of items) {
    if (!item.key || keys.has(item.key)) {
      throw new OrchestrationError('PLAN_INVALID', `Duplicate or missing subtask key "${item.key}"`, 422);
    }
    keys.add(item.key);
  }
  for (const item of items) {
    for (const dep of item.dependsOn || []) {
      if (dep === item.key) {
        throw new OrchestrationError('PLAN_CYCLE', `Subtask "${item.key}" depends on itself`, 422);
      }
      if (!keys.has(dep)) {
        throw new OrchestrationError('PLAN_INVALID',
          `Subtask "${item.key}" depends on unknown subtask "${dep}"`, 422);
      }
    }
  }
  const visiting = new Set(); const done = new Set();
  const byKey = new Map(items.map((i) => [i.key, i]));
  const visit = (key) => {
    if (done.has(key)) return;
    if (visiting.has(key)) {
      throw new OrchestrationError('PLAN_CYCLE', 'Subtask dependencies contain a cycle', 422);
    }
    visiting.add(key);
    for (const dep of byKey.get(key).dependsOn || []) visit(dep);
    visiting.delete(key); done.add(key);
  };
  for (const item of items) visit(item.key);
  return true;
}

// ---------- events / usage ----------
export async function executionEvent(execution, type, message = '', data = {}) {
  const event = await prisma.executionEvent.create({
    data: { executionId: execution.id, type, message, data },
  }).catch(() => null);
  emitExecutionUpdated(execution.organizationId, execution);
  return event;
}

export async function usageTotals(executionId) {
  const [agg, unknownCost, unknownTokens] = await Promise.all([
    prisma.usageRecord.aggregate({
      where: { executionId },
      _sum: { inputTokens: true, outputTokens: true, estimatedCost: true },
      _count: true,
    }),
    prisma.usageRecord.count({
      where: { executionId, success: true, estimatedCost: null },
    }),
    prisma.usageRecord.count({
      where: {
        executionId, success: true,
        OR: [{ inputTokens: null }, { outputTokens: null }],
      },
    }),
  ]);
  const knownCost = agg._sum.estimatedCost === null ? null : Number(agg._sum.estimatedCost);
  return {
    calls: agg._count,
    inputTokens: agg._sum.inputTokens ?? 0,
    outputTokens: agg._sum.outputTokens ?? 0,
    totalTokens: (agg._sum.inputTokens ?? 0) + (agg._sum.outputTokens ?? 0),
    // Null when any successful call's cost is unknown: never a partial lie.
    estimatedCost: agg._count === 0 || unknownCost > 0 ? null : knownCost,
    knownCost,
    unknownCostRecords: unknownCost,
    unknownTokenRecords: unknownTokens,
  };
}

// Throws OrchestrationError when a configured budget is exceeded or
// cannot be verified from real usage records.
async function assertBudgets(execution) {
  const cfg = execution.config || {};
  if (!cfg.tokenBudget && !cfg.costBudgetUsd) return;
  const totals = await usageTotals(execution.id);
  if (cfg.tokenBudget) {
    if (totals.unknownTokenRecords > 0) {
      throw new OrchestrationError('TOKEN_BUDGET_UNVERIFIABLE',
        'A provider call did not report token usage, so the token budget cannot be verified. Execution stopped.', 422);
    }
    if (totals.totalTokens > cfg.tokenBudget) {
      throw new OrchestrationError('TOKEN_BUDGET_EXCEEDED',
        `Token budget exceeded: ${totals.totalTokens} used of ${cfg.tokenBudget}.`, 422);
    }
  }
  if (cfg.costBudgetUsd) {
    if (totals.unknownCostRecords > 0) {
      throw new OrchestrationError('COST_BUDGET_UNVERIFIABLE',
        'A provider call has unknown cost, so the cost budget cannot be verified. Execution stopped.', 422);
    }
    if ((totals.knownCost ?? 0) > cfg.costBudgetUsd) {
      throw new OrchestrationError('COST_BUDGET_EXCEEDED',
        `Cost budget exceeded: $${(totals.knownCost ?? 0).toFixed(6)} used of $${cfg.costBudgetUsd}.`, 422);
    }
  }
}

// Atomically claim one agent call + one step against the hard caps.
async function claimCallBudget(execution) {
  const cfg = execution.config || {};
  const maxCalls = cfg.maxAgentCalls ?? 20;
  const maxSteps = cfg.maxSteps ?? 20;
  const claimed = await prisma.execution.updateMany({
    where: {
      id: execution.id,
      agentCallsUsed: { lt: maxCalls },
      stepsUsed: { lt: maxSteps },
    },
    data: { agentCallsUsed: { increment: 1 }, stepsUsed: { increment: 1 } },
  });
  if (claimed.count === 0) {
    throw new OrchestrationError('BUDGET_EXCEEDED',
      `Execution limit reached (maxAgentCalls=${maxCalls}, maxSteps=${maxSteps}).`, 422);
  }
}

// ---------- planning (autonomous / supervisor) ----------
const planSchema = z.object({
  summary: z.string().max(2000).default(''),
  subtasks: z.array(z.object({
    key: z.string().trim().min(1).max(60),
    title: z.string().trim().min(1).max(200),
    instruction: z.string().trim().min(1).max(8000),
    agentId: z.string().uuid(),
    dependsOn: z.array(z.string().max(60)).max(20).default([]),
  }).strict()).min(1).max(30),
}).strict();

export async function generatePlan({ organization, fetchImpl, execution, pool, supervisor }) {
  const cfg = execution.config || {};
  const maxSubtasks = Math.max(1, Math.min(30, (cfg.maxSteps ?? 20) - 1));
  await claimCallBudget(execution);
  const system = [
    'You are the AgentHub orchestrator planner. Break the objective into subtasks for the available agents.',
    'Reply with ONLY a JSON object, no markdown fences: {"summary": string, "subtasks": [{"key","title","instruction","agentId","dependsOn":[keys]}]}.',
    `At most ${maxSubtasks} subtasks. agentId must be one of the available agent ids. dependsOn lists keys that must finish first; keep it acyclic and only where output is really needed.`,
    'Each instruction must be self-contained: goal, inputs from dependencies, expected output format. Never invent credentials, clients, prices or results.',
    execution.mode === 'supervisor'
      ? 'You are the supervisor: delegate execution to workers; you will review and compile the final deliverable afterwards.'
      : 'Assign each subtask to the best-fitting agent by role/category.',
  ].join('\n');
  const user = [
    `Objective:\n${execution.objective}`,
    `Available agents (JSON):\n${JSON.stringify(pool.map((a) => ({
      id: a.id, name: a.name, role: a.role, category: a.category, description: a.description,
    })))}`,
  ].join('\n\n');
  const result = await gatewayGenerate({
    organization, fetchImpl,
    providerSlug: supervisor?.provider?.slug || cfg.providerSlug || undefined,
    modelSlug: supervisor?.model?.slug || cfg.modelSlug || undefined,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature: 0.3, maxTokens: 2400,
    agentId: supervisor?.id, executionId: execution.id,
    timeoutMs: cfg.taskTimeoutMs ?? 120000,
  });
  await assertBudgets(execution);
  let parsed;
  try {
    const start = result.text.indexOf('{');
    const end = result.text.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('no JSON object');
    parsed = planSchema.parse(JSON.parse(result.text.slice(start, end + 1)));
  } catch {
    throw new OrchestrationError('PLAN_INVALID',
      'The planner model did not return a valid structured plan. Try again or use manual mode.', 502);
  }
  if (parsed.subtasks.length > maxSubtasks) {
    throw new OrchestrationError('PLAN_INVALID',
      `Plan has ${parsed.subtasks.length} subtasks, over the limit of ${maxSubtasks}.`, 422);
  }
  const poolIds = new Set(pool.map((a) => a.id));
  for (const st of parsed.subtasks) {
    if (!poolIds.has(st.agentId)) {
      throw new OrchestrationError('PLAN_INVALID',
        `Plan assigns subtask "${st.key}" to an agent outside the selected pool.`, 422);
    }
  }
  validateDag(parsed.subtasks);
  return { summary: parsed.summary, subtasks: parsed.subtasks };
}

// Persist plan subtasks (+ compile task) as real Task rows with
// dependency rows. Replaces any previous un-executed plan tasks.
export async function persistPlanTasks(execution, subtasks, { compileAgentId = null } = {}) {
  validateDag(subtasks);
  const root = execution.taskId
    ? await prisma.task.findUnique({ where: { id: execution.taskId } }) : null;
  await prisma.task.deleteMany({
    where: { executionId: execution.id, kind: { in: ['subtask', 'compile'] } },
  });
  const created = new Map();
  let order = 0;
  for (const st of subtasks) {
    const task = await prisma.task.create({
      data: {
        organizationId: execution.organizationId,
        executionId: execution.id,
        parentTaskId: root?.id ?? null,
        assignedAgentId: st.agentId,
        teamId: execution.config?.teamId ?? null,
        title: st.title,
        description: st.instruction,
        status: 'PENDING',
        mode: execution.mode,
        kind: 'subtask',
        key: st.key,
        sortOrder: order++,
        input: { instruction: st.instruction, dependsOnKeys: st.dependsOn || [] },
      },
    });
    created.set(st.key, task);
  }
  for (const st of subtasks) {
    for (const depKey of st.dependsOn || []) {
      await prisma.taskDependency.create({
        data: { taskId: created.get(st.key).id, dependsOnTaskId: created.get(depKey).id },
      });
    }
  }
  if (compileAgentId) {
    const compile = await prisma.task.create({
      data: {
        organizationId: execution.organizationId,
        executionId: execution.id,
        parentTaskId: root?.id ?? null,
        assignedAgentId: compileAgentId,
        teamId: execution.config?.teamId ?? null,
        title: 'Review & compile final deliverable',
        description: 'Review every subtask output, resolve conflicts or missing information, and produce the final deliverable for the objective.',
        status: 'PENDING',
        mode: execution.mode,
        kind: 'compile',
        key: '__compile',
        sortOrder: order,
        input: {
          instruction: 'Review every subtask output, resolve conflicts or missing information, and produce the final deliverable for the objective.',
          dependsOnKeys: subtasks.map((s) => s.key),
        },
      },
    });
    for (const st of subtasks) {
      await prisma.taskDependency.create({
        data: { taskId: compile.id, dependsOnTaskId: created.get(st.key).id },
      });
    }
    created.set('__compile', compile);
  }
  return [...created.values()];
}

// ---------- runner ----------
const runners = new Map(); // executionId -> { controller, promise }
export function isRunning(executionId) { return runners.has(executionId); }

async function setTaskStatus(task, status, data = {}) {
  const updated = await prisma.task.update({
    where: { id: task.id }, data: { status, ...data },
  }).catch(() => null);
  if (updated) emitTaskUpdated(updated.organizationId, updated);
  return updated;
}

async function releaseAgent(agentId, organizationId, status) {
  const agent = await prisma.agent.update({
    where: { id: agentId },
    data: { status, currentActivity: null, currentTaskId: null },
  }).catch(() => null);
  if (agent) {
    emitAgentStatus({
      organizationId, agentId, status, activity: 'task', isArchived: agent.isArchived,
    });
  }
}

async function finalizeExecution(execution, status, { error = null, errorCode = null, finalOutput = undefined } = {}) {
  const updated = await prisma.execution.update({
    where: { id: execution.id },
    data: {
      status, error, errorCode,
      ...(finalOutput !== undefined ? { finalOutput } : {}),
      finishedAt: TERMINAL.includes(status) ? new Date() : undefined,
      pauseRequested: false,
      cancelRequested: status === 'CANCELLED' ? true : undefined,
    },
  });
  if (execution.taskId) {
    await setTaskStatus({ id: execution.taskId }, status === 'COMPLETED' ? 'COMPLETED'
      : status === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
    { completedAt: new Date(), ...(error ? { error } : {}) });
  }
  await executionEvent(updated, `execution.${status.toLowerCase()}`,
    error || `Execution ${status.toLowerCase()}`);
  emitExecutionUpdated(updated.organizationId, updated);
  return updated;
}

async function cancelPendingTasks(execution, reason) {
  const pending = await prisma.task.findMany({
    where: {
      executionId: execution.id, kind: { in: ['subtask', 'compile'] },
      status: { in: ['PENDING', 'QUEUED', 'WAITING_APPROVAL'] },
    },
  });
  for (const task of pending) {
    await setTaskStatus(task, 'CANCELLED', { error: reason, completedAt: new Date() });
  }
}

function buildMessages(execution, task, agent, depOutputs, teamInstructions, rag = null) {
  const systemParts = [agent.systemPrompt];
  if (agent.personality) systemParts.push(`Personality: ${agent.personality}`);
  if (teamInstructions) systemParts.push(`Team instructions: ${teamInstructions}`);
  systemParts.push(task.kind === 'compile'
    ? 'You are reviewing and compiling the final deliverable. Resolve conflicts, fill gaps only from the provided outputs, and never invent facts, prices or results.'
    : 'You are executing one subtask of a larger objective. Produce only your subtask output, complete and ready for the next agent to use.');
  const userParts = [`Overall objective:\n${execution.objective}`];
  if (depOutputs.length) {
    userParts.push('Outputs from prerequisite subtasks:\n' + depOutputs
      .map((d) => `--- ${d.title} (${d.agentName || 'agent'}) ---\n${d.text}`).join('\n\n'));
  }
  if (rag) {
    systemParts.push(rag.systemNote);
    userParts.push(rag.contextBlock);
  }
  userParts.push(`Your subtask: ${task.title}\n${task.input?.instruction || task.description}`);
  return [
    { role: 'system', content: systemParts.filter(Boolean).join('\n\n') },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

async function runTask(execution, task, ctx) {
  const cfg = execution.config || {};
  const maxRetries = cfg.maxRetries ?? 1;
  const taskTimeoutMs = cfg.taskTimeoutMs ?? 120000;
  for (;;) {
    // Cancel / pause are honoured between attempts (steps).
    const fresh = await prisma.execution.findUnique({ where: { id: execution.id } });
    if (fresh?.cancelRequested || ctx.controller.signal.aborted) {
      await setTaskStatus(task, 'CANCELLED', { error: 'Cancelled', completedAt: new Date() });
      return { outcome: 'cancelled' };
    }
    if (fresh?.pauseRequested) return { outcome: 'paused' };

    // Atomic task claim — a task can never execute twice.
    const claimed = await prisma.task.updateMany({
      where: { id: task.id, status: { in: ['PENDING', 'QUEUED'] } },
      data: { status: 'RUNNING', attempts: { increment: 1 }, startedAt: new Date(), error: null },
    });
    if (claimed.count === 0) return { outcome: 'skipped' };
    const current = await prisma.task.findUnique({ where: { id: task.id } });
    emitTaskUpdated(execution.organizationId, current);

    // Atomic agent claim; a busy agent serializes its tasks.
    const agentClaim = await prisma.agent.updateMany({
      where: {
        id: task.assignedAgentId, isArchived: false,
        status: { notIn: ['WORKING', 'THINKING'] },
      },
      data: { status: 'THINKING', currentActivity: 'task', currentTaskId: task.id },
    });
    if (agentClaim.count === 0) {
      const agent = await prisma.agent.findUnique({ where: { id: task.assignedAgentId } });
      await prisma.task.update({
        where: { id: task.id },
        data: { status: 'QUEUED', attempts: { decrement: 1 } },
      }).catch(() => {});
      if (!agent || agent.isArchived) {
        await setTaskStatus(task, 'FAILED', {
          error: 'Assigned agent is archived or missing', completedAt: new Date(),
        });
        return { outcome: 'failed' };
      }
      if (Date.now() > ctx.deadline) return { outcome: 'fatal', code: 'TIMEOUT', message: 'Overall execution timeout exceeded' };
      await sleep(150);
      continue;
    }
    emitAgentStatus({
      organizationId: execution.organizationId, agentId: task.assignedAgentId,
      status: 'THINKING', activity: 'task',
    });

    try {
      await claimCallBudget(execution);
    } catch (err) {
      await releaseAgent(task.assignedAgentId, execution.organizationId, 'AVAILABLE');
      await setTaskStatus(task, 'CANCELLED', { error: err.message, completedAt: new Date() });
      return { outcome: 'fatal', code: err.code, message: err.message };
    }

    const agent = await prisma.agent.findUnique({
      where: { id: task.assignedAgentId },
      include: { provider: { select: { slug: true } }, model: { select: { slug: true } } },
    });
    const deps = await prisma.taskDependency.findMany({
      where: { taskId: task.id },
      include: {
        dependsOn: {
          include: { assignedAgent: { select: { name: true } } },
        },
      },
    });
    const depOutputs = deps
      .filter((d) => d.dependsOn.status === 'COMPLETED')
      .sort((a, b) => a.dependsOn.sortOrder - b.dependsOn.sortOrder)
      .map((d) => ({
        title: d.dependsOn.title,
        agentName: d.dependsOn.assignedAgent?.name,
        text: d.dependsOn.output?.text || '',
      }));
    let teamInstructions = '';
    if (cfg.teamId) {
      const team = await prisma.team.findUnique({ where: { id: cfg.teamId } });
      teamInstructions = team?.instructions || '';
    }

    await prisma.agent.update({
      where: { id: agent.id }, data: { status: 'WORKING', currentActivity: 'task' },
    }).catch(() => {});
    emitAgentStatus({
      organizationId: execution.organizationId, agentId: agent.id,
      status: 'WORKING', activity: 'task',
    });
    await executionEvent(execution, 'task.started',
      `${agent.name} started "${task.title}" (attempt ${current.attempts})`,
      { taskId: task.id, agentId: agent.id, attempt: current.attempts });

    const callController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => callController.abort();
    if (ctx.controller.signal.aborted) callController.abort();
    else ctx.controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; callController.abort(); }, taskTimeoutMs);
    // RAG: retrieved knowledge context (untrusted data) for this agent.
    const rag = await ragForAgent({
      organizationId: execution.organizationId, userId: execution.createdById,
      agentId: agent.id,
      query: `${current.title} ${current.input?.instruction || current.description}`,
      fetchImpl: ctx.fetchImpl,
    });
    try {
      const result = await gatewayGenerate({
        organization: ctx.organization, fetchImpl: ctx.fetchImpl,
        providerSlug: agent.provider?.slug || cfg.providerSlug || undefined,
        modelSlug: agent.model?.slug || cfg.modelSlug || undefined,
        messages: buildMessages(execution, current, agent, depOutputs, teamInstructions, rag),
        temperature: agent.temperature, maxTokens: agent.maxTokens,
        agentId: agent.id, taskId: task.id, executionId: execution.id,
        signal: callController.signal, timeoutMs: taskTimeoutMs + 5000,
      });
      clearTimeout(timer);
      ctx.controller.signal.removeEventListener('abort', onParentAbort);
      await setTaskStatus(task, 'COMPLETED', {
        output: {
          text: result.text, providerSlug: result.providerSlug,
          modelSlug: result.modelSlug, usage: result.usage,
          sources: rag?.sources || [],
        },
        completedAt: new Date(), error: null,
      });
      await releaseAgent(agent.id, execution.organizationId, 'AVAILABLE');
      await executionEvent(execution, 'task.completed',
        `${agent.name} completed "${task.title}"`, { taskId: task.id, agentId: agent.id });
      try {
        await assertBudgets(execution);
      } catch (err) {
        return { outcome: 'fatal', code: err.code, message: err.message };
      }
      return { outcome: 'completed' };
    } catch (err) {
      clearTimeout(timer);
      ctx.controller.signal.removeEventListener('abort', onParentAbort);
      const execNow = await prisma.execution.findUnique({ where: { id: execution.id } });
      const cancelled = execNow?.cancelRequested || ctx.controller.signal.aborted;
      if (cancelled && !timedOut) {
        await releaseAgent(agent.id, execution.organizationId, 'AVAILABLE');
        await setTaskStatus(task, 'CANCELLED', { error: 'Cancelled', completedAt: new Date() });
        await executionEvent(execution, 'task.cancelled',
          `"${task.title}" cancelled`, { taskId: task.id });
        return { outcome: 'cancelled' };
      }
      const code = timedOut ? 'TIMEOUT' : (err.code || 'UNKNOWN');
      const message = timedOut
        ? `Task timed out after ${taskTimeoutMs}ms`
        : (err.message || 'Task failed');
      const retryable = timedOut || err.retryable === true
        || (err instanceof ProviderError && err.retryable);
      if (retryable && current.attempts <= maxRetries) {
        await releaseAgent(agent.id, execution.organizationId, 'AVAILABLE');
        await setTaskStatus(task, 'QUEUED', { error: `${code}: ${message}` });
        await executionEvent(execution, 'task.retry',
          `"${task.title}" failed (${code}), retrying`, { taskId: task.id, attempt: current.attempts });
        const backoff = Math.min((cfg.retryBackoffMs ?? 500) * 2 ** (current.attempts - 1), 10000);
        await sleep(backoff);
        continue;
      }
      await releaseAgent(agent.id, execution.organizationId, 'FAILED');
      await setTaskStatus(task, 'FAILED', {
        error: `${code}: ${message}`, completedAt: new Date(),
      });
      await executionEvent(execution, 'task.failed',
        `"${task.title}" failed: ${message}`, { taskId: task.id, code });
      return { outcome: 'failed', code, message };
    }
  }
}

async function runnerLoop(executionId, ctx) {
  const execution = await prisma.execution.findUnique({ where: { id: executionId } });
  if (!execution) return null;
  const cfg = execution.config || {};
  ctx.deadline = (execution.startedAt?.getTime() || Date.now())
    + (cfg.overallTimeoutMs ?? 15 * 60 * 1000);
  const concurrency = execution.mode === 'sequential' ? 1 : (cfg.concurrency ?? 3);
  for (;;) {
    const exec = await prisma.execution.findUnique({ where: { id: executionId } });
    if (!exec || TERMINAL.includes(exec.status)) return exec;
    if (exec.cancelRequested) {
      await cancelPendingTasks(exec, 'Cancelled');
      return finalizeExecution(exec, 'CANCELLED', { error: 'Cancelled by user' });
    }
    if (exec.pauseRequested) {
      const paused = await prisma.execution.update({
        where: { id: executionId },
        data: { status: 'PAUSED', pauseRequested: false },
      });
      await executionEvent(paused, 'execution.paused', 'Paused between steps');
      emitExecutionUpdated(paused.organizationId, paused);
      return paused;
    }
    if (Date.now() > ctx.deadline) {
      ctx.controller.abort();
      await cancelPendingTasks(exec, 'Overall timeout');
      return finalizeExecution(exec, 'FAILED', {
        error: 'Overall execution timeout exceeded', errorCode: 'TIMEOUT',
      });
    }
    const tasks = await prisma.task.findMany({
      where: { executionId, kind: { in: ['subtask', 'compile'] } },
      include: { dependencies: true },
      orderBy: { sortOrder: 'asc' },
    });
    if (tasks.length === 0) {
      return finalizeExecution(exec, 'FAILED', {
        error: 'Execution has no tasks', errorCode: 'NO_TASKS',
      });
    }
    if (tasks.every((t) => t.status === 'COMPLETED')) {
      const compile = tasks.find((t) => t.kind === 'compile');
      const finalOutput = compile?.output?.text
        ?? (tasks.length === 1
          ? (tasks[0].output?.text || '')
          : tasks.map((t) => `## ${t.title}\n\n${t.output?.text || ''}`).join('\n\n'));
      return finalizeExecution(exec, 'COMPLETED', { finalOutput });
    }
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const ready = tasks.filter((t) => ['PENDING', 'QUEUED'].includes(t.status)
      && t.dependencies.every((d) => byId.get(d.dependsOnTaskId)?.status === 'COMPLETED'));
    // Human approval gate before the compile step.
    const compileReady = ready.find((t) => t.kind === 'compile');
    if (compileReady && cfg.requireApprovalBeforeCompile && !cfg.approvedCompile) {
      await setTaskStatus(compileReady, 'WAITING_APPROVAL');
      const waiting = await prisma.execution.update({
        where: { id: executionId },
        data: {
          status: 'WAITING_APPROVAL',
          config: { ...cfg, approvalStage: 'compile' },
        },
      });
      await executionEvent(waiting, 'execution.waiting_approval',
        'Waiting for human approval before final compile');
      await notifyOrgAdmins(waiting.organizationId, {
        type: 'approval.requested',
        title: 'Approval requested before final compile',
        body: waiting.title || waiting.objective || 'An execution is waiting for approval.',
        data: { executionId: waiting.id, link: '/tasks' },
      });
      emitExecutionUpdated(waiting.organizationId, waiting);
      return waiting;
    }
    if (ready.length === 0) {
      const failed = tasks.filter((t) => t.status === 'FAILED');
      const blocked = tasks.filter((t) => ['PENDING', 'QUEUED'].includes(t.status));
      if (failed.length && blocked.length) {
        for (const task of blocked) {
          await setTaskStatus(task, 'CANCELLED', {
            error: 'A prerequisite subtask failed', completedAt: new Date(),
          });
        }
        return finalizeExecution(exec, 'FAILED', {
          error: failed[0].error || 'A subtask failed', errorCode: 'TASK_FAILED',
        });
      }
      if (failed.length) {
        return finalizeExecution(exec, 'FAILED', {
          error: failed[0].error || 'A subtask failed', errorCode: 'TASK_FAILED',
        });
      }
      await sleep(120);
      continue;
    }
    const batch = ready.slice(0, Math.max(1, concurrency));
    const results = await Promise.all(batch.map((task) => runTask(exec, task, ctx)));
    const fatal = results.find((r) => r.outcome === 'fatal');
    if (fatal) {
      ctx.controller.abort();
      await cancelPendingTasks(exec, fatal.message);
      return finalizeExecution(exec, 'FAILED', {
        error: fatal.message, errorCode: fatal.code,
      });
    }
    if (results.some((r) => r.outcome === 'cancelled')) {
      const now = await prisma.execution.findUnique({ where: { id: executionId } });
      if (now?.cancelRequested) {
        await cancelPendingTasks(now, 'Cancelled');
        return finalizeExecution(now, 'CANCELLED', { error: 'Cancelled by user' });
      }
    }
  }
}

// Claim QUEUED -> RUNNING atomically and run in-process. Idempotent:
// a second start while running (or after terminal) does nothing.
export function startExecution(executionId, { organization, fetchImpl }) {
  const existing = runners.get(executionId);
  if (existing) return existing.promise;
  const controller = new AbortController();
  const promise = (async () => {
    const before = await prisma.execution.findUnique({ where: { id: executionId } });
    if (!before || before.status !== 'QUEUED') return before;
    const claimed = await prisma.execution.updateMany({
      where: { id: executionId, status: 'QUEUED' },
      data: {
        status: 'RUNNING',
        startedAt: before.startedAt || new Date(),
        pauseRequested: false,
      },
    });
    if (claimed.count === 0) {
      return prisma.execution.findUnique({ where: { id: executionId } });
    }
    const exec = await prisma.execution.findUnique({ where: { id: executionId } });
    await executionEvent(exec, 'execution.started', `Execution started (${exec.mode})`);
    emitExecutionUpdated(exec.organizationId, exec);
    return runnerLoop(executionId, { organization, fetchImpl, controller });
  })().catch(async (err) => {
    const exec = await prisma.execution.findUnique({ where: { id: executionId } })
      .catch(() => null);
    if (exec && !TERMINAL.includes(exec.status)) {
      await finalizeExecution(exec, 'FAILED', {
        error: err.message || 'Execution failed', errorCode: err.code || 'INTERNAL',
      }).catch(() => {});
    }
    return exec;
  }).finally(() => { runners.delete(executionId); });
  runners.set(executionId, { controller, promise });
  return promise;
}

export async function requestCancel(execution) {
  const runner = runners.get(execution.id);
  await prisma.execution.update({
    where: { id: execution.id }, data: { cancelRequested: true },
  });
  if (runner) {
    runner.controller.abort();
    return { cancelling: true };
  }
  // Not running in this process: finalize directly.
  const fresh = await prisma.execution.findUnique({ where: { id: execution.id } });
  if (TERMINAL.includes(fresh.status)) return { cancelling: false, execution: fresh };
  await cancelPendingTasks(fresh, 'Cancelled');
  const running = await prisma.task.findMany({
    where: { executionId: execution.id, status: 'RUNNING' },
  });
  for (const task of running) {
    await setTaskStatus(task, 'CANCELLED', { error: 'Cancelled', completedAt: new Date() });
    if (task.assignedAgentId) {
      await releaseAgent(task.assignedAgentId, execution.organizationId, 'AVAILABLE');
    }
  }
  const done = await finalizeExecution(fresh, 'CANCELLED', { error: 'Cancelled by user' });
  return { cancelling: false, execution: done };
}

export { GatewayError };
