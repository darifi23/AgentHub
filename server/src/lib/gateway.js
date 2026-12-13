// AI Gateway service: credential lifecycle, catalog refresh, and
// generate/stream execution with usage recording. All org-scoped; provider
// keys are decrypted only in memory for the duration of a call and are
// never returned, logged, or written to audit metadata.
import { prisma } from './prisma.js';
import { ensureCatalog } from './catalog.js';
import { encryptSecret, decryptSecret, keyHint } from './crypto.js';
import { getAdapter, ProviderError } from './providers/index.js';
import { assertAiCallAllowed } from './plans.js';

export class GatewayError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const aad = (organizationId, providerId) => `${organizationId}:${providerId}`;

async function audit(organizationId, userId, action, provider) {
  await prisma.auditLog.create({
    data: {
      organizationId, userId, action, entity: 'AIProvider', entityId: provider.id,
      metadata: { providerSlug: provider.slug },
    },
  });
}

export async function getProviderBySlug(slug) {
  await ensureCatalog(prisma);
  const provider = await prisma.aIProvider.findUnique({ where: { slug } });
  if (!provider || !getAdapter(slug)) {
    throw new GatewayError('PROVIDER_NOT_SUPPORTED', `Provider "${slug}" is not supported`, 404);
  }
  return provider;
}

export function publicCredentialStatus(provider, credential, organization) {
  return {
    providerSlug: provider.slug,
    credentialStatus: credential?.status ?? 'NOT_CONNECTED',
    keyHint: credential?.keyHint ?? null,
    lastValidatedAt: credential?.lastValidatedAt ?? null,
    isDefaultProvider: organization.defaultProviderId === provider.id,
    defaultModelId: organization.defaultProviderId === provider.id ? organization.defaultModelId : null,
  };
}

export async function refreshCatalog(organizationId, userId, provider, apiKey, fetchImpl) {
  const adapter = getAdapter(provider.slug, fetchImpl);
  const models = await adapter.listModels(apiKey);
  const seenSlugs = [];
  for (const m of models) {
    seenSlugs.push(m.slug);
    await prisma.aIModel.upsert({
      where: { providerId_slug: { providerId: provider.id, slug: m.slug } },
      update: {
        name: m.name, contextWindow: m.contextWindow, maxOutputTokens: m.maxOutputTokens,
        capabilities: m.capabilities, inputPricePer1M: m.inputPricePer1M,
        outputPricePer1M: m.outputPricePer1M, isEnabled: true,
      },
      create: { providerId: provider.id, ...m, isEnabled: true },
    });
  }
  // Phase 9 QA (high): the model catalog is global, so one org's
  // refresh must never disable models other orgs depend on. Refresh
  // is additive/upsert-only; unlisted models stay enabled (a provider
  // call to a retired model fails honestly at call time).
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (org?.defaultProviderId === provider.id && org.defaultModelId) {
    const stillEnabled = await prisma.aIModel.findFirst({
      where: { id: org.defaultModelId, isEnabled: true },
    });
    if (!stillEnabled) {
      await prisma.organization.update({ where: { id: organizationId }, data: { defaultModelId: null } });
    }
  }
  if (userId) await audit(organizationId, userId, 'provider.catalog_refreshed', provider);
  return { modelsRefreshed: models.length };
}

// Connect decision (documented): the key is validated live against the
// provider FIRST. On any failure nothing is stored — a bad key never sits
// in the database. On success the encrypted key is stored, then the model
// catalog is refreshed (a catalog failure does not undo a valid connect;
// it is reported as a warning and can be retried via refresh).
export async function connectProvider({ organization, user, slug, apiKey, fetchImpl }) {
  const provider = await getProviderBySlug(slug);
  const adapter = getAdapter(slug, fetchImpl);
  await adapter.validateKey(apiKey); // throws ProviderError; nothing stored
  const encrypted = encryptSecret(apiKey, aad(organization.id, provider.id));
  const credential = await prisma.providerCredential.upsert({
    where: { organizationId_providerId: { organizationId: organization.id, providerId: provider.id } },
    update: {
      status: 'CONNECTED', encryptedKey: encrypted.ciphertext, keyIv: encrypted.iv,
      keyAuthTag: encrypted.authTag, keyHint: keyHint(apiKey), lastValidatedAt: new Date(),
    },
    create: {
      organizationId: organization.id, providerId: provider.id, status: 'CONNECTED',
      encryptedKey: encrypted.ciphertext, keyIv: encrypted.iv,
      keyAuthTag: encrypted.authTag, keyHint: keyHint(apiKey), lastValidatedAt: new Date(),
    },
  });
  await audit(organization.id, user.id, 'provider.connected', provider);
  let catalog = { modelsRefreshed: 0 };
  let catalogWarning = null;
  try {
    catalog = await refreshCatalog(organization.id, null, provider, apiKey, fetchImpl);
  } catch (err) {
    catalogWarning = `Connected, but model catalog refresh failed: ${err.message}`;
  }
  const org = await prisma.organization.findUnique({ where: { id: organization.id } });
  return {
    ...publicCredentialStatus(provider, credential, org),
    ...catalog,
    ...(catalogWarning ? { warning: catalogWarning } : {}),
  };
}

async function loadCredential(organizationId, provider) {
  const credential = await prisma.providerCredential.findUnique({
    where: { organizationId_providerId: { organizationId, providerId: provider.id } },
  });
  if (!credential?.encryptedKey) {
    throw new GatewayError('PROVIDER_NOT_CONNECTED',
      `${provider.name} is not connected for your organization. Connect your own API key first.`, 409);
  }
  return credential;
}

function decryptCredential(organizationId, provider, credential) {
  try {
    return decryptSecret(
      { ciphertext: credential.encryptedKey, iv: credential.keyIv, authTag: credential.keyAuthTag },
      aad(organizationId, provider.id));
  } catch {
    throw new GatewayError('CREDENTIAL_DECRYPT_FAILED',
      'Stored credential could not be decrypted (ENCRYPTION_KEY may have changed). Disconnect and reconnect the provider.', 500);
  }
}

export async function validateProvider({ organization, user, slug, fetchImpl }) {
  const provider = await getProviderBySlug(slug);
  const credential = await loadCredential(organization.id, provider);
  const apiKey = decryptCredential(organization.id, provider, credential);
  try {
    await getAdapter(slug, fetchImpl).validateKey(apiKey);
  } catch (err) {
    if (err instanceof ProviderError && err.code === 'AUTH') {
      const updated = await prisma.providerCredential.update({
        where: { id: credential.id }, data: { status: 'INVALID' },
      });
      await audit(organization.id, user.id, 'provider.validation_failed', provider);
      err.credentialStatus = updated.status;
    }
    throw err;
  }
  const updated = await prisma.providerCredential.update({
    where: { id: credential.id },
    data: { status: 'CONNECTED', lastValidatedAt: new Date() },
  });
  await audit(organization.id, user.id, 'provider.validated', provider);
  const org = await prisma.organization.findUnique({ where: { id: organization.id } });
  return publicCredentialStatus(provider, updated, org);
}

export async function disconnectProvider({ organization, user, slug }) {
  const provider = await getProviderBySlug(slug);
  const credential = await prisma.providerCredential.findUnique({
    where: { organizationId_providerId: { organizationId: organization.id, providerId: provider.id } },
  });
  if (!credential?.encryptedKey) {
    throw new GatewayError('PROVIDER_NOT_CONNECTED', `${provider.name} is not connected`, 409);
  }
  const updated = await prisma.providerCredential.update({
    where: { id: credential.id },
    data: { status: 'NOT_CONNECTED', encryptedKey: null, keyIv: null, keyAuthTag: null, keyHint: null, lastValidatedAt: null },
  });
  if (organization.defaultProviderId === provider.id) {
    await prisma.organization.update({
      where: { id: organization.id }, data: { defaultProviderId: null, defaultModelId: null },
    });
  }
  await audit(organization.id, user.id, 'provider.disconnected', provider);
  const org = await prisma.organization.findUnique({ where: { id: organization.id } });
  return publicCredentialStatus(provider, updated, org);
}

export async function refreshProviderCatalog({ organization, user, slug, fetchImpl }) {
  const provider = await getProviderBySlug(slug);
  const credential = await loadCredential(organization.id, provider);
  const apiKey = decryptCredential(organization.id, provider, credential);
  const result = await refreshCatalog(organization.id, user.id, provider, apiKey, fetchImpl);
  return { providerSlug: slug, ...result };
}

export async function setDefaultProviderModel({ organization, user, providerSlug, modelSlug }) {
  const provider = await getProviderBySlug(providerSlug);
  const credential = await prisma.providerCredential.findUnique({
    where: { organizationId_providerId: { organizationId: organization.id, providerId: provider.id } },
  });
  if (credential?.status !== 'CONNECTED') {
    throw new GatewayError('PROVIDER_NOT_CONNECTED',
      `${provider.name} must be connected before it can be the default`, 409);
  }
  let model = null;
  if (modelSlug) {
    model = await prisma.aIModel.findFirst({
      where: { providerId: provider.id, slug: modelSlug, isEnabled: true },
    });
    if (!model) throw new GatewayError('MODEL_NOT_FOUND',
      `Model "${modelSlug}" is not in the ${provider.name} catalog`, 404);
  }
  const org = await prisma.organization.update({
    where: { id: organization.id },
    data: { defaultProviderId: provider.id, defaultModelId: model?.id ?? null },
  });
  await audit(organization.id, user.id, 'provider.default_set', provider);
  return {
    defaultProviderSlug: provider.slug,
    defaultModelSlug: model?.slug ?? null,
    organizationId: org.id,
  };
}

// Resolve explicit selection > org default. No silent guessing of a model.
// Exported for Phase 3 preflight (agent chat/playground): resolving the
// target first lets callers return a clear JSON error before persisting
// messages or claiming agent status. Makes no provider call.
export async function resolveGatewayTarget(organization, { providerSlug, modelSlug }) {
  const org = await prisma.organization.findUnique({ where: { id: organization.id } });
  let provider = null;
  if (providerSlug) provider = await getProviderBySlug(providerSlug);
  else if (org.defaultProviderId) {
    provider = await prisma.aIProvider.findUnique({ where: { id: org.defaultProviderId } });
  }
  if (!provider) {
    const connected = await prisma.providerCredential.count({
      where: { organizationId: organization.id, status: 'CONNECTED' },
    });
    throw new GatewayError('NO_PROVIDER_SELECTED',
      connected === 0
        ? 'No AI provider is connected. Connect your own API key in AI Models first.'
        : 'No provider selected and no default provider is set. Choose a provider/model or set a default.',
      409);
  }
  let model = null;
  if (modelSlug) {
    model = await prisma.aIModel.findFirst({
      where: { providerId: provider.id, slug: modelSlug, isEnabled: true },
    });
    if (!model) throw new GatewayError('MODEL_NOT_FOUND',
      `Model "${modelSlug}" is not in the ${provider.name} catalog. Refresh the catalog or pick another model.`, 404);
  } else if (org.defaultProviderId === provider.id && org.defaultModelId) {
    model = await prisma.aIModel.findFirst({
      where: { id: org.defaultModelId, providerId: provider.id, isEnabled: true },
    });
  }
  if (!model) {
    throw new GatewayError('NO_MODEL_SELECTED',
      `No model selected for ${provider.name} and no default model is set.`, 409);
  }
  const credential = await loadCredential(organization.id, provider);
  if (credential.status !== 'CONNECTED') {
    throw new GatewayError('PROVIDER_NOT_CONNECTED',
      `${provider.name} credential is ${credential.status.toLowerCase()}. Reconnect or validate it first.`, 409);
  }
  const apiKey = decryptCredential(organization.id, provider, credential);
  return { provider, model, apiKey };
}

export function computeCost(model, usage, costUsd) {
  if (typeof costUsd === 'number' && Number.isFinite(costUsd)) return costUsd;
  if (!usage || usage.inputTokens === null || usage.outputTokens === null) return null;
  const inPrice = model.inputPricePer1M === null ? null : Number(model.inputPricePer1M);
  const outPrice = model.outputPricePer1M === null ? null : Number(model.outputPricePer1M);
  if (inPrice === null || outPrice === null) return null; // unknown, never invented
  return (usage.inputTokens * inPrice + usage.outputTokens * outPrice) / 1_000_000;
}

async function recordUsage(organizationId, provider, model, { usage, cost, durationMs, success, errorCode, agentId, taskId, executionId, workflowExecutionId }) {
  return prisma.usageRecord.create({
    data: {
      organizationId, providerId: provider.id, modelId: model.id, agentId: agentId ?? null,
      taskId: taskId ?? null, executionId: executionId ?? null,
      workflowExecutionId: workflowExecutionId ?? null,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      estimatedCost: cost, durationMs, success, errorCode: errorCode ?? null,
    },
  });
}

export async function gatewayGenerate({ organization, fetchImpl, providerSlug, modelSlug, messages, temperature, maxTokens, agentId, taskId, executionId, workflowExecutionId, signal, timeoutMs }) {
  const { provider, model, apiKey } = await resolveGatewayTarget(organization, { providerSlug, modelSlug });
  await assertAiCallAllowed(organization.id); // Phase 8 plan limits
  const started = Date.now();
  try {
    const result = await getAdapter(provider.slug, fetchImpl)
      .generate(apiKey, { model: model.slug, messages, temperature, maxTokens, signal, timeoutMs });
    const durationMs = Date.now() - started;
    const cost = computeCost(model, result.usage, result.costUsd);
    await recordUsage(organization.id, provider, model,
      { usage: result.usage, cost, durationMs, success: true, agentId, taskId, executionId, workflowExecutionId });
    return {
      text: result.text, providerSlug: provider.slug, modelSlug: model.slug,
      finishReason: result.finishReason, durationMs,
      usage: { ...result.usage, estimatedCost: cost },
    };
  } catch (err) {
    await recordUsage(organization.id, provider, model, {
      usage: null, cost: null, durationMs: Date.now() - started,
      success: false, errorCode: err.code || 'UNKNOWN', agentId, taskId, executionId, workflowExecutionId,
    }).catch(() => {});
    throw err;
  }
}

// Yields adapter events; writes exactly one usage record (success or
// failure) when the stream ends. First yields a meta event so the client
// knows which provider/model is answering.
export async function* gatewayStream({ organization, fetchImpl, providerSlug, modelSlug, messages, temperature, maxTokens, agentId, taskId, executionId, workflowExecutionId, signal, timeoutMs }) {
  const { provider, model, apiKey } = await resolveGatewayTarget(organization, { providerSlug, modelSlug });
  await assertAiCallAllowed(organization.id); // Phase 8 plan limits
  yield { type: 'meta', providerSlug: provider.slug, modelSlug: model.slug };
  const started = Date.now();
  let done = null;
  try {
    for await (const event of getAdapter(provider.slug, fetchImpl)
      .stream(apiKey, { model: model.slug, messages, temperature, maxTokens, signal, timeoutMs })) {
      if (event.type === 'done') done = event;
      else yield event;
    }
  } catch (err) {
    await recordUsage(organization.id, provider, model, {
      usage: null, cost: null, durationMs: Date.now() - started,
      success: false, errorCode: err.code || 'UNKNOWN', agentId, taskId, executionId, workflowExecutionId,
    }).catch(() => {});
    throw err;
  }
  const durationMs = Date.now() - started;
  const usage = done?.usage ?? { inputTokens: null, outputTokens: null };
  const cost = computeCost(model, usage, done?.costUsd);
  await recordUsage(organization.id, provider, model,
    { usage, cost, durationMs, success: true, agentId, taskId, executionId, workflowExecutionId });
  yield {
    type: 'done', providerSlug: provider.slug, modelSlug: model.slug,
    finishReason: done?.finishReason ?? null, durationMs,
    usage: { ...usage, estimatedCost: cost },
  };
}

// ---------- embeddings (Phase 6 knowledge) ----------
// Default embedding models per provider (env-overridable). Anthropic has
// no embeddings API, so it is skipped honestly.
export const EMBEDDING_MODELS = {
  openai: process.env.EMBEDDING_MODEL_OPENAI || 'text-embedding-3-small',
  openrouter: process.env.EMBEDDING_MODEL_OPENROUTER || 'openai/text-embedding-3-small',
  'google-gemini': process.env.EMBEDDING_MODEL_GEMINI || 'text-embedding-004',
};

// Embed texts with the first connected embedding-capable provider
// (org default first). Returns null when none is connected — callers
// fall back to lexical retrieval and label the mode honestly. Usage is
// recorded against an AIModel row for the embedding model (kept
// disabled so it never appears as a chat model).
export async function gatewayEmbed({ organization, fetchImpl, texts, agentId }) {
  if (!texts?.length) return null;
  await ensureCatalog(prisma);
  const org = await prisma.organization.findUnique({ where: { id: organization.id } });
  const credentials = await prisma.providerCredential.findMany({
    where: { organizationId: organization.id, status: 'CONNECTED' },
    include: { provider: true },
  });
  const capable = credentials.filter((c) => EMBEDDING_MODELS[c.provider.slug]
    && typeof getAdapter(c.provider.slug, fetchImpl)?.embed === 'function');
  capable.sort((a, b) => (b.providerId === org?.defaultProviderId) - (a.providerId === org?.defaultProviderId));
  if (!capable.length) return null;
  await assertAiCallAllowed(organization.id); // Phase 8 plan limits
  let lastError = null;
  for (const credential of capable) {
    const provider = credential.provider;
    const modelSlug = EMBEDDING_MODELS[provider.slug];
    const apiKey = decryptCredential(organization.id, provider, credential);
    const model = await prisma.aIModel.upsert({
      where: { providerId_slug: { providerId: provider.id, slug: modelSlug } },
      update: {},
      create: {
        providerId: provider.id, slug: modelSlug, name: modelSlug,
        capabilities: { text: false, embedding: true, source: 'agenthub-embedding-default' },
        isEnabled: false,
      },
    });
    const started = Date.now();
    try {
      const result = await getAdapter(provider.slug, fetchImpl)
        .embed(apiKey, { model: modelSlug, texts });
      const cost = computeCost(model, result.usage, result.costUsd);
      await recordUsage(organization.id, provider, model, {
        usage: result.usage, cost, durationMs: Date.now() - started,
        success: true, agentId,
      });
      return {
        vectors: result.vectors, providerSlug: provider.slug,
        modelSlug, embeddingModel: `${provider.slug}/${modelSlug}`,
      };
    } catch (err) {
      lastError = err;
      await recordUsage(organization.id, provider, model, {
        usage: null, cost: null, durationMs: Date.now() - started,
        success: false, errorCode: err.code || 'UNKNOWN', agentId,
      }).catch(() => {});
    }
  }
  throw lastError || new GatewayError('EMBEDDING_FAILED', 'Embedding failed on all connected providers', 502);
}
