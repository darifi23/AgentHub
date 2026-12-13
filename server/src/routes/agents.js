// Phase 3 — Agent Management: CRUD, templates, AI-drafted creation,
// test playground and persistent individual agent chat. Everything that
// needs a model goes through the Phase 2 gateway; with no provider
// connected the caller gets a clear 409, never a fake reply.
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { AGENT_CATEGORIES, AGENT_TEMPLATES, templateBySlug } from '../lib/templates.js';
import {
  gatewayGenerate, gatewayStream, resolveGatewayTarget, GatewayError,
} from '../lib/gateway.js';
import { ProviderError } from '../lib/providers/index.js';
import { EncryptionConfigError } from '../lib/crypto.js';
import { emitAgentStatus, setAgentStatus } from '../lib/realtime.js';
import { ragForAgent } from '../lib/knowledge.js';
import { assertWithinLimit, PlanLimitError } from '../lib/plans.js';

const router = Router();
router.use(requireAuth);
const members = requireRole('OWNER', 'ADMIN', 'MEMBER');
const generateLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const fetchImpl = (req) => req.app.locals.fetchImpl || globalThis.fetch;
const orgId = (req) => req.organization.id;

class AgentError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message); this.code = code; this.httpStatus = httpStatus;
  }
}
function handleError(err, res, next) {
  if (err instanceof ProviderError) {
    return res.status(err.httpStatus).json({
      error: { code: `PROVIDER_${err.code}`, message: err.message, provider: err.provider, retryable: err.retryable },
    });
  }
  if (err instanceof GatewayError || err instanceof AgentError || err instanceof EncryptionConfigError || err instanceof PlanLimitError) {
    return res.status(err.httpStatus || err.status || 400).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  return next(err);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { handleError(err, res, next); }
};

// ---------- validation ----------
const memoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  scope: z.enum(['none', 'conversation', 'agent', 'organization']).default('conversation'),
  retentionDays: z.number().int().min(1).max(3650).nullable().default(null),
  notes: z.string().max(500).default(''),
}).strict();
const permissionsSchema = z.object({
  canChat: z.boolean().default(true),
  canUseTools: z.boolean().default(false),
  requiresApproval: z.boolean().default(true),
  allowedToolSlugs: z.array(z.string().min(1).max(60)).max(50).default([]),
}).strict();
const agentFields = {
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(120),
  category: z.enum(AGENT_CATEGORIES),
  description: z.string().max(1000).default(''),
  // "color:icon" key or initials text — never an external image URL.
  avatar: z.string().max(40).regex(/^[A-Za-z0-9 _-]{0,20}(:[^\s<>]{1,4})?$/, 'avatar must be a color:icon key').default(''),
  systemPrompt: z.string().trim().min(1).max(20000),
  personality: z.string().max(1000).default(''),
  providerId: z.string().uuid().nullable().optional(),
  modelId: z.string().uuid().nullable().optional(),
  temperature: z.number().min(0).max(2).default(0.7),
  maxTokens: z.number().int().min(1).max(32000).default(4096),
  maxSteps: z.number().int().min(1).max(100).default(10),
  memoryConfig: memoryConfigSchema.default({}),
  permissions: permissionsSchema.default({}),
};
const createSchema = z.object(agentFields).strict();
const patchSchema = z.object(Object.fromEntries(
  Object.entries(agentFields).map(([k, v]) => [k, v.optional()]))).strict()
  .refine((d) => Object.keys(d).length > 0, { message: 'Nothing to update' });

const SNAPSHOT_FIELDS = ['name', 'role', 'category', 'description', 'avatar', 'systemPrompt',
  'personality', 'providerId', 'modelId', 'temperature', 'maxTokens', 'maxSteps',
  'memoryConfig', 'permissions', 'isArchived'];
const snapshotOf = (a) => Object.fromEntries(SNAPSHOT_FIELDS.map((f) => [f, a[f] ?? null]));
const agentInclude = {
  provider: { select: { id: true, slug: true, name: true } },
  model: { select: { id: true, slug: true, name: true } },
  teamMemberships: { include: { team: { select: { id: true, name: true } } } },
};

async function audit(req, action, agent, metadata = {}) {
  await prisma.auditLog.create({
    data: {
      organizationId: orgId(req), userId: req.user.id, action,
      entity: 'Agent', entityId: agent?.id ?? null,
      metadata: { name: agent?.name, category: agent?.category, ...metadata },
    },
  }).catch(() => {});
}

// Validate provider/model assignment against the catalog. A model alone
// implies its provider; a mismatched pair is rejected, never stored.
async function validateAssignment(providerId, modelId) {
  let provider = null; let model = null;
  if (providerId) {
    provider = await prisma.aIProvider.findUnique({ where: { id: providerId } });
    if (!provider) throw new AgentError('PROVIDER_NOT_FOUND', 'Assigned provider does not exist', 404);
  }
  if (modelId) {
    model = await prisma.aIModel.findUnique({ where: { id: modelId } });
    if (!model) throw new AgentError('MODEL_NOT_FOUND', 'Assigned model does not exist', 404);
    if (!model.isEnabled) {
      throw new AgentError('MODEL_NOT_FOUND',
        'Assigned model is no longer in the provider catalog. Refresh the catalog or pick another model.', 409);
    }
    if (provider && model.providerId !== provider.id) {
      throw new AgentError('ASSIGNMENT_MISMATCH', 'Assigned model does not belong to the assigned provider');
    }
    provider = provider || await prisma.aIProvider.findUnique({ where: { id: model.providerId } });
  }
  return { providerId: provider?.id ?? null, modelId: model?.id ?? null };
}

async function createAgentRecord(req, data, activity = 'created') {
  await assertWithinLimit(orgId(req), 'agents', 1); // Phase 8 plan limit
  const assignment = await validateAssignment(data.providerId ?? null, data.modelId ?? null);
  const agent = await prisma.$transaction(async (tx) => {
    const created = await tx.agent.create({
      data: {
        ...data, ...assignment,
        organizationId: orgId(req), createdById: req.user.id,
        status: 'AVAILABLE', isTemplate: false, isArchived: false,
      },
    });
    await tx.agentVersion.create({
      data: { agentId: created.id, version: 1, snapshot: snapshotOf(created) },
    });
    return created;
  });
  await audit(req, 'agent.created', agent);
  emitAgentStatus({
    organizationId: orgId(req), agentId: agent.id, status: 'AVAILABLE', activity,
  });
  return prisma.agent.findUnique({ where: { id: agent.id }, include: agentInclude });
}

async function loadAgent(req, id = req.params.id) {
  const agent = await prisma.agent.findFirst({
    where: { id, organizationId: orgId(req) }, include: agentInclude,
  });
  if (!agent) throw new AgentError('NOT_FOUND', 'Agent not found in your organization', 404);
  return agent;
}

// Apply a patch; snapshot a new AgentVersion when a meaningful field
// actually changes. Seeded agents get their current state recorded as
// version 1 first, so history is never silently missing.
async function applyAgentUpdate(req, agent, patch) {
  const merged = { ...snapshotOf(agent), ...patch };
  const changed = SNAPSHOT_FIELDS.some(
    (f) => JSON.stringify(merged[f] ?? null) !== JSON.stringify(agent[f] ?? null));
  if (!changed) return { agent, versionCreated: false };
  const updated = await prisma.$transaction(async (tx) => {
    const versions = await tx.agentVersion.findMany({
      where: { agentId: agent.id }, orderBy: { version: 'desc' }, take: 1,
    });
    let next = 1;
    if (versions.length === 0) {
      await tx.agentVersion.create({
        data: { agentId: agent.id, version: 1, snapshot: snapshotOf(agent) },
      });
      next = 2;
    } else {
      next = versions[0].version + 1;
    }
    const row = await tx.agent.update({ where: { id: agent.id }, data: patch });
    await tx.agentVersion.create({
      data: { agentId: agent.id, version: next, snapshot: snapshotOf(row) },
    });
    return row;
  });
  return {
    agent: await prisma.agent.findUnique({ where: { id: updated.id }, include: agentInclude }),
    versionCreated: true,
  };
}

// ---------- agent CRUD ----------
const listQuerySchema = z.object({
  search: z.string().max(200).optional(),
  category: z.enum(AGENT_CATEGORIES).optional(),
  status: z.enum(['AVAILABLE', 'WORKING', 'THINKING', 'WAITING', 'REVIEWING',
    'COMPLETED', 'FAILED', 'OFFLINE', 'ARCHIVED']).optional(),
  archived: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

router.get('/agents', wrap(async (req, res) => {
  const q = listQuerySchema.parse(req.query);
  const where = { organizationId: orgId(req) };
  if (q.status === 'ARCHIVED' || q.archived === 'true') where.isArchived = true;
  else where.isArchived = false;
  if (q.status && q.status !== 'ARCHIVED') where.status = q.status;
  if (q.category) where.category = q.category;
  if (q.search) {
    where.OR = ['name', 'role', 'description', 'category'].map(
      (f) => ({ [f]: { contains: q.search, mode: 'insensitive' } }));
  }
  const [total, agents] = await Promise.all([
    prisma.agent.count({ where }),
    prisma.agent.findMany({
      where, include: agentInclude, orderBy: { createdAt: 'asc' },
      skip: (q.page - 1) * q.limit, take: q.limit,
    }),
  ]);
  res.json({
    agents,
    pagination: { page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)) },
  });
}));

router.post('/agents', members, wrap(async (req, res) => {
  const data = createSchema.parse(req.body);
  res.status(201).json({ agent: await createAgentRecord(req, data) });
}));

router.get('/agents/:id', wrap(async (req, res) => {
  const agent = await prisma.agent.findFirst({
    where: { id: req.params.id, organizationId: orgId(req) },
    include: {
      ...agentInclude,
      tasks: { orderBy: { createdAt: 'desc' }, take: 10 },
      executions: { orderBy: { createdAt: 'desc' }, take: 10 },
      _count: { select: { versions: true, conversations: true } },
    },
  });
  if (!agent) throw new AgentError('NOT_FOUND', 'Agent not found in your organization', 404);
  res.json({ agent });
}));

router.patch('/agents/:id', members, wrap(async (req, res) => {
  const agent = await loadAgent(req);
  const patch = patchSchema.parse(req.body);
  if ('providerId' in patch || 'modelId' in patch) {
    const assignment = await validateAssignment(
      'providerId' in patch ? patch.providerId : agent.providerId,
      'modelId' in patch ? patch.modelId : agent.modelId);
    patch.providerId = assignment.providerId;
    patch.modelId = assignment.modelId;
  }
  if (agent.isArchived && patch.isArchived === false) {
    await assertWithinLimit(orgId(req), 'agents', 1);
  }
  const { agent: updated, versionCreated } = await applyAgentUpdate(req, agent, patch);
  if (versionCreated) {
    await audit(req, 'agent.updated', updated);
    emitAgentStatus({
      organizationId: orgId(req), agentId: updated.id, status: updated.status,
      activity: 'updated', isArchived: updated.isArchived,
    });
  }
  res.json({ agent: updated, versionCreated });
}));

router.post('/agents/:id/duplicate', members, wrap(async (req, res) => {
  const agent = await loadAgent(req);
  const { name } = z.object({ name: z.string().trim().min(1).max(80).optional() }).strict().parse(req.body ?? {});
  const copy = await createAgentRecord(req, {
    ...snapshotOf(agent), name: name || `${agent.name} copy`.slice(0, 80),
  }, 'duplicated');
  await audit(req, 'agent.duplicated', copy, { sourceAgentId: agent.id });
  res.status(201).json({ agent: copy });
}));

router.post('/agents/:id/archive', members, wrap(async (req, res) => {
  const agent = await loadAgent(req);
  if (agent.isArchived) throw new AgentError('AGENT_ARCHIVED', 'Agent is already archived', 409);
  const { agent: updated } = await applyAgentUpdate(req, agent, { isArchived: true });
  await setAgentStatus(agent.id, orgId(req), 'OFFLINE', 'archived');
  const row = await loadAgent(req, agent.id);
  await audit(req, 'agent.archived', updated);
  res.json({ agent: row });
}));

router.post('/agents/:id/restore', members, wrap(async (req, res) => {
  const agent = await loadAgent(req);
  if (!agent.isArchived) throw new AgentError('AGENT_NOT_ARCHIVED', 'Agent is not archived', 409);
  await assertWithinLimit(orgId(req), 'agents', 1); // unarchiving consumes a slot
  const { agent: updated } = await applyAgentUpdate(req, agent, { isArchived: false });
  await setAgentStatus(agent.id, orgId(req), 'AVAILABLE', 'restored');
  const row = await loadAgent(req, agent.id);
  await audit(req, 'agent.restored', updated);
  res.json({ agent: row });
}));

router.get('/agents/:id/versions', wrap(async (req, res) => {
  const agent = await loadAgent(req);
  let versions = await prisma.agentVersion.findMany({
    where: { agentId: agent.id }, orderBy: { version: 'desc' }, take: 100,
  });
  if (versions.length === 0) {
    // Seeded agent never edited: record its current state as version 1.
    const baseline = await prisma.agentVersion.create({
      data: { agentId: agent.id, version: 1, snapshot: snapshotOf(agent) },
    });
    versions = [baseline];
  }
  res.json({ versions });
}));

router.post('/agents/:id/versions/:version/restore', members, wrap(async (req, res) => {
  const agent = await loadAgent(req);
  const versionNumber = Number(req.params.version);
  if (!Number.isInteger(versionNumber) || versionNumber < 1) {
    throw new AgentError('NOT_FOUND', 'Version not found', 404);
  }
  const version = await prisma.agentVersion.findUnique({
    where: { agentId_version: { agentId: agent.id, version: versionNumber } },
  });
  if (!version) throw new AgentError('NOT_FOUND', 'Version not found', 404);
  const snap = version.snapshot;
  const patch = Object.fromEntries(SNAPSHOT_FIELDS.map((f) => [f, snap[f] ?? null]));
  let warning = null;
  try {
    const assignment = await validateAssignment(patch.providerId, patch.modelId);
    patch.providerId = assignment.providerId;
    patch.modelId = assignment.modelId;
  } catch {
    patch.providerId = null; patch.modelId = null;
    warning = 'The version\'s provider/model assignment is no longer in the catalog, so it was cleared (org default will be used).';
  }
  if (agent.isArchived && patch.isArchived === false) {
    await assertWithinLimit(orgId(req), 'agents', 1);
  }
  const { agent: updated, versionCreated } = await applyAgentUpdate(req, agent, patch);
  if (updated.isArchived !== agent.isArchived) {
    await setAgentStatus(agent.id, orgId(req),
      updated.isArchived ? 'OFFLINE' : 'AVAILABLE', 'version_restored');
  } else if (versionCreated) {
    emitAgentStatus({
      organizationId: orgId(req), agentId: updated.id, status: updated.status,
      activity: 'version_restored', isArchived: updated.isArchived,
    });
  }
  await audit(req, 'agent.version_restored', updated, { restoredVersion: versionNumber });
  res.json({ agent: updated, versionCreated, ...(warning ? { warning } : {}) });
}));

// ---------- templates ----------
router.get('/agent-templates', wrap(async (req, res) => {
  const q = z.object({
    category: z.enum(AGENT_CATEGORIES).optional(),
    search: z.string().max(200).optional(),
  }).strict().parse(req.query);
  let templates = AGENT_TEMPLATES;
  if (q.category) templates = templates.filter((t) => t.category === q.category);
  if (q.search) {
    const needle = q.search.toLowerCase();
    templates = templates.filter((t) => [t.name, t.role, t.description, t.category, ...t.tags]
      .join(' ').toLowerCase().includes(needle));
  }
  res.json({ templates, categories: AGENT_CATEGORIES });
}));

router.get('/agent-templates/:slug', wrap(async (req, res) => {
  const template = templateBySlug(req.params.slug);
  if (!template) throw new AgentError('NOT_FOUND', 'Template not found', 404);
  res.json({ template });
}));

router.post('/agent-templates/:slug/instantiate', members, wrap(async (req, res) => {
  const template = templateBySlug(req.params.slug);
  if (!template) throw new AgentError('NOT_FOUND', 'Template not found', 404);
  const overrides = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    providerId: z.string().uuid().nullable().optional(),
    modelId: z.string().uuid().nullable().optional(),
  }).strict().parse(req.body ?? {});
  const { slug, tags, ...fields } = template;
  const agent = await createAgentRecord(req, { ...fields, ...overrides }, 'template_created');
  await audit(req, 'agent.created_from_template', agent, { templateSlug: slug });
  res.status(201).json({ agent });
}));

// ---------- simple creation: natural language -> reviewed draft ----------
const draftSchema = z.object({
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(120),
  category: z.enum(AGENT_CATEGORIES),
  description: z.string().max(1000).default(''),
  avatar: z.string().max(40).default('violet:◎'),
  systemPrompt: z.string().trim().min(20).max(20000),
  personality: z.string().max(1000).default(''),
  temperature: z.number().min(0).max(2).default(0.7),
  maxTokens: z.number().int().min(1).max(32000).default(4096),
  maxSteps: z.number().int().min(1).max(100).default(10),
  recommendedProviderSlug: z.string().nullable().optional(),
  recommendedModelSlug: z.string().nullable().optional(),
}).strict();

router.post('/agents/draft', members, generateLimiter, wrap(async (req, res) => {
  const data = z.object({
    description: z.string().trim().min(10).max(4000),
    providerSlug: z.string().min(1).optional(),
    modelSlug: z.string().min(1).optional(),
  }).strict().parse(req.body);
  const system = [
    'You are the AgentHub agent designer. Design one AI agent from the user description.',
    'Reply with ONLY a JSON object, no markdown fences, with exactly these keys:',
    'name, role, category, description, avatar, systemPrompt, personality, temperature, maxTokens, maxSteps, recommendedProviderSlug, recommendedModelSlug.',
    `category must be one of: ${AGENT_CATEGORIES.join(', ')}.`,
    'avatar is a "color:icon" key like "violet:◎" (colors: violet, indigo, sky, teal, emerald, amber, rose, slate).',
    'systemPrompt must be specific and operational: workflow steps, output format, guardrails, and language behaviour. Never invent credentials, clients or results.',
    'temperature 0-2, maxTokens 256-32000, maxSteps 1-100.',
    'recommendedProviderSlug/recommendedModelSlug: null unless the description clearly requires a specific provider or model.',
  ].join('\n');
  // Throws NO_PROVIDER_SELECTED (409) when nothing is connected — the
  // draft is never faked locally.
  const result = await gatewayGenerate({
    organization: req.organization, fetchImpl: fetchImpl(req),
    providerSlug: data.providerSlug, modelSlug: data.modelSlug,
    messages: [{ role: 'system', content: system }, { role: 'user', content: data.description }],
    temperature: 0.4, maxTokens: 1600,
  });
  let parsed;
  try {
    const start = result.text.indexOf('{');
    const end = result.text.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('no JSON object');
    parsed = draftSchema.parse(JSON.parse(result.text.slice(start, end + 1)));
  } catch {
    throw new AgentError('DRAFT_INVALID',
      'The model did not return a valid agent draft. Try again or use advanced creation.', 502);
  }
  // Recommendations are only kept if they exist in the real catalog.
  if (parsed.recommendedProviderSlug) {
    const provider = await prisma.aIProvider.findUnique({ where: { slug: parsed.recommendedProviderSlug } });
    if (!provider) { parsed.recommendedProviderSlug = null; parsed.recommendedModelSlug = null; }
    else if (parsed.recommendedModelSlug) {
      const model = await prisma.aIModel.findFirst({
        where: { providerId: provider.id, slug: parsed.recommendedModelSlug, isEnabled: true },
      });
      if (!model) parsed.recommendedModelSlug = null;
    }
  }
  // Returned for review/edit only — nothing is saved here.
  res.json({
    draft: parsed, providerSlug: result.providerSlug, modelSlug: result.modelSlug,
    usage: result.usage,
  });
}));

// ---------- streaming agent execution (playground + chat) ----------
function systemMessage(config) {
  const parts = [config.systemPrompt];
  if (config.personality) parts.push(`Personality: ${config.personality}`);
  return { role: 'system', content: parts.join('\n\n') };
}

// Preflights the gateway target (clear JSON error, no side effects),
// claims the saved agent's status, then streams. prepare() runs after
// the claim and returns the messages; onSuccess/onFailure persist
// outcomes and may add fields to the final SSE event.
async function streamAgentReply(req, res, { config, agentId, activity = 'chat', prepare, onSuccess, onFailure }) {
  await resolveGatewayTarget(req.organization, {
    providerSlug: config.providerSlug, modelSlug: config.modelSlug,
  });
  if (agentId) {
    const claimed = await prisma.agent.updateMany({
      where: { id: agentId, isArchived: false, status: { notIn: ['WORKING', 'THINKING'] } },
      data: { status: 'THINKING', currentActivity: activity },
    });
    if (claimed.count === 0) {
      const agent = await prisma.agent.findUnique({ where: { id: agentId } });
      if (agent?.isArchived) throw new AgentError('AGENT_ARCHIVED', 'This agent is archived. Restore it to chat.', 409);
      throw new AgentError('AGENT_BUSY', 'This agent is already working on a reply.', 409);
    }
    emitAgentStatus({
      organizationId: orgId(req), agentId, status: 'THINKING', activity,
    });
  }
  const release = async (status) => {
    if (agentId) await setAgentStatus(agentId, orgId(req), status, activity);
  };
  let messages;
  let sources = [];
  try {
    const prepared = await prepare();
    if (Array.isArray(prepared)) messages = prepared;
    else { messages = prepared.messages; sources = prepared.sources || []; }
  } catch (err) {
    await release('AVAILABLE');
    throw err;
  }
  const send = (event, payload) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  let text = '';
  let donePayload = null;
  try {
    const stream = gatewayStream({
      organization: req.organization, fetchImpl: fetchImpl(req),
      providerSlug: config.providerSlug, modelSlug: config.modelSlug,
      messages, temperature: config.temperature, maxTokens: config.maxTokens,
      agentId: agentId ?? undefined,
    });
    const first = await stream.next();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    const handle = async (event) => {
      if (event.type === 'meta') {
        if (agentId) await setAgentStatus(agentId, orgId(req), 'WORKING', activity);
        send('meta', event);
      } else if (event.type === 'delta') {
        text += event.text;
        send('delta', event);
      } else if (event.type === 'done') {
        donePayload = event;
      }
    };
    if (!first.done) await handle(first.value);
    for await (const event of stream) await handle(event);
    const extra = onSuccess ? await onSuccess({ text, done: donePayload, sources }) : {};
    await release('AVAILABLE');
    send('done', { ...donePayload, sources, ...extra });
    res.end();
  } catch (err) {
    await release('FAILED');
    const extra = onFailure ? await onFailure(err).catch(() => ({})) : {};
    if (!res.headersSent) throw err;
    send('error', {
      error: {
        code: err instanceof ProviderError ? `PROVIDER_${err.code}` : (err.code || 'INTERNAL'),
        message: err.message || 'Stream failed',
      },
      ...extra,
    });
    res.end();
  }
}

const draftConfigSchema = z.object({
  name: z.string().max(80).optional(),
  systemPrompt: z.string().trim().min(1).max(20000),
  personality: z.string().max(1000).default(''),
  temperature: z.number().min(0).max(2).default(0.7),
  maxTokens: z.number().int().min(1).max(32000).default(4096),
  providerSlug: z.string().min(1).optional(),
  modelSlug: z.string().min(1).optional(),
}).strict();
const chatTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(20000),
}).strict();

router.post('/agents/playground/stream', members, generateLimiter, async (req, res, next) => {
  try {
    const data = z.object({
      agentId: z.string().uuid().optional(),
      draft: draftConfigSchema.optional(),
      prompt: z.string().trim().min(1).max(20000).optional(),
      messages: z.array(chatTurnSchema).min(1).max(50).optional(),
    }).strict()
      .refine((d) => Boolean(d.agentId) !== Boolean(d.draft), { message: 'Provide agentId or draft, not both' })
      .refine((d) => d.prompt || d.messages, { message: 'prompt or messages is required' })
      .parse(req.body);
    let config; let agentId = null;
    if (data.agentId) {
      const agent = await loadAgent(req, data.agentId);
      if (agent.isArchived) throw new AgentError('AGENT_ARCHIVED', 'This agent is archived. Restore it to test it.', 409);
      if (agent.permissions?.canChat === false) throw new AgentError('CHAT_DISABLED', 'Chat is disabled in this agent\'s permissions.', 403);
      agentId = agent.id;
      config = {
        systemPrompt: agent.systemPrompt, personality: agent.personality,
        temperature: agent.temperature, maxTokens: agent.maxTokens,
        providerSlug: agent.provider?.slug, modelSlug: agent.model?.slug,
      };
    } else {
      config = data.draft;
    }
    const turns = data.messages || [{ role: 'user', content: data.prompt }];
    // Ephemeral: usage is recorded, no conversation/message rows are written.
    await streamAgentReply(req, res, {
      config, agentId, activity: 'playground',
      prepare: async () => {
        const lastUser = [...turns].reverse().find((t) => t.role === 'user');
        const rag = agentId && lastUser ? await ragForAgent({
          organizationId: orgId(req), userId: req.user.id, agentId,
          query: lastUser.content, fetchImpl: fetchImpl(req),
        }) : null;
        if (!rag) return [systemMessage(config), ...turns];
        const sys = systemMessage(config);
        sys.content += `\n\n${rag.systemNote}`;
        const withContext = turns.map((t, i) => (i === turns.length - 1 && t.role === 'user'
          ? { ...t, content: `${rag.contextBlock}\n\n${t.content}` } : t));
        return { messages: [sys, ...withContext], sources: rag.sources };
      },
    });
  } catch (err) { handleError(err, res, next); }
});

// ---------- persistent individual agent chat ----------
const conversationInclude = {
  agent: { select: { id: true, name: true, role: true, avatar: true, status: true, isArchived: true } },
  _count: { select: { messages: true } },
  messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { role: true, content: true, createdAt: true } },
};
const publicConversation = (c) => ({
  id: c.id, title: c.title, agentId: c.agentId, agent: c.agent,
  messageCount: c._count.messages,
  lastMessage: c.messages[0] ?? null,
  createdAt: c.createdAt, updatedAt: c.updatedAt,
});

router.post('/conversations', members, wrap(async (req, res) => {
  const data = z.object({
    agentId: z.string().uuid(),
    title: z.string().trim().min(1).max(160).optional(),
  }).strict().parse(req.body);
  const agent = await loadAgent(req, data.agentId);
  if (agent.isArchived) throw new AgentError('AGENT_ARCHIVED', 'This agent is archived. Restore it to chat.', 409);
  const conversation = await prisma.conversation.create({
    data: {
      organizationId: orgId(req), userId: req.user.id, agentId: agent.id,
      title: data.title || `Chat with ${agent.name}`,
    },
    include: conversationInclude,
  });
  res.status(201).json({ conversation: publicConversation(conversation) });
}));

router.get('/conversations', wrap(async (req, res) => {
  const q = z.object({
    agentId: z.string().uuid().optional(),
    search: z.string().max(200).optional(),
  }).strict().parse(req.query);
  const where = { organizationId: orgId(req), userId: req.user.id };
  if (q.agentId) where.agentId = q.agentId;
  if (q.search) {
    where.OR = [
      { title: { contains: q.search, mode: 'insensitive' } },
      { messages: { some: { content: { contains: q.search, mode: 'insensitive' } } } },
    ];
  }
  const conversations = await prisma.conversation.findMany({
    where, include: conversationInclude, orderBy: { updatedAt: 'desc' }, take: 100,
  });
  res.json({ conversations: conversations.map(publicConversation) });
}));

async function loadConversation(req, id = req.params.id) {
  const conversation = await prisma.conversation.findFirst({
    where: { id, organizationId: orgId(req), userId: req.user.id },
    include: { agent: { include: agentInclude } },
  });
  if (!conversation) throw new AgentError('NOT_FOUND', 'Conversation not found', 404);
  return conversation;
}

router.get('/conversations/:id', wrap(async (req, res) => {
  const conversation = await loadConversation(req);
  const messages = await prisma.message.findMany({
    where: { conversationId: conversation.id }, orderBy: { createdAt: 'asc' }, take: 500,
  });
  res.json({
    conversation: {
      id: conversation.id, title: conversation.title, agentId: conversation.agentId,
      agent: conversation.agent, createdAt: conversation.createdAt, updatedAt: conversation.updatedAt,
    },
    messages,
  });
}));

router.patch('/conversations/:id', members, wrap(async (req, res) => {
  const conversation = await loadConversation(req);
  const { title } = z.object({ title: z.string().trim().min(1).max(160) }).strict().parse(req.body);
  const updated = await prisma.conversation.update({
    where: { id: conversation.id }, data: { title }, include: conversationInclude,
  });
  res.json({ conversation: publicConversation(updated) });
}));

router.delete('/conversations/:id', members, wrap(async (req, res) => {
  const conversation = await loadConversation(req);
  await prisma.conversation.delete({ where: { id: conversation.id } });
  res.json({ ok: true });
}));

router.post('/conversations/:id/messages/stream', members, generateLimiter, async (req, res, next) => {
  try {
    const conversation = await loadConversation(req);
    const { content } = z.object({
      content: z.string().trim().min(1).max(20000),
    }).strict().parse(req.body);
    const agent = conversation.agent;
    if (!agent) throw new AgentError('NOT_FOUND', 'This conversation has no agent', 404);
    if (agent.isArchived) throw new AgentError('AGENT_ARCHIVED', 'This agent is archived. Restore it to chat.', 409);
    if (agent.permissions?.canChat === false) {
      throw new AgentError('CHAT_DISABLED', 'Chat is disabled in this agent\'s permissions.', 403);
    }
    const config = {
      systemPrompt: agent.systemPrompt, personality: agent.personality,
      temperature: agent.temperature, maxTokens: agent.maxTokens,
      providerSlug: agent.provider?.slug, modelSlug: agent.model?.slug,
    };
    let userMessage = null;
    await streamAgentReply(req, res, {
      config, agentId: agent.id, activity: 'chat',
      prepare: async () => {
        userMessage = await prisma.message.create({
          data: { conversationId: conversation.id, userId: req.user.id, role: 'user', content },
        });
        const history = await prisma.message.findMany({
          where: { conversationId: conversation.id },
          orderBy: { createdAt: 'desc' }, take: 60,
        });
        const turns = history.reverse()
          .filter((m) => ['user', 'assistant'].includes(m.role) && !m.metadata?.error)
          .slice(-30)
          .map((m) => ({ role: m.role, content: m.content }));
        const rag = await ragForAgent({
          organizationId: orgId(req), userId: req.user.id, agentId: agent.id,
          query: content, fetchImpl: fetchImpl(req),
        });
        const isFirst = history.length === 1;
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: isFirst && conversation.title.startsWith('Chat with ')
            ? { title: content.slice(0, 80) } : {},
        }).catch(() => {});
        if (!rag) return [systemMessage(config), ...turns];
        const sys = systemMessage(config);
        sys.content += `\n\n${rag.systemNote}`;
        const withContext = turns.map((t, i) => (i === turns.length - 1 && t.role === 'user'
          ? { ...t, content: `${rag.contextBlock}\n\n${t.content}` } : t));
        return { messages: [sys, ...withContext], sources: rag.sources };
      },
      onSuccess: async ({ text, done, sources }) => {
        const message = await prisma.message.create({
          data: {
            conversationId: conversation.id, role: 'assistant', content: text,
            metadata: {
              providerSlug: done?.providerSlug ?? null, modelSlug: done?.modelSlug ?? null,
              usage: done?.usage ?? null, sources: sources || [],
            },
          },
        });
        await prisma.conversation.update({
          where: { id: conversation.id }, data: { updatedAt: new Date() },
        }).catch(() => {});
        return { conversationId: conversation.id, userMessageId: userMessage?.id, messageId: message.id };
      },
      onFailure: async (err) => {
        if (!userMessage) return {};
        const message = await prisma.message.create({
          data: {
            conversationId: conversation.id, role: 'assistant',
            content: `Error: ${err.message || 'The model call failed.'}`,
            metadata: {
              error: {
                code: err instanceof ProviderError ? `PROVIDER_${err.code}` : (err.code || 'INTERNAL'),
                message: err.message || 'Stream failed',
              },
            },
          },
        });
        return { conversationId: conversation.id, userMessageId: userMessage.id, messageId: message.id };
      },
    });
  } catch (err) { handleError(err, res, next); }
});

export default router;
