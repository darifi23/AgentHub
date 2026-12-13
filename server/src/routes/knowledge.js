// Phase 6 — Tools + Knowledge routes: knowledge bases, document
// upload/processing, retrieval search, tool registry/permissions/
// execution/approval, and MCP server registration/discovery.
// Uploaded files live under server/uploads/<orgId>/ and are NEVER
// served statically; content reaches clients only as extracted chunks.
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { encryptSecret, keyHint, EncryptionConfigError } from '../lib/crypto.js';
import { ProviderError } from '../lib/providers/index.js';
import { GatewayError } from '../lib/gateway.js';
import {
  KnowledgeError, UPLOAD_ROOT, MAX_UPLOAD_BYTES, ALLOWED_EXTENSIONS,
  kbVisibleToUser, agentAccessibleKbIds, processDocument, searchKnowledge,
} from '../lib/knowledge.js';
import {
  ToolError, ensureBuiltinTools, executeTool, decideToolCall,
  mcpInitializeAndList, publicToolCall, assertPublicUrl,
} from '../lib/tools.js';
import { assertWithinLimit, usageSnapshot } from '../lib/plans.js';

const router = Router();
router.use(requireAuth);
const members = requireRole('OWNER', 'ADMIN', 'MEMBER');
const admins = requireRole('OWNER', 'ADMIN');
const uploadLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const toolLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const orgId = (req) => req.organization.id;
const fetchImpl = (req) => req.app.locals.fetchImpl || globalThis.fetch;
const toolCtx = (req) => ({
  fetchImpl: fetchImpl(req),
  toolFetchImpl: req.app.locals.toolFetchImpl || globalThis.fetch,
  dnsLookup: req.app.locals.dnsLookup,
});

function handleError(err, res, next) {
  if (err instanceof multer.MulterError) {
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      error: {
        code: tooLarge ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED',
        message: tooLarge ? `File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024}MB limit` : err.message,
      },
    });
  }
  if (err instanceof ProviderError) {
    return res.status(err.httpStatus).json({
      error: { code: `PROVIDER_${err.code}`, message: err.message, provider: err.provider },
    });
  }
  if (err instanceof KnowledgeError || err instanceof ToolError
    || err instanceof GatewayError || err instanceof EncryptionConfigError) {
    return res.status(err.httpStatus || err.status || 400)
      .json({ error: { code: err.code, message: err.message, ...(err.toolCall ? { toolCall: err.toolCall } : {}) } });
  }
  return next(err);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { handleError(err, res, next); }
};
const audit = (req, action, entity, entityId, metadata = {}) => prisma.auditLog.create({
  data: { organizationId: orgId(req), userId: req.user.id, action, entity, entityId, metadata },
}).catch(() => {});

// ---------- knowledge bases ----------
const kbInclude = {
  _count: { select: { documents: true } },
  team: { select: { id: true, name: true } },
  agent: { select: { id: true, name: true } },
  owner: { select: { id: true, name: true } },
};
const publicKb = (kb) => ({
  id: kb.id, name: kb.name, description: kb.description, scope: kb.scope,
  ownerUserId: kb.ownerUserId, owner: kb.owner, agentId: kb.agentId, agent: kb.agent,
  teamId: kb.teamId, team: kb.team, documentCount: kb._count?.documents ?? 0,
  createdAt: kb.createdAt, updatedAt: kb.updatedAt,
});

async function loadKb(req, id = req.params.id) {
  const kb = await prisma.knowledgeBase.findFirst({
    where: { id, organizationId: orgId(req) }, include: kbInclude,
  });
  if (!kb || !kbVisibleToUser(kb, req.user.id)) {
    throw new KnowledgeError('NOT_FOUND', 'Knowledge base not found', 404);
  }
  return kb;
}

const kbSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).default(''),
  scope: z.enum(['PERSONAL', 'ORGANIZATION', 'TEAM', 'AGENT']),
  teamId: z.string().uuid().nullable().optional(),
  agentId: z.string().uuid().nullable().optional(),
}).strict();

async function validateKbScope(req, data) {
  if (data.scope === 'TEAM') {
    if (!data.teamId) throw new KnowledgeError('VALIDATION', 'TEAM scope requires teamId', 400);
    const team = await prisma.team.findFirst({ where: { id: data.teamId, organizationId: orgId(req) } });
    if (!team) throw new KnowledgeError('NOT_FOUND', 'Team not found', 404);
  }
  if (data.scope === 'AGENT') {
    if (!data.agentId) throw new KnowledgeError('VALIDATION', 'AGENT scope requires agentId', 400);
    const agent = await prisma.agent.findFirst({ where: { id: data.agentId, organizationId: orgId(req) } });
    if (!agent) throw new KnowledgeError('NOT_FOUND', 'Agent not found', 404);
  }
}

router.get('/knowledge-bases', wrap(async (req, res) => {
  const kbs = await prisma.knowledgeBase.findMany({
    where: { organizationId: orgId(req) }, include: kbInclude, orderBy: { createdAt: 'asc' }, take: 200,
  });
  res.json({ knowledgeBases: kbs.filter((kb) => kbVisibleToUser(kb, req.user.id)).map(publicKb) });
}));

router.post('/knowledge-bases', members, wrap(async (req, res) => {
  const data = kbSchema.parse(req.body);
  await validateKbScope(req, data);
  const kb = await prisma.knowledgeBase.create({
    data: {
      organizationId: orgId(req), name: data.name, description: data.description,
      scope: data.scope,
      ownerUserId: data.scope === 'PERSONAL' ? req.user.id : null,
      teamId: data.scope === 'TEAM' ? data.teamId : null,
      agentId: data.scope === 'AGENT' ? data.agentId : null,
    },
    include: kbInclude,
  });
  await audit(req, 'knowledge_base.created', 'KnowledgeBase', kb.id, { scope: kb.scope });
  res.status(201).json({ knowledgeBase: publicKb(kb) });
}));

router.patch('/knowledge-bases/:id', members, wrap(async (req, res) => {
  const kb = await loadKb(req);
  const data = kbSchema.partial().parse(req.body);
  const merged = {
    scope: data.scope ?? kb.scope,
    teamId: data.teamId !== undefined ? data.teamId : kb.teamId,
    agentId: data.agentId !== undefined ? data.agentId : kb.agentId,
  };
  await validateKbScope(req, merged);
  const updated = await prisma.knowledgeBase.update({
    where: { id: kb.id },
    data: {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.description !== undefined ? { description: data.description } : {}),
      scope: merged.scope,
      ownerUserId: merged.scope === 'PERSONAL' ? (kb.ownerUserId || req.user.id) : null,
      teamId: merged.scope === 'TEAM' ? merged.teamId : null,
      agentId: merged.scope === 'AGENT' ? merged.agentId : null,
    },
    include: kbInclude,
  });
  await audit(req, 'knowledge_base.updated', 'KnowledgeBase', kb.id, { scope: updated.scope });
  res.json({ knowledgeBase: publicKb(updated) });
}));

router.delete('/knowledge-bases/:id', members, wrap(async (req, res) => {
  const kb = await loadKb(req);
  const docs = await prisma.document.findMany({
    where: { knowledgeBaseId: kb.id }, select: { storageKey: true },
  });
  await prisma.knowledgeBase.delete({ where: { id: kb.id } });
  await Promise.all(docs.map((d) => fs.rm(d.storageKey, { force: true }).catch(() => {})));
  await audit(req, 'knowledge_base.deleted', 'KnowledgeBase', kb.id, { documents: docs.length });
  res.json({ ok: true });
}));

// ---------- documents ----------
const publicDoc = (d) => ({
  id: d.id, knowledgeBaseId: d.knowledgeBaseId, filename: d.filename,
  mimeType: d.mimeType, sizeBytes: d.sizeBytes, status: d.status,
  error: d.error, extractedChars: d.extractedChars,
  embeddingModel: d.embeddingModel, processingNote: d.processingNote,
  chunkCount: d._count?.chunks ?? d.chunkCount ?? 0,
  createdAt: d.createdAt, updatedAt: d.updatedAt,
});

router.get('/knowledge-bases/:id/documents', wrap(async (req, res) => {
  const kb = await loadKb(req);
  const documents = await prisma.document.findMany({
    where: { knowledgeBaseId: kb.id, organizationId: orgId(req) },
    include: { _count: { select: { chunks: true } } },
    orderBy: { createdAt: 'desc' }, take: 500,
  });
  res.json({ documents: documents.map(publicDoc) });
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

router.post('/knowledge-bases/:id/documents', members, uploadLimiter,
  (req, res, next) => upload.single('file')(req, res, (err) => (err ? handleError(err, res, next) : next())),
  wrap(async (req, res) => {
    const kb = await loadKb(req);
    if (!req.file) throw new KnowledgeError('VALIDATION', 'Attach a file in the "file" field', 400);
    const ext = path.extname(req.file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS[ext]) {
      throw new KnowledgeError('UNSUPPORTED_FILE_TYPE',
        `Unsupported file type "${ext || 'none'}". Allowed: PDF, DOCX, TXT, CSV, XLSX, Markdown.`, 415);
    }
    // Phase 8 plan limits: document count + storage bytes.
    await assertWithinLimit(orgId(req), 'documents', 1);
    const snap = await usageSnapshot(orgId(req));
    await assertWithinLimit(orgId(req), 'storageBytes', req.file.size, snap.usage.storageBytes);
    const dir = path.join(UPLOAD_ROOT, orgId(req));
    await fs.mkdir(dir, { recursive: true });
    const storageKey = path.join(dir, `${crypto.randomUUID()}${ext}`);
    await fs.writeFile(storageKey, req.file.buffer);
    const doc = await prisma.document.create({
      data: {
        organizationId: orgId(req), knowledgeBaseId: kb.id,
        uploadedById: req.user.id,
        filename: path.basename(req.file.originalname).slice(0, 200),
        mimeType: ALLOWED_EXTENSIONS[ext], sizeBytes: req.file.size,
        storageKey, status: 'UPLOADED',
      },
    });
    await audit(req, 'document.uploaded', 'Document', doc.id,
      { filename: doc.filename, sizeBytes: doc.sizeBytes, knowledgeBaseId: kb.id });
    try {
      const processed = await processDocument(doc.id, { fetchImpl: fetchImpl(req) });
      res.status(201).json({ document: publicDoc(processed) });
    } catch (err) {
      // Processing failure is recorded on the document; the upload
      // itself succeeded, so return the FAILED document honestly.
      const failed = await prisma.document.findUnique({
        where: { id: doc.id }, include: { _count: { select: { chunks: true } } },
      });
      res.status(201).json({ document: publicDoc(failed), processingError: err.message });
    }
  }));

async function loadDocument(req, id = req.params.id) {
  const doc = await prisma.document.findFirst({
    where: { id, organizationId: orgId(req) },
    include: { knowledgeBase: true, _count: { select: { chunks: true } } },
  });
  if (!doc || !kbVisibleToUser(doc.knowledgeBase, req.user.id)) {
    throw new KnowledgeError('NOT_FOUND', 'Document not found', 404);
  }
  return doc;
}

router.post('/documents/:id/reprocess', members, uploadLimiter, wrap(async (req, res) => {
  const doc = await loadDocument(req);
  try {
    const processed = await processDocument(doc.id, { fetchImpl: fetchImpl(req) });
    await audit(req, 'document.reprocessed', 'Document', doc.id, { status: processed.status });
    res.json({ document: publicDoc(processed) });
  } catch (err) {
    const failed = await loadDocument(req);
    res.json({ document: publicDoc(failed), processingError: err.message });
  }
}));

router.delete('/documents/:id', members, wrap(async (req, res) => {
  const doc = await loadDocument(req);
  await prisma.document.delete({ where: { id: doc.id } }); // chunks cascade
  await fs.rm(doc.storageKey, { force: true }).catch(() => {});
  await audit(req, 'document.deleted', 'Document', doc.id, { filename: doc.filename });
  res.json({ ok: true });
}));

// ---------- search ----------
router.post('/knowledge/search', toolLimiter, wrap(async (req, res) => {
  const data = z.object({
    query: z.string().trim().min(1).max(2000),
    agentId: z.string().uuid().optional(),
    knowledgeBaseId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(20).default(5),
    mode: z.enum(['auto', 'lexical', 'semantic']).default('auto'),
  }).strict().parse(req.body);
  if (data.agentId) {
    const agent = await prisma.agent.findFirst({
      where: { id: data.agentId, organizationId: orgId(req) }, select: { id: true },
    });
    if (!agent) throw new KnowledgeError('NOT_FOUND', 'Agent not found', 404);
  }
  const result = await searchKnowledge({
    organizationId: orgId(req), userId: req.user.id, agentId: data.agentId ?? null,
    query: data.query, limit: data.limit, mode: data.mode,
    knowledgeBaseId: data.knowledgeBaseId ?? null, fetchImpl: fetchImpl(req),
  });
  res.json(result);
}));

// Agent knowledge/tool access summary (agent detail page).
router.get('/agents/:id/access', wrap(async (req, res) => {
  const agent = await prisma.agent.findFirst({
    where: { id: req.params.id, organizationId: orgId(req) },
    select: { id: true, name: true, permissions: true },
  });
  if (!agent) throw new KnowledgeError('NOT_FOUND', 'Agent not found', 404);
  await ensureBuiltinTools();
  const [kbIds, grants, tools] = await Promise.all([
    agentAccessibleKbIds(orgId(req), agent.id, req.user.id),
    prisma.agentToolPermission.findMany({ where: { agentId: agent.id }, select: { toolId: true } }),
    prisma.tool.findMany({
      where: { OR: [{ organizationId: null }, { organizationId: orgId(req) }] },
      orderBy: { name: 'asc' },
    }),
  ]);
  const kbs = await prisma.knowledgeBase.findMany({
    where: { id: { in: kbIds } }, include: kbInclude, orderBy: { createdAt: 'asc' },
  });
  const granted = new Set(grants.map((g) => g.toolId));
  res.json({
    agentId: agent.id,
    canUseTools: agent.permissions?.canUseTools !== false,
    knowledgeBases: kbs.map(publicKb),
    tools: tools.map((t) => ({
      id: t.id, slug: t.slug, name: t.name, kind: t.kind,
      isEnabled: t.isEnabled, requiresApproval: t.requiresApproval,
      granted: granted.has(t.id),
    })),
  });
}));

// ---------- tools ----------
const publicTool = (t, grantedAgentIds) => ({
  id: t.id, slug: t.slug, name: t.name, description: t.description, kind: t.kind,
  inputSchema: t.inputSchema, outputSchema: t.outputSchema,
  requiresApproval: t.requiresApproval, timeoutMs: t.timeoutMs,
  isEnabled: t.isEnabled,
  status: t.isEnabled ? 'ENABLED' : 'NOT_CONNECTED',
  ...(grantedAgentIds ? { grantedAgentIds } : {}),
});

router.get('/tools', wrap(async (req, res) => {
  await ensureBuiltinTools();
  const tools = await prisma.tool.findMany({
    where: { OR: [{ organizationId: null }, { organizationId: orgId(req) }] },
    include: { permissions: { where: { agent: { organizationId: orgId(req) } }, select: { agentId: true } } },
    orderBy: [{ kind: 'asc' }, { name: 'asc' }],
  });
  const agents = await prisma.agent.findMany({
    where: { organizationId: orgId(req), isArchived: false },
    select: { id: true, name: true, role: true, avatar: true, permissions: true },
    orderBy: { createdAt: 'asc' },
  });
  res.json({
    tools: tools.map((t) => publicTool(t, t.permissions.map((p) => p.agentId))),
    agents,
  });
}));

router.post('/tools/:slug/permissions', admins, wrap(async (req, res) => {
  const { agentId, granted } = z.object({
    agentId: z.string().uuid(), granted: z.boolean(),
  }).strict().parse(req.body);
  await ensureBuiltinTools();
  const tool = await prisma.tool.findFirst({
    where: { slug: req.params.slug, OR: [{ organizationId: null }, { organizationId: orgId(req) }] },
  });
  if (!tool) throw new ToolError('NOT_FOUND', 'Tool not found', 404);
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, organizationId: orgId(req) }, select: { id: true },
  });
  if (!agent) throw new ToolError('NOT_FOUND', 'Agent not found', 404);
  if (granted) {
    await prisma.agentToolPermission.upsert({
      where: { agentId_toolId: { agentId, toolId: tool.id } },
      update: {}, create: { agentId, toolId: tool.id, grantedBy: req.user.id },
    });
  } else {
    await prisma.agentToolPermission.deleteMany({ where: { agentId, toolId: tool.id } });
  }
  await audit(req, granted ? 'tool.granted' : 'tool.revoked', 'Tool', tool.id,
    { slug: tool.slug, agentId });
  res.json({ ok: true, slug: tool.slug, agentId, granted });
}));

router.post('/tools/:slug/execute', members, toolLimiter, wrap(async (req, res) => {
  const data = z.object({
    agentId: z.string().uuid().optional(),
    input: z.record(z.unknown()).default({}),
  }).strict().parse(req.body);
  const result = await executeTool({
    organizationId: orgId(req), userId: req.user.id,
    agentId: data.agentId ?? null, slug: req.params.slug,
    input: data.input, ctx: toolCtx(req),
  });
  res.status(result.pendingApproval ? 202 : 200).json(result);
}));

router.get('/tool-calls', members, wrap(async (req, res) => {
  const q = z.object({
    status: z.enum(['PENDING_APPROVAL', 'RUNNING', 'COMPLETED', 'FAILED', 'REJECTED']).optional(),
    agentId: z.string().uuid().optional(),
  }).strict().parse(req.query);
  const calls = await prisma.toolCall.findMany({
    where: {
      organizationId: orgId(req),
      ...(q.status ? { status: q.status } : {}),
      ...(q.agentId ? { agentId: q.agentId } : {}),
    },
    include: { tool: { select: { slug: true, name: true } } },
    orderBy: { createdAt: 'desc' }, take: 100,
  });
  res.json({ toolCalls: calls.map((c) => publicToolCall(c, c.tool)) });
}));

router.post('/tool-calls/:id/approve', members, toolLimiter, wrap(async (req, res) => {
  const result = await decideToolCall({
    organizationId: orgId(req), userId: req.user.id,
    toolCallId: req.params.id, approve: true, ctx: toolCtx(req),
  });
  res.json(result);
}));
router.post('/tool-calls/:id/reject', members, wrap(async (req, res) => {
  const result = await decideToolCall({
    organizationId: orgId(req), userId: req.user.id,
    toolCallId: req.params.id, approve: false, ctx: toolCtx(req),
  });
  res.json(result);
}));

// ---------- MCP servers ----------
const publicMcp = (s, toolCount) => ({
  id: s.id, name: s.name, url: s.url, status: s.status,
  authHeaderName: s.authHeaderName, authHint: s.authHint,
  requireApproval: s.requireApproval, lastError: s.lastError,
  lastDiscoveredAt: s.lastDiscoveredAt, toolCount: toolCount ?? null,
  createdAt: s.createdAt, updatedAt: s.updatedAt,
});

router.get('/mcp-servers', wrap(async (req, res) => {
  const servers = await prisma.mcpServer.findMany({
    where: { organizationId: orgId(req) }, orderBy: { createdAt: 'asc' },
  });
  const counts = await prisma.tool.groupBy({
    by: ['organizationId'],
    where: { organizationId: orgId(req), kind: 'mcp' },
    _count: true,
  }).catch(() => []);
  const tools = await prisma.tool.findMany({
    where: { organizationId: orgId(req), kind: 'mcp' }, select: { config: true },
  });
  const byServer = new Map();
  for (const t of tools) {
    const id = t.config?.mcpServerId;
    byServer.set(id, (byServer.get(id) || 0) + 1);
  }
  void counts;
  res.json({ mcpServers: servers.map((s) => publicMcp(s, byServer.get(s.id) || 0)) });
}));

router.post('/mcp-servers', admins, wrap(async (req, res) => {
  const data = z.object({
    name: z.string().trim().min(1).max(120),
    url: z.string().trim().url().max(2000),
    authHeaderName: z.string().trim().min(1).max(80).optional(),
    authHeaderValue: z.string().min(1).max(4000).optional(),
    requireApproval: z.boolean().default(true),
  }).strict()
    .refine((d) => Boolean(d.authHeaderName) === Boolean(d.authHeaderValue),
      { message: 'authHeaderName and authHeaderValue must be provided together' })
    .parse(req.body);
  // SSRF-validate at registration time too (localhost only via dev flag).
  await assertPublicUrl(data.url, {
    dnsLookup: req.app.locals.dnsLookup,
    allowLocalhost: process.env.MCP_ALLOW_LOCALHOST === 'true',
  });
  const server = await prisma.mcpServer.create({
    data: {
      organizationId: orgId(req), createdById: req.user.id,
      name: data.name, url: data.url, requireApproval: data.requireApproval,
      authHeaderName: data.authHeaderName ?? null,
    },
  });
  if (data.authHeaderValue) {
    const encrypted = encryptSecret(data.authHeaderValue, `${orgId(req)}:mcp:${server.id}`);
    await prisma.mcpServer.update({
      where: { id: server.id },
      data: {
        encryptedAuthValue: encrypted.ciphertext, authIv: encrypted.iv,
        authTag: encrypted.authTag, authHint: keyHint(data.authHeaderValue),
      },
    });
  }
  const fresh = await prisma.mcpServer.findUnique({ where: { id: server.id } });
  await audit(req, 'mcp.registered', 'McpServer', server.id, { name: server.name });
  res.status(201).json({ mcpServer: publicMcp(fresh, 0) });
}));

router.post('/mcp-servers/:id/discover', admins, toolLimiter, wrap(async (req, res) => {
  const server = await prisma.mcpServer.findFirst({
    where: { id: req.params.id, organizationId: orgId(req) },
  });
  if (!server) throw new ToolError('NOT_FOUND', 'MCP server not found', 404);
  try {
    const { serverInfo, tools } = await mcpInitializeAndList(server, toolCtx(req));
    const seen = [];
    for (const t of tools) {
      const slug = `mcp:${server.id}:${t.name}`;
      seen.push(slug);
      await prisma.tool.upsert({
        where: { slug },
        update: {
          name: t.name, description: t.description || '',
          inputSchema: t.inputSchema || {}, isEnabled: true,
          requiresApproval: server.requireApproval,
          config: { mcpServerId: server.id, toolName: t.name },
        },
        create: {
          organizationId: orgId(req), slug, name: t.name,
          description: t.description || '', kind: 'mcp',
          config: { mcpServerId: server.id, toolName: t.name },
          inputSchema: t.inputSchema || {}, outputSchema: {},
          requiresApproval: server.requireApproval, timeoutMs: 30000, isEnabled: true,
        },
      });
    }
    // Tools the server no longer lists are disabled, not deleted, so
    // permission grants/history stay intact.
    const existing = await prisma.tool.findMany({
      where: { organizationId: orgId(req), kind: 'mcp' }, select: { id: true, slug: true, config: true },
    });
    for (const t of existing) {
      if (t.config?.mcpServerId === server.id && !seen.includes(t.slug)) {
        await prisma.tool.update({ where: { id: t.id }, data: { isEnabled: false } });
      }
    }
    const updated = await prisma.mcpServer.update({
      where: { id: server.id },
      data: { status: 'DISCOVERED', lastError: null, lastDiscoveredAt: new Date() },
    });
    await audit(req, 'mcp.discovered', 'McpServer', server.id, { tools: tools.length });
    res.json({ mcpServer: publicMcp(updated, tools.length), serverInfo, toolsImported: tools.length });
  } catch (err) {
    await prisma.mcpServer.update({
      where: { id: server.id },
      data: { status: 'ERROR', lastError: err.message || 'Discovery failed' },
    }).catch(() => {});
    throw err;
  }
}));

router.delete('/mcp-servers/:id', admins, wrap(async (req, res) => {
  const server = await prisma.mcpServer.findFirst({
    where: { id: req.params.id, organizationId: orgId(req) },
  });
  if (!server) throw new ToolError('NOT_FOUND', 'MCP server not found', 404);
  const tools = await prisma.tool.findMany({
    where: { organizationId: orgId(req), kind: 'mcp' }, select: { id: true, config: true },
  });
  const mine = tools.filter((t) => t.config?.mcpServerId === server.id).map((t) => t.id);
  await prisma.tool.deleteMany({ where: { id: { in: mine } } });
  await prisma.mcpServer.delete({ where: { id: server.id } });
  await audit(req, 'mcp.deleted', 'McpServer', server.id, { toolsRemoved: mine.length });
  res.json({ ok: true });
}));

export default router;
