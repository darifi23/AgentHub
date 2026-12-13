// Phase 2 AI Gateway tests. Provider HTTP is MOCKED via injected fetch:
// this verifies request/response/error/usage normalization and the full
// credential lifecycle without a real key. A live provider call remains
// unverified until Waha connects his own key in the UI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { embeddedPgInitdbFlags } from '../scripts/pg-locale.mjs';

const GOOD_KEY = 'good-key-ABCD';
const state = { revoked: false, lastAnthropicBody: null, lastGeminiUrl: null };

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sse = (text) => new Response(text, {
  status: 200, headers: { 'Content-Type': 'text/event-stream' },
});
const authError = () => json(401, { error: { message: 'Invalid API key provided' } });

function keyFrom(headers) {
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return (h.authorization || '').replace('Bearer ', '') || h['x-api-key'] || h['x-goog-api-key'] || '';
}
const keyOk = (headers) => keyFrom(headers) === GOOD_KEY && !state.revoked;

async function mockFetch(url, opts = {}) {
  const u = new URL(url);
  const body = opts.body ? JSON.parse(opts.body) : {};
  const ok = keyOk(opts.headers);

  if (u.hostname === 'openrouter.ai') {
    if (u.pathname.endsWith('/auth/key')) return ok ? json(200, { data: { label: 'test key' } }) : authError();
    if (u.pathname.endsWith('/models')) {
      if (!ok) return authError();
      return json(200, { data: [
        { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', context_length: 128000,
          top_provider: { max_completion_tokens: 16384 },
          architecture: { input_modalities: ['text', 'image'] },
          supported_parameters: ['tools', 'response_format'],
          pricing: { prompt: '0.00000015', completion: '0.0000006' } },
        { id: 'free/model:free', name: 'Free Model', context_length: 8192,
          pricing: { prompt: '0', completion: '0' } },
      ] });
    }
    if (u.pathname.endsWith('/chat/completions')) {
      if (!ok) return authError();
      const prompt = body.messages?.map((m) => m.content).join(' ') || '';
      if (body.model === 'missing-model') return json(404, { error: { message: 'Model missing-model not found' } });
      if (prompt.includes('RATE')) return json(429, { error: { message: 'Rate limit exceeded' } });
      if (prompt.includes('CONTEXT')) return json(400, { error: { message: 'context length exceeded' } });
      if (body.stream) {
        return sse(
          'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.0000045}}\n\n' +
          'data: [DONE]\n\n');
      }
      return json(200, {
        model: body.model,
        choices: [{ message: { content: 'Hello from OpenRouter' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0000045 },
      });
    }
  }
  if (u.hostname === 'api.openai.com') {
    if (!ok) return authError();
    if (u.pathname.endsWith('/models')) {
      return json(200, { data: [{ id: 'gpt-4o-mini' }, { id: 'text-embedding-3-small' }] });
    }
    if (u.pathname.endsWith('/chat/completions')) {
      return json(200, {
        model: body.model,
        choices: [{ message: { content: 'Hello from OpenAI' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 4 },
      });
    }
  }
  if (u.hostname === 'api.anthropic.com') {
    if (!ok) return authError();
    if (u.pathname.endsWith('/models')) {
      return json(200, { data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5',
        max_input_tokens: 200000, max_tokens: 64000 }] });
    }
    if (u.pathname.endsWith('/messages')) {
      state.lastAnthropicBody = body;
      if (body.stream) {
        return sse(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Bonjour"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n');
      }
      return json(200, {
        model: body.model, stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Hello from Claude' }],
        usage: { input_tokens: 12, output_tokens: 6 },
      });
    }
  }
  if (u.hostname === 'generativelanguage.googleapis.com') {
    state.lastGeminiUrl = url;
    if (!ok) return json(400, { error: { message: 'API key not valid' } });
    if (u.pathname.endsWith('/models')) {
      return json(200, { models: [
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash',
          inputTokenLimit: 1048576, outputTokenLimit: 65536,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'] },
        { name: 'models/embedding-001', displayName: 'Embedding',
          supportedGenerationMethods: ['embedContent'] },
      ] });
    }
    if (u.pathname.includes(':streamGenerateContent')) {
      return sse(
        'data: {"candidates":[{"content":{"parts":[{"text":"Sala"}]}}],"usageMetadata":{"promptTokenCount":7}}\n\n' +
        'data: {"candidates":[{"content":{"parts":[{"text":"m"}],"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3}}\n\n');
    }
    if (u.pathname.includes(':generateContent')) {
      return json(200, {
        candidates: [{ content: { parts: [{ text: 'Hello from Gemini' }], role: 'model' }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 },
      });
    }
  }
  return json(404, { error: { message: `unmocked ${url}` } });
}

let pg = null, app, prisma;
const PORT = 55434;
before(async () => {
  if (!process.env.DATABASE_URL) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-pg2-'));
    pg = new EmbeddedPostgres({ databaseDir: dir, user: 'agenthub', password: 'agenthub', port: PORT, persistent: false, initdbFlags: embeddedPgInitdbFlags() });
    await pg.initialise(); await pg.start(); await pg.createDatabase('agenthub_test2');
    process.env.DATABASE_URL = `postgresql://agenthub:agenthub@localhost:${PORT}/agenthub_test2`;
  }
  process.env.JWT_SECRET = 'test-secret';
  // Deterministic TEST-ONLY encryption key (32 bytes). Never a real secret.
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  const serverDir = new URL('..', import.meta.url).pathname;
  const engines = path.join(serverDir, 'node_modules/@prisma/engines');
  if (fs.existsSync(path.join(engines, 'schema-engine-debian-openssl-3.0.x'))) {
    process.env.PRISMA_SCHEMA_ENGINE_BINARY = path.join(engines, 'schema-engine-debian-openssl-3.0.x');
    process.env.PRISMA_QUERY_ENGINE_LIBRARY = path.join(engines, 'libquery_engine-debian-openssl-3.0.x.so.node');
  }
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'],
    { cwd: serverDir, env: process.env, stdio: 'pipe' });
  const { createApp } = await import('../src/app.js');
  app = createApp({ fetchImpl: mockFetch });
  ({ prisma } = await import('../src/lib/prisma.js'));
});
after(async () => { await prisma?.$disconnect(); await pg?.stop(); });

async function register(email, name = 'Waha') {
  const res = await request(app).post('/api/v1/auth/register').send({ email, password: 'password123', name });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { res, cookie: res.headers['set-cookie'][0].split(';')[0], orgId: res.body.organization.id };
}
const connect = (cookie, slug, apiKey = GOOD_KEY) =>
  request(app).post(`/api/v1/providers/${slug}/connect`).set('Cookie', cookie).send({ apiKey });

test('encryption: round-trip, tamper and wrong-AAD detection, invalid key config', async () => {
  const { encryptSecret, decryptSecret, parseEncryptionKey } = await import('../src/lib/crypto.js');
  const enc = encryptSecret('sk-secret-value', 'org1:prov1');
  assert.notEqual(enc.ciphertext, 'sk-secret-value');
  assert.ok(!enc.ciphertext.includes('sk-secret'));
  assert.equal(decryptSecret(enc, 'org1:prov1'), 'sk-secret-value');
  assert.throws(() => decryptSecret(enc, 'org2:prov1'));
  const tampered = { ...enc, ciphertext: Buffer.from('tampered-bytes!!').toString('base64') };
  assert.throws(() => decryptSecret(tampered, 'org1:prov1'));
  assert.equal(parseEncryptionKey('not-a-key'), null);
  assert.equal(parseEncryptionKey('a'.repeat(64)).length, 32); // hex form
  assert.equal(parseEncryptionKey(Buffer.alloc(32).toString('base64')).length, 32);
});

test('generate without any connection returns a clear error, writes no usage', async () => {
  const { cookie } = await register('gw-none@test.dev');
  const res = await request(app).post('/api/v1/gateway/generate').set('Cookie', cookie)
    .send({ prompt: 'hello' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'NO_PROVIDER_SELECTED');
  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 0);
  const providers = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  assert.ok(providers.body.providers.every((p) => p.credentialStatus === 'NOT_CONNECTED'));
});

test('connect with a bad key is rejected and stores nothing', async () => {
  const { cookie, orgId } = await register('gw-bad@test.dev');
  const res = await connect(cookie, 'openrouter', 'bad-key-9999');
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'PROVIDER_AUTH');
  assert.ok(!JSON.stringify(res.body).includes('bad-key-9999'));
  const cred = await prisma.providerCredential.findFirst({ where: { organizationId: orgId } });
  assert.equal(cred, null);
  const audit = await prisma.auditLog.findMany({ where: { organizationId: orgId, action: 'provider.connected' } });
  assert.equal(audit.length, 0);
});

test('connect OpenRouter: encrypted at rest, masked hint, catalog refreshed, dashboard counts it', async () => {
  const { cookie, orgId } = await register('gw-or@test.dev');
  const res = await connect(cookie, 'openrouter');
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.credentialStatus, 'CONNECTED');
  assert.equal(res.body.keyHint, '…ABCD');
  assert.equal(res.body.modelsRefreshed, 2);
  assert.ok(!JSON.stringify(res.body).includes(GOOD_KEY));

  const cred = await prisma.providerCredential.findFirst({ where: { organizationId: orgId } });
  assert.ok(cred.encryptedKey && cred.keyIv && cred.keyAuthTag);
  assert.ok(!cred.encryptedKey.includes(GOOD_KEY));
  const audit = await prisma.auditLog.findFirst({ where: { organizationId: orgId, action: 'provider.connected' } });
  assert.ok(audit && !JSON.stringify(audit.metadata).includes(GOOD_KEY));

  const providers = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  const or = providers.body.providers.find((p) => p.slug === 'openrouter');
  assert.equal(or.credentialStatus, 'CONNECTED');
  assert.equal(or.keyHint, '…ABCD');
  assert.ok(!JSON.stringify(providers.body).includes(GOOD_KEY));
  const mini = or.models.find((m) => m.slug === 'openai/gpt-4o-mini');
  assert.equal(mini.contextWindow, 128000);
  assert.equal(mini.maxOutputTokens, 16384);
  assert.equal(mini.inputPricePer1M, 0.15);
  assert.equal(mini.outputPricePer1M, 0.6);
  assert.equal(mini.capabilities.imageInput, true);
  assert.equal(mini.capabilities.toolCalling, true);
  // Phase 9: refresh is additive only — one org cannot disable
  // global catalog models other orgs use, so the starter model
  // stays enabled even though this catalog did not list it.
  assert.ok(or.models.some((m) => m.slug === 'anthropic/claude-sonnet-4.5'));

  const dash = await request(app).get('/api/v1/dashboard').set('Cookie', cookie);
  assert.equal(dash.body.stats.providersConnected, 1);
});

test('generate writes a usage record with provider-reported cost; dashboard reflects it', async () => {
  const { cookie } = await register('gw-gen@test.dev');
  await connect(cookie, 'openrouter');
  const res = await request(app).post('/api/v1/gateway/generate').set('Cookie', cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini', prompt: 'Say hello' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.text, 'Hello from OpenRouter');
  assert.deepEqual(
    { i: res.body.usage.inputTokens, o: res.body.usage.outputTokens, c: res.body.usage.estimatedCost },
    { i: 10, o: 5, c: 0.0000045 });

  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 1);
  assert.equal(usage.body.usage[0].success, true);
  assert.equal(usage.body.usage[0].provider.slug, 'openrouter');
  assert.equal(usage.body.usage[0].estimatedCost, 0.0000045);

  const summary = await request(app).get('/api/v1/usage/summary').set('Cookie', cookie);
  assert.equal(summary.body.summary.records, 1);
  assert.equal(summary.body.summary.estimatedCost, 0.0000045);
  const dash = await request(app).get('/api/v1/dashboard').set('Cookie', cookie);
  assert.equal(dash.body.stats.estimatedCost, 0.0000045);
  assert.equal(dash.body.stats.inputTokens, 10);
});

test('stream parses SSE deltas and records usage once', async () => {
  const { cookie } = await register('gw-stream@test.dev');
  await connect(cookie, 'openrouter');
  const res = await request(app).post('/api/v1/gateway/stream').set('Cookie', cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini', prompt: 'hi' });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.ok(res.text.includes('"text":"Hel"') && res.text.includes('"text":"lo"'));
  assert.ok(res.text.includes('event: done'));
  assert.ok(res.text.includes('"inputTokens":10'));
  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 1);
  assert.equal(usage.body.usage[0].outputTokens, 5);
});

test('normalized errors: model not found, rate limit, context length; failures recorded', async () => {
  const { cookie } = await register('gw-err@test.dev');
  await connect(cookie, 'openrouter');
  // Register the missing model in the catalog so resolution reaches the provider.
  const provider = await prisma.aIProvider.findUnique({ where: { slug: 'openrouter' } });
  await prisma.aIModel.upsert({
    where: { providerId_slug: { providerId: provider.id, slug: 'missing-model' } },
    update: { isEnabled: true },
    create: { providerId: provider.id, slug: 'missing-model', name: 'Missing' },
  });
  const gen = (body) => request(app).post('/api/v1/gateway/generate').set('Cookie', cookie).send(body);
  const nf = await gen({ providerSlug: 'openrouter', modelSlug: 'missing-model', prompt: 'hi' });
  assert.equal(nf.status, 404); assert.equal(nf.body.error.code, 'PROVIDER_MODEL_NOT_FOUND');
  const rl = await gen({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini', prompt: 'RATE please' });
  assert.equal(rl.status, 429); assert.equal(rl.body.error.code, 'PROVIDER_RATE_LIMIT');
  const ctx = await gen({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini', prompt: 'CONTEXT please' });
  assert.equal(ctx.status, 422); assert.equal(ctx.body.error.code, 'PROVIDER_CONTEXT_LENGTH');
  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 3);
  assert.ok(usage.body.usage.every((u) => u.success === false && u.estimatedCost === null));
  assert.deepEqual(usage.body.usage.map((u) => u.errorCode).sort(),
    ['CONTEXT_LENGTH', 'MODEL_NOT_FOUND', 'RATE_LIMIT']);
});

test('default provider/model persists and is used when selection is omitted; disconnect clears it', async () => {
  const { cookie } = await register('gw-default@test.dev');
  await connect(cookie, 'openrouter');
  const set = await request(app).patch('/api/v1/providers/default').set('Cookie', cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'free/model:free' });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const providers = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  assert.equal(providers.body.defaultProviderSlug, 'openrouter');
  assert.equal(providers.body.defaultModelSlug, 'free/model:free');

  const gen = await request(app).post('/api/v1/gateway/generate').set('Cookie', cookie)
    .send({ prompt: 'hello default' });
  assert.equal(gen.status, 200);
  assert.equal(gen.body.modelSlug, 'free/model:free');

  const disc = await request(app).post('/api/v1/providers/openrouter/disconnect').set('Cookie', cookie);
  assert.equal(disc.body.credentialStatus, 'NOT_CONNECTED');
  assert.equal(disc.body.keyHint, null);
  const after = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  assert.equal(after.body.defaultProviderSlug, null);
  const genAfter = await request(app).post('/api/v1/gateway/generate').set('Cookie', cookie)
    .send({ prompt: 'hello again' });
  assert.equal(genAfter.status, 409);
});

test('org isolation: another org sees no credential, no usage, cannot generate or disconnect', async () => {
  const a = await register('gw-iso-a@test.dev', 'A');
  const b = await register('gw-iso-b@test.dev', 'B');
  await connect(a.cookie, 'openrouter');
  await request(app).post('/api/v1/gateway/generate').set('Cookie', a.cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini', prompt: 'hi' });

  const providersB = await request(app).get('/api/v1/providers').set('Cookie', b.cookie);
  assert.ok(providersB.body.providers.every((p) => p.credentialStatus === 'NOT_CONNECTED' && p.keyHint === null));
  const usageB = await request(app).get('/api/v1/usage').set('Cookie', b.cookie);
  assert.equal(usageB.body.usage.length, 0);
  const genB = await request(app).post('/api/v1/gateway/generate').set('Cookie', b.cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini', prompt: 'hi' });
  assert.equal(genB.status, 409);
  const discB = await request(app).post('/api/v1/providers/openrouter/disconnect').set('Cookie', b.cookie);
  assert.equal(discB.status, 409);
  const providersA = await request(app).get('/api/v1/providers').set('Cookie', a.cookie);
  assert.equal(providersA.body.providers.find((p) => p.slug === 'openrouter').credentialStatus, 'CONNECTED');
});

test('OpenAI, Anthropic and Gemini adapters: connect, catalog, generate, stream normalization', async () => {
  const { cookie } = await register('gw-all@test.dev');
  for (const slug of ['openai', 'anthropic', 'google-gemini']) {
    const res = await connect(cookie, slug);
    assert.equal(res.status, 201, `${slug}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.credentialStatus, 'CONNECTED');
  }
  const providers = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  const openai = providers.body.providers.find((p) => p.slug === 'openai');
  // Phase 9: refresh is additive (never disables global models another
  // org may use), so starter gpt-4o stays; embedding model filtered out.
  assert.deepEqual(openai.models.map((m) => m.slug).sort(), ['gpt-4o', 'gpt-4o-mini']);
  assert.ok(!openai.models.some((m) => m.slug.includes('embedding')));
  assert.equal(openai.models.find((m) => m.slug === 'gpt-4o-mini').inputPricePer1M, null); // unknown, not invented
  const gemini = providers.body.providers.find((p) => p.slug === 'google-gemini');
  assert.ok(gemini.models.some((m) => m.slug === 'gemini-2.5-flash')); // additive refresh

  const gen = (providerSlug, modelSlug, extra = {}) =>
    request(app).post('/api/v1/gateway/generate').set('Cookie', cookie)
      .send({ providerSlug, modelSlug, prompt: 'hi', ...extra });
  const oai = await gen('openai', 'gpt-4o-mini');
  assert.equal(oai.body.text, 'Hello from OpenAI');
  assert.equal(oai.body.usage.estimatedCost, null); // no pricing published
  const claude = await gen('anthropic', 'claude-sonnet-4-5', { system: 'Be brief' });
  assert.equal(claude.body.text, 'Hello from Claude');
  assert.equal(claude.body.usage.inputTokens, 12);
  assert.equal(state.lastAnthropicBody.system, 'Be brief'); // system split out of messages
  assert.ok(state.lastAnthropicBody.max_tokens >= 1);
  const gem = await gen('google-gemini', 'gemini-2.5-flash');
  assert.equal(gem.body.text, 'Hello from Gemini');
  assert.equal(gem.body.usage.outputTokens, 3);
  assert.ok(!state.lastGeminiUrl.includes(GOOD_KEY)); // header auth, key never in URL

  const streamClaude = await request(app).post('/api/v1/gateway/stream').set('Cookie', cookie)
    .send({ providerSlug: 'anthropic', modelSlug: 'claude-sonnet-4-5', prompt: 'hi' });
  assert.ok(streamClaude.text.includes('"text":"Bonjour"'));
  assert.ok(streamClaude.text.includes('"outputTokens":6'));
  const streamGem = await request(app).post('/api/v1/gateway/stream').set('Cookie', cookie)
    .send({ providerSlug: 'google-gemini', modelSlug: 'gemini-2.5-flash', prompt: 'hi' });
  assert.ok(streamGem.text.includes('"text":"Sala"') && streamGem.text.includes('"text":"m"'));

  const summary = await request(app).get('/api/v1/usage/summary').set('Cookie', cookie);
  assert.equal(summary.body.summary.records, 5);
  assert.equal(summary.body.summary.estimatedCost, null); // unknown costs present
  assert.equal(summary.body.summary.unknownCostRecords, 5);
});

test('validate re-checks the stored key; revoked key marks credential INVALID', async () => {
  const { cookie } = await register('gw-validate@test.dev');
  await connect(cookie, 'openrouter');
  const ok = await request(app).post('/api/v1/providers/openrouter/validate').set('Cookie', cookie);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.credentialStatus, 'CONNECTED');
  assert.ok(ok.body.lastValidatedAt);
  state.revoked = true;
  try {
    const bad = await request(app).post('/api/v1/providers/openrouter/validate').set('Cookie', cookie);
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, 'PROVIDER_AUTH');
  } finally { state.revoked = false; }
  const providers = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  assert.equal(providers.body.providers.find((p) => p.slug === 'openrouter').credentialStatus, 'INVALID');
  const refresh = await request(app).post('/api/v1/providers/openrouter/refresh-models').set('Cookie', cookie);
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body.modelsRefreshed, 2);
});
