// Phase 2 AI Gateway routes. Org-authenticated; credential management is
// OWNER/ADMIN only, generation is MEMBER and above. Keys arrive over the
// authenticated API from the UI password field — never via chat or URLs.
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  connectProvider, validateProvider, disconnectProvider,
  refreshProviderCatalog, setDefaultProviderModel,
  gatewayGenerate, gatewayStream, GatewayError,
} from '../lib/gateway.js';
import { ProviderError } from '../lib/providers/index.js';
import { EncryptionConfigError } from '../lib/crypto.js';

const router = Router();
router.use(requireAuth);

const sensitiveLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const generateLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const admins = requireRole('OWNER', 'ADMIN');
const members = requireRole('OWNER', 'ADMIN', 'MEMBER');
const fetchImpl = (req) => req.app.locals.fetchImpl || globalThis.fetch;

function handleError(err, res, next) {
  if (err instanceof ProviderError) {
    return res.status(err.httpStatus).json({
      error: { code: `PROVIDER_${err.code}`, message: err.message, provider: err.provider, retryable: err.retryable },
    });
  }
  if (err instanceof GatewayError || err instanceof EncryptionConfigError) {
    return res.status(err.httpStatus || err.status || 400).json({
      error: { code: err.code, message: err.message },
    });
  }
  return next(err);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { handleError(err, res, next); }
};

const connectSchema = z.object({ apiKey: z.string().min(8).max(500) }).strict();
router.post('/providers/:slug/connect', admins, sensitiveLimiter, wrap(async (req, res) => {
  const { apiKey } = connectSchema.parse(req.body);
  const result = await connectProvider({
    organization: req.organization, user: req.user, slug: req.params.slug, apiKey, fetchImpl: fetchImpl(req),
  });
  res.status(201).json(result);
}));

router.post('/providers/:slug/validate', admins, sensitiveLimiter, wrap(async (req, res) => {
  res.json(await validateProvider({
    organization: req.organization, user: req.user, slug: req.params.slug, fetchImpl: fetchImpl(req),
  }));
}));

const disconnect = wrap(async (req, res) => {
  res.json(await disconnectProvider({
    organization: req.organization, user: req.user, slug: req.params.slug,
  }));
});
router.post('/providers/:slug/disconnect', admins, sensitiveLimiter, disconnect);
router.delete('/providers/:slug/connect', admins, sensitiveLimiter, disconnect);

router.post('/providers/:slug/refresh-models', admins, sensitiveLimiter, wrap(async (req, res) => {
  res.json(await refreshProviderCatalog({
    organization: req.organization, user: req.user, slug: req.params.slug, fetchImpl: fetchImpl(req),
  }));
}));
router.post('/models/refresh', admins, sensitiveLimiter, wrap(async (req, res) => {
  const { providerSlug } = z.object({ providerSlug: z.string().min(1) }).strict().parse(req.body);
  res.json(await refreshProviderCatalog({
    organization: req.organization, user: req.user, slug: providerSlug, fetchImpl: fetchImpl(req),
  }));
}));

router.patch('/providers/default', admins, wrap(async (req, res) => {
  const data = z.object({
    providerSlug: z.string().min(1),
    modelSlug: z.string().min(1).optional(),
  }).strict().parse(req.body);
  res.json(await setDefaultProviderModel({
    organization: req.organization, user: req.user, ...data,
  }));
}));

const generateSchema = z.object({
  providerSlug: z.string().min(1).optional(),
  modelSlug: z.string().min(1).optional(),
  prompt: z.string().min(1).max(20000).optional(),
  system: z.string().max(20000).optional(),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().min(1).max(20000),
  }).strict()).min(1).max(50).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(32000).optional(),
}).strict().refine((d) => d.prompt || d.messages, { message: 'prompt or messages is required' });

function toMessages(data) {
  if (data.messages) return data.messages;
  return [
    ...(data.system ? [{ role: 'system', content: data.system }] : []),
    { role: 'user', content: data.prompt },
  ];
}

router.post('/gateway/generate', members, generateLimiter, wrap(async (req, res) => {
  const data = generateSchema.parse(req.body);
  res.json(await gatewayGenerate({
    organization: req.organization, fetchImpl: fetchImpl(req),
    providerSlug: data.providerSlug, modelSlug: data.modelSlug,
    messages: toMessages(data), temperature: data.temperature, maxTokens: data.maxTokens,
  }));
}));

router.post('/gateway/stream', members, generateLimiter, async (req, res, next) => {
  let data;
  try { data = generateSchema.parse(req.body); } catch (err) { return next(err); }
  const send = (event, payload) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  try {
    const stream = gatewayStream({
      organization: req.organization, fetchImpl: fetchImpl(req),
      providerSlug: data.providerSlug, modelSlug: data.modelSlug,
      messages: toMessages(data), temperature: data.temperature, maxTokens: data.maxTokens,
    });
    // Pull the first event before committing to SSE headers, so resolution
    // errors (not connected / no model) return a normal JSON error.
    const first = await stream.next();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (!first.done) send(first.value.type, first.value);
    for await (const event of stream) send(event.type, event);
    res.end();
  } catch (err) {
    if (!res.headersSent) return handleError(err, res, next);
    send('error', {
      error: {
        code: err instanceof ProviderError ? `PROVIDER_${err.code}` : (err.code || 'INTERNAL'),
        message: err.message || 'Stream failed',
      },
    });
    res.end();
  }
});

router.get('/usage', wrap(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const records = await prisma.usageRecord.findMany({
    where: { organizationId: req.organization.id },
    orderBy: { createdAt: 'desc' }, take: limit,
    include: {
      provider: { select: { slug: true, name: true } },
      model: { select: { slug: true, name: true } },
    },
  });
  res.json({
    usage: records.map((r) => ({
      ...r,
      estimatedCost: r.estimatedCost === null ? null : Number(r.estimatedCost),
    })),
  });
}));

router.get('/usage/summary', wrap(async (req, res) => {
  const oid = req.organization.id;
  const [totals, byProvider, failures, unknownCost] = await Promise.all([
    prisma.usageRecord.aggregate({
      where: { organizationId: oid },
      _sum: { inputTokens: true, outputTokens: true, estimatedCost: true }, _count: true,
    }),
    prisma.usageRecord.groupBy({
      by: ['providerId'], where: { organizationId: oid },
      _sum: { inputTokens: true, outputTokens: true, estimatedCost: true }, _count: true,
    }),
    prisma.usageRecord.count({ where: { organizationId: oid, success: false } }),
    prisma.usageRecord.count({ where: { organizationId: oid, estimatedCost: null } }),
  ]);
  const providers = await prisma.aIProvider.findMany({
    where: { id: { in: byProvider.map((g) => g.providerId).filter(Boolean) } },
    select: { id: true, slug: true, name: true },
  });
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  res.json({
    summary: {
      records: totals._count,
      failures,
      inputTokens: totals._sum.inputTokens ?? 0,
      outputTokens: totals._sum.outputTokens ?? 0,
      // Null when any record's cost is unknown — a partial sum would lie.
      estimatedCost: totals._count === 0 || unknownCost > 0 || totals._sum.estimatedCost === null
        ? null : Number(totals._sum.estimatedCost),
      knownCost: totals._sum.estimatedCost === null ? null : Number(totals._sum.estimatedCost),
      unknownCostRecords: unknownCost,
      byProvider: byProvider.map((g) => ({
        providerSlug: byId[g.providerId]?.slug ?? null,
        providerName: byId[g.providerId]?.name ?? null,
        records: g._count,
        inputTokens: g._sum.inputTokens ?? 0,
        outputTokens: g._sum.outputTokens ?? 0,
        knownCost: g._sum.estimatedCost === null ? null : Number(g._sum.estimatedCost),
      })),
    },
  });
}));

export default router;
