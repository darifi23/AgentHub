// Phase 7 — Workflows API. Graph definitions are validated server-side
// on every save; webhook tokens are shown once and stored only as
// SHA-256 hashes; the optional HMAC secret is AES-256-GCM encrypted.
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  encryptSecret, decryptSecret, keyHint, EncryptionConfigError,
} from '../lib/crypto.js';
import { ProviderError } from '../lib/providers/index.js';
import { GatewayError } from '../lib/gateway.js';
import { ToolError } from '../lib/tools.js';
import {
  WorkflowError, validateWorkflowDefinition, syncWorkflowNodes,
  publicWorkflow, nextCronRun, createWorkflowRun, startWorkflowRun,
  requestWorkflowCancel, decideWorkflowApproval, retryWorkflowNode,
  workflowUsageTotals,
} from '../lib/workflows.js';
import { emitOrgEvent } from '../lib/realtime.js';
import { assertWithinLimit } from '../lib/plans.js';

const router = Router();
const members = requireRole('OWNER', 'ADMIN', 'MEMBER');
const admins = requireRole('OWNER', 'ADMIN');
const limiter = rateLimit({ windowMs: 60000, limit: 120, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const webhookLimiter = rateLimit({ windowMs: 60000, limit: 120, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const orgId = (req) => req.organization.id;
const fetchImpl = (req) => req.app.locals.fetchImpl || globalThis.fetch;
const toolCtx = (req) => ({
  fetchImpl: fetchImpl(req),
  toolFetchImpl: req.app.locals.toolFetchImpl || globalThis.fetch,
  dnsLookup: req.app.locals.dnsLookup,
});

function handleError(err, res, next) {
  if (err instanceof ProviderError) {
    return res.status(err.httpStatus).json({
      error: { code: `PROVIDER_${err.code}`, message: err.message, provider: err.provider },
    });
  }
  if (err instanceof WorkflowError || err instanceof GatewayError
    || err instanceof ToolError || err instanceof EncryptionConfigError) {
    return res.status(err.httpStatus || err.status || 400).json({
      error: {
        code: err.code, message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    });
  }
  return next(err);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { handleError(err, res, next); }
};
const audit = (req, action, entity, entityId, metadata = {}) => prisma.auditLog.create({
  data: {
    organizationId: orgId(req), userId: req.user?.id ?? null,
    action, entity, entityId, metadata,
  },
}).catch(() => {});

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const newToken = () => `whk_${crypto.randomBytes(32).toString('base64url')}`;
const secretAad = (workflowId) => `workflow-webhook:${workflowId}`;

async function loadWorkflow(req, id = req.params.id) {
  const workflow = await prisma.workflow.findFirst({
    where: { id, organizationId: orgId(req) },
  });
  if (!workflow) throw new WorkflowError('NOT_FOUND', 'Workflow not found', 404);
  return workflow;
}

async function loadRun(req, id = req.params.runId) {
  const run = await prisma.workflowExecution.findFirst({
    where: { id, organizationId: orgId(req) },
  });
  if (!run) throw new WorkflowError('NOT_FOUND', 'Workflow run not found', 404);
  return run;
}

async function runDetail(req, id) {
  const run = await prisma.workflowExecution.findFirst({
    where: { id, organizationId: orgId(req) },
    include: {
      workflow: { select: { id: true, name: true, status: true, triggerType: true } },
      nodeRuns: { orderBy: { createdAt: 'asc' } },
      events: { orderBy: { createdAt: 'asc' }, take: 500 },
    },
  });
  if (!run) throw new WorkflowError('NOT_FOUND', 'Workflow run not found', 404);
  const usage = await workflowUsageTotals(run.id);
  return { run: { ...run, usage } };
}

const runSummary = (r) => ({
  id: r.id, workflowId: r.workflowId, workflowVersion: r.workflowVersion,
  triggerType: r.triggerType, status: r.status, error: r.error,
  errorCode: r.errorCode, stepsUsed: r.stepsUsed,
  finalOutput: r.finalOutput, createdAt: r.createdAt,
  startedAt: r.startedAt, finishedAt: r.finishedAt,
  workflow: r.workflow ?? undefined,
});

// Derive trigger/schedule fields from the validated definition.
function triggerFields(def, workflow) {
  const trigger = def.trigger;
  const fields = { triggerType: trigger.type };
  if (trigger.type === 'scheduled_trigger') {
    fields.cronExpression = trigger.config.cron;
    fields.timezone = trigger.config.timezone;
    fields.nextRunAt = workflow?.status === 'ACTIVE'
      ? nextCronRun(trigger.config.cron, trigger.config.timezone) : null;
  } else {
    fields.cronExpression = null;
    fields.nextRunAt = null;
  }
  return fields;
}

async function snapshotVersion(workflow) {
  await prisma.workflowVersion.upsert({
    where: { workflowId_version: { workflowId: workflow.id, version: workflow.version } },
    update: {
      snapshot: {
        name: workflow.name, description: workflow.description,
        definition: workflow.definition,
      },
    },
    create: {
      workflowId: workflow.id, version: workflow.version,
      snapshot: {
        name: workflow.name, description: workflow.description,
        definition: workflow.definition,
      },
    },
  });
}

const saveSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).default(''),
  definition: z.any(),
}).strict();

// ---------- webhook trigger (no session auth; token + optional HMAC) ----------
router.post('/webhooks/workflows/:id', webhookLimiter, wrap(async (req, res) => {
  const workflow = await prisma.workflow.findUnique({ where: { id: req.params.id } });
  // Header only: query-string tokens leak into proxy/server logs.
  const token = req.headers['x-workflow-token']
    || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!workflow || workflow.triggerType !== 'webhook_trigger'
    || !workflow.webhookTokenHash || !token
    || !crypto.timingSafeEqual(
      Buffer.from(sha256(token)), Buffer.from(workflow.webhookTokenHash))) {
    throw new WorkflowError('WEBHOOK_UNAUTHORIZED', 'Invalid webhook token', 401);
  }
  if (workflow.status !== 'ACTIVE') {
    throw new WorkflowError('WORKFLOW_DISABLED',
      'Workflow is not enabled; enable it before sending webhooks', 409);
  }
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body ?? {}));
  if (rawBody.length > 256 * 1024) {
    throw new WorkflowError('PAYLOAD_TOO_LARGE', 'Webhook payload exceeds 256KB', 413);
  }
  const def = validateWorkflowDefinition(workflow.definition);
  if (def.trigger.config.requireHmac || workflow.webhookSecretCiphertext) {
    if (!workflow.webhookSecretCiphertext) {
      throw new WorkflowError('WEBHOOK_HMAC_NOT_CONFIGURED',
        'Workflow requires HMAC but no secret is configured', 409);
    }
    const secret = decryptSecret({
      ciphertext: workflow.webhookSecretCiphertext,
      iv: workflow.webhookSecretIv,
      authTag: workflow.webhookSecretTag,
    }, secretAad(workflow.id));
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    const provided = String(req.headers['x-agenthub-signature'] || '');
    if (provided.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
      throw new WorkflowError('WEBHOOK_SIGNATURE_INVALID', 'Invalid webhook signature', 401);
    }
  }
  const organization = await prisma.organization.findUnique({
    where: { id: workflow.organizationId },
  });
  const idempotencyKey = req.headers['idempotency-key']
    ? `webhook-${workflow.id}-${String(req.headers['idempotency-key']).slice(0, 180)}`
    : null;
  const { run, duplicate } = await createWorkflowRun({
    workflow, organization, userId: workflow.createdById,
    triggerType: 'webhook_trigger',
    input: req.body ?? {},
    idempotencyKey,
    fetchImpl: fetchImpl(req), toolCtx: toolCtx(req),
  });
  await prisma.auditLog.create({
    data: {
      organizationId: workflow.organizationId, userId: null,
      action: 'workflow.webhook_received', entity: 'Workflow',
      entityId: workflow.id, metadata: { runId: run.id, duplicate },
    },
  }).catch(() => {});
  res.status(duplicate ? 200 : 202).json({
    runId: run.id, status: run.status, duplicate,
  });
}));

// ---------- authenticated workflow API ----------
// Auth only on management paths — the webhook route above is
// token/HMAC authenticated and must stay reachable without a session.
router.use(['/workflows', '/workflow-runs'], requireAuth);

router.get('/workflows', wrap(async (req, res) => {
  const q = z.object({
    status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED']).optional(),
    search: z.string().max(200).optional(),
  }).strict().parse(req.query);
  const workflows = await prisma.workflow.findMany({
    where: {
      organizationId: orgId(req),
      ...(q.status ? { status: q.status } : { status: { not: 'ARCHIVED' } }),
      ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
    },
    orderBy: { updatedAt: 'desc' }, take: 100,
    include: {
      executions: {
        orderBy: { createdAt: 'desc' }, take: 1,
        select: {
          id: true, status: true, triggerType: true,
          createdAt: true, finishedAt: true, error: true,
        },
      },
      _count: { select: { executions: true } },
    },
  });
  res.json({
    workflows: workflows.map((w) => publicWorkflow(w, {
      lastExecution: w.executions[0] ?? null,
    })).map((w) => ({ ...w, executionCount: w._count?.executions ?? 0, executions: undefined, _count: undefined })),
  });
}));

router.post('/workflows', members, limiter, wrap(async (req, res) => {
  const data = saveSchema.parse(req.body);
  await assertWithinLimit(orgId(req), 'workflows', 1); // Phase 8 plan limit
  const def = validateWorkflowDefinition(data.definition);
  const workflow = await prisma.workflow.create({
    data: {
      organizationId: orgId(req), createdById: req.user.id,
      name: data.name, description: data.description,
      status: 'DRAFT', version: 1,
      definition: { nodes: def.nodes, edges: def.edges, settings: def.settings },
      ...triggerFields(def, null),
    },
  });
  await syncWorkflowNodes(workflow.id, def);
  await snapshotVersion(workflow);
  await audit(req, 'workflow.created', 'Workflow', workflow.id,
    { triggerType: workflow.triggerType });
  res.status(201).json({ workflow: publicWorkflow(workflow) });
}));

router.get('/workflows/:id', wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const [versions, runs] = await Promise.all([
    prisma.workflowVersion.findMany({
      where: { workflowId: workflow.id },
      orderBy: { version: 'desc' }, take: 50,
      select: { id: true, version: true, createdAt: true },
    }),
    prisma.workflowExecution.findMany({
      where: { workflowId: workflow.id },
      orderBy: { createdAt: 'desc' }, take: 20,
    }),
  ]);
  res.json({
    workflow: publicWorkflow(workflow),
    versions,
    runs: runs.map(runSummary),
  });
}));

router.patch('/workflows/:id', members, limiter, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const data = z.object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    definition: z.any().optional(),
  }).strict().parse(req.body);
  let def = null;
  if (data.definition !== undefined) def = validateWorkflowDefinition(data.definition);
  const updated = await prisma.workflow.update({
    where: { id: workflow.id },
    data: {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.description !== undefined ? { description: data.description } : {}),
      ...(def ? {
        definition: { nodes: def.nodes, edges: def.edges, settings: def.settings },
        version: { increment: 1 },
        ...triggerFields(def, workflow),
        // Changing away from webhook clears the old token/secret.
        ...(def.trigger.type !== 'webhook_trigger' ? {
          webhookTokenHash: null, webhookTokenHint: null,
          webhookSecretCiphertext: null, webhookSecretIv: null,
          webhookSecretTag: null, webhookSecretHint: null,
        } : {}),
      } : {}),
    },
  });
  if (def) {
    await syncWorkflowNodes(updated.id, def);
    await snapshotVersion(updated);
  }
  await audit(req, 'workflow.updated', 'Workflow', updated.id,
    { version: updated.version });
  emitOrgEvent(orgId(req), 'workflow:updated', {
    workflowId: updated.id, workflowExecutionId: null, status: updated.status,
  });
  res.json({ workflow: publicWorkflow(updated) });
}));

router.post('/workflows/:id/duplicate', members, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  await assertWithinLimit(orgId(req), 'workflows', 1); // Phase 8 plan limit
  const copy = await prisma.workflow.create({
    data: {
      organizationId: orgId(req), createdById: req.user.id,
      name: `${workflow.name} (copy)`.slice(0, 200),
      description: workflow.description,
      status: 'DRAFT', version: 1,
      definition: workflow.definition,
      triggerType: workflow.triggerType,
      cronExpression: workflow.cronExpression,
      timezone: workflow.timezone,
      // Webhook token/secret are never copied.
    },
  });
  const def = validateWorkflowDefinition(copy.definition);
  await syncWorkflowNodes(copy.id, def);
  await snapshotVersion(copy);
  await audit(req, 'workflow.duplicated', 'Workflow', copy.id,
    { sourceWorkflowId: workflow.id });
  res.status(201).json({ workflow: publicWorkflow(copy) });
}));

router.delete('/workflows/:id', members, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const active = await prisma.workflowExecution.count({
    where: {
      workflowId: workflow.id,
      status: { in: ['QUEUED', 'RUNNING', 'PAUSED', 'WAITING_APPROVAL'] },
    },
  });
  if (active) {
    throw new WorkflowError('WORKFLOW_RUNNING',
      'Workflow has active runs; cancel them before deleting', 409);
  }
  await prisma.workflow.delete({ where: { id: workflow.id } });
  await audit(req, 'workflow.deleted', 'Workflow', workflow.id);
  res.json({ deleted: true });
}));

router.post('/workflows/:id/enable', members, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const def = validateWorkflowDefinition(workflow.definition);
  const data = { status: 'ACTIVE', ...triggerFields(def, { status: 'ACTIVE' }) };
  let webhookToken = null;
  if (def.trigger.type === 'webhook_trigger' && !workflow.webhookTokenHash) {
    webhookToken = newToken();
    data.webhookTokenHash = sha256(webhookToken);
    data.webhookTokenHint = keyHint(webhookToken);
  }
  const updated = await prisma.workflow.update({
    where: { id: workflow.id }, data,
  });
  await audit(req, 'workflow.enabled', 'Workflow', updated.id,
    { triggerType: updated.triggerType });
  res.json({
    workflow: publicWorkflow(updated),
    ...(webhookToken ? {
      webhookToken,
      webhookUrl: `/api/v1/webhooks/workflows/${updated.id}`,
      note: 'Copy the webhook token now — it is shown only once.',
    } : {}),
  });
}));

router.post('/workflows/:id/disable', members, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const updated = await prisma.workflow.update({
    where: { id: workflow.id },
    data: { status: 'PAUSED', nextRunAt: null },
  });
  await audit(req, 'workflow.disabled', 'Workflow', updated.id);
  res.json({ workflow: publicWorkflow(updated) });
}));

router.post('/workflows/:id/webhook/rotate-token', admins, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  if (workflow.triggerType !== 'webhook_trigger') {
    throw new WorkflowError('NOT_WEBHOOK', 'Workflow does not use a webhook trigger', 409);
  }
  const webhookToken = newToken();
  const updated = await prisma.workflow.update({
    where: { id: workflow.id },
    data: {
      webhookTokenHash: sha256(webhookToken),
      webhookTokenHint: keyHint(webhookToken),
    },
  });
  await audit(req, 'workflow.webhook_token_rotated', 'Workflow', updated.id);
  res.json({
    workflow: publicWorkflow(updated),
    webhookToken,
    webhookUrl: `/api/v1/webhooks/workflows/${updated.id}`,
    note: 'Copy the webhook token now — it is shown only once. The old token no longer works.',
  });
}));

router.post('/workflows/:id/webhook/secret', admins, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  if (workflow.triggerType !== 'webhook_trigger') {
    throw new WorkflowError('NOT_WEBHOOK', 'Workflow does not use a webhook trigger', 409);
  }
  const data = z.object({
    secret: z.string().min(16).max(500).optional(),
    generate: z.boolean().default(false),
    clear: z.boolean().default(false),
  }).strict().parse(req.body);
  if (data.clear) {
    const updated = await prisma.workflow.update({
      where: { id: workflow.id },
      data: {
        webhookSecretCiphertext: null, webhookSecretIv: null,
        webhookSecretTag: null, webhookSecretHint: null,
      },
    });
    await audit(req, 'workflow.webhook_secret_cleared', 'Workflow', updated.id);
    return res.json({ workflow: publicWorkflow(updated) });
  }
  const secret = data.generate
    ? `whsec_${crypto.randomBytes(32).toString('base64url')}` : data.secret;
  if (!secret) {
    throw new WorkflowError('SECRET_REQUIRED',
      'Provide a secret (min 16 chars) or generate: true', 400);
  }
  const encrypted = encryptSecret(secret, secretAad(workflow.id));
  const updated = await prisma.workflow.update({
    where: { id: workflow.id },
    data: {
      webhookSecretCiphertext: encrypted.ciphertext,
      webhookSecretIv: encrypted.iv,
      webhookSecretTag: encrypted.authTag,
      webhookSecretHint: keyHint(secret),
    },
  });
  await audit(req, 'workflow.webhook_secret_set', 'Workflow', updated.id);
  return res.json({
    workflow: publicWorkflow(updated),
    ...(data.generate ? {
      webhookSecret: secret,
      note: 'Copy the HMAC secret now — it is shown only once.',
    } : {}),
  });
}));

router.get('/workflows/:id/versions', wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const versions = await prisma.workflowVersion.findMany({
    where: { workflowId: workflow.id },
    orderBy: { version: 'desc' }, take: 100,
  });
  res.json({ versions });
}));

router.post('/workflows/:id/versions/:version/restore', members, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const version = Number(req.params.version);
  const row = await prisma.workflowVersion.findUnique({
    where: { workflowId_version: { workflowId: workflow.id, version } },
  });
  if (!row) throw new WorkflowError('NOT_FOUND', 'Workflow version not found', 404);
  const def = validateWorkflowDefinition(row.snapshot.definition);
  const updated = await prisma.workflow.update({
    where: { id: workflow.id },
    data: {
      name: row.snapshot.name || workflow.name,
      description: row.snapshot.description || '',
      definition: { nodes: def.nodes, edges: def.edges, settings: def.settings },
      version: { increment: 1 },
      ...(def.trigger.type !== 'webhook_trigger' ? {
        webhookTokenHash: null, webhookTokenHint: null,
        webhookSecretCiphertext: null, webhookSecretIv: null,
        webhookSecretTag: null, webhookSecretHint: null,
      } : {}),
      ...triggerFields(def, workflow),
    },
  });
  await syncWorkflowNodes(updated.id, def);
  await snapshotVersion(updated);
  await audit(req, 'workflow.version_restored', 'Workflow', updated.id,
    { restoredVersion: version, newVersion: updated.version });
  res.json({ workflow: publicWorkflow(updated) });
}));

// Manual run (any trigger type can be run manually for testing).
router.post('/workflows/:id/run', members, limiter, wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  if (workflow.status === 'ARCHIVED') {
    throw new WorkflowError('WORKFLOW_ARCHIVED', 'Archived workflows cannot run', 409);
  }
  const data = z.object({
    input: z.any().default({}),
    idempotencyKey: z.string().trim().min(8).max(180).optional(),
  }).strict().parse(req.body ?? {});
  const { run, duplicate } = await createWorkflowRun({
    workflow, organization: req.organization, userId: req.user.id,
    triggerType: 'manual_trigger',
    input: data.input,
    idempotencyKey: data.idempotencyKey
      ? `manual-${workflow.id}-${data.idempotencyKey}` : null,
    fetchImpl: fetchImpl(req), toolCtx: toolCtx(req),
  });
  await audit(req, 'workflow.run_created', 'WorkflowExecution', run.id,
    { workflowId: workflow.id, duplicate });
  res.status(duplicate ? 200 : 201).json(await runDetail(req, run.id));
}));

router.get('/workflows/:id/runs', wrap(async (req, res) => {
  const workflow = await loadWorkflow(req);
  const runs = await prisma.workflowExecution.findMany({
    where: { workflowId: workflow.id },
    orderBy: { createdAt: 'desc' }, take: 50,
  });
  res.json({ runs: runs.map(runSummary) });
}));

router.get('/workflow-runs/:runId', wrap(async (req, res) => {
  res.json(await runDetail(req, req.params.runId));
}));

router.post('/workflow-runs/:runId/pause', members, wrap(async (req, res) => {
  const run = await loadRun(req);
  if (!['RUNNING', 'QUEUED'].includes(run.status)) {
    throw new WorkflowError('NOT_RUNNING',
      `Only a running or queued run can pause (now ${run.status})`, 409);
  }
  if (run.status === 'QUEUED') {
    await prisma.workflowExecution.update({
      where: { id: run.id }, data: { status: 'PAUSED', pauseRequested: false },
    });
  } else {
    await prisma.workflowExecution.update({
      where: { id: run.id }, data: { pauseRequested: true },
    });
  }
  await audit(req, 'workflow.run_pause_requested', 'WorkflowExecution', run.id);
  res.json(await runDetail(req, run.id));
}));

router.post('/workflow-runs/:runId/resume', members, wrap(async (req, res) => {
  const run = await loadRun(req);
  if (run.status !== 'PAUSED') {
    throw new WorkflowError('NOT_PAUSED',
      `Only a paused run can resume (now ${run.status})`, 409);
  }
  await prisma.workflowExecution.update({
    where: { id: run.id }, data: { status: 'QUEUED', pauseRequested: false },
  });
  await audit(req, 'workflow.run_resumed', 'WorkflowExecution', run.id);
  startWorkflowRun(run.id, {
    organization: req.organization, fetchImpl: fetchImpl(req), toolCtx: toolCtx(req),
  });
  res.json(await runDetail(req, run.id));
}));

router.post('/workflow-runs/:runId/cancel', members, wrap(async (req, res) => {
  const run = await loadRun(req);
  if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)) {
    throw new WorkflowError('RUN_FINISHED', `Run already ${run.status.toLowerCase()}`, 409);
  }
  await audit(req, 'workflow.run_cancel_requested', 'WorkflowExecution', run.id);
  await requestWorkflowCancel(run);
  res.json(await runDetail(req, run.id));
}));

router.post('/workflow-runs/:runId/nodes/:nodeKey/approve', members, wrap(async (req, res) => {
  const run = await loadRun(req);
  const data = z.object({
    approve: z.boolean(),
    comment: z.string().max(2000).default(''),
  }).strict().parse(req.body);
  await decideWorkflowApproval({
    run, nodeKey: req.params.nodeKey, approve: data.approve,
    comment: data.comment, userId: req.user.id,
    organization: req.organization, fetchImpl: fetchImpl(req), toolCtx: toolCtx(req),
  });
  await audit(req, data.approve ? 'workflow.node_approved' : 'workflow.node_rejected',
    'WorkflowExecution', run.id, { nodeKey: req.params.nodeKey });
  res.json(await runDetail(req, run.id));
}));

router.post('/workflow-runs/:runId/nodes/:nodeKey/retry', members, wrap(async (req, res) => {
  const run = await loadRun(req);
  await retryWorkflowNode({
    run, nodeKey: req.params.nodeKey,
    organization: req.organization, fetchImpl: fetchImpl(req), toolCtx: toolCtx(req),
  });
  await audit(req, 'workflow.node_retry', 'WorkflowExecution', run.id,
    { nodeKey: req.params.nodeKey });
  res.json(await runDetail(req, run.id));
}));

export default router;
