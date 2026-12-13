// Phase 3 Agent Management tests. Provider HTTP is MOCKED via injected
// fetch (OpenRouter-shaped): verifies CRUD/templates/draft/playground/chat
// wiring, status transitions and usage attribution without a real key.
// A live model chat remains unverified until Waha connects his own key.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { embeddedPgInitdbFlags } from '../scripts/pg-locale.mjs';

const GOOD_KEY = 'good-key-ABCD';
const state = { lastMessages: null, statusDuringCall: null, watchAgentId: null };
let prismaRef = null;

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sse = (text) => new Response(text, {
  status: 200, headers: { 'Content-Type': 'text/event-stream' },
});

async function mockFetch(url, opts = {}) {
  const u = new URL(url);
  const body = opts.body ? JSON.parse(opts.body) : {};
  const key = (opts.headers?.Authorization || opts.headers?.authorization || '').replace('Bearer ', '');
  if (u.hostname !== 'openrouter.ai') return json(404, { error: { message: `unmocked ${url}` } });
  if (key !== GOOD_KEY) return json(401, { error: { message: 'Invalid API key provided' } });
  if (u.pathname.endsWith('/auth/key')) return json(200, { data: { label: 'test key' } });
  if (u.pathname.endsWith('/models')) {
    return json(200, { data: [
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', context_length: 128000,
        pricing: { prompt: '0.00000015', completion: '0.0000006' } },
    ] });
  }
  if (u.pathname.endsWith('/chat/completions')) {
    state.lastMessages = body.messages;
    if (state.watchAgentId && prismaRef) {
      const agent = await prismaRef.agent.findUnique({ where: { id: state.watchAgentId } });
      state.statusDuringCall = agent?.status;
    }
    const system = body.messages?.find((m) => m.role === 'system')?.content || '';
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser.includes('FAILME')) {
      return json(429, { error: { message: 'Rate limit exceeded' } });
    }
    if (system.includes('AgentHub agent designer')) {
      if (lastUser.includes('BADJSON')) {
        return json(200, { choices: [{ message: { content: 'sorry, no json here' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 5, cost: 0.00001 } });
      }
      const draft = {
        name: 'Confirmation Helper', role: 'WhatsApp Confirmation Specialist',
        category: 'E-commerce', description: 'Confirms COD orders in Darija.',
        avatar: 'teal:✉',
        systemPrompt: 'You confirm cash-on-delivery orders on WhatsApp in friendly Darija. Verify product, variant, total price including delivery, city and full address. Handle price objections politely, never pressure, and hand over to a human when the customer is confused.',
        personality: 'Warm and brief', temperature: 0.5, maxTokens: 1024, maxSteps: 5,
        recommendedProviderSlug: 'openrouter', recommendedModelSlug: 'openai/gpt-4o-mini',
      };
      return json(200, { choices: [{ message: { content: JSON.stringify(draft) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 200, cost: 0.0002 } });
    }
    if (body.stream) {
      const reply = `Reply to: ${lastUser.slice(0, 60)}`;
      return sse(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(0, 10) } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(10) }, finish_reason: 'stop' }] })}\n\n` +
        'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":7,"cost":0.000006}}\n\n' +
        'data: [DONE]\n\n');
    }
    return json(200, {
      choices: [{ message: { content: `Reply to: ${lastUser.slice(0, 60)}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 7, cost: 0.000006 },
    });
  }
  return json(404, { error: { message: `unmocked ${url}` } });
}

let pg = null, app, prisma;
const PORT = 55435;
before(async () => {
  if (!process.env.DATABASE_URL) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-pg3-'));
    pg = new EmbeddedPostgres({ databaseDir: dir, user: 'agenthub', password: 'agenthub', port: PORT, persistent: false, initdbFlags: embeddedPgInitdbFlags() });
    await pg.initialise(); await pg.start(); await pg.createDatabase('agenthub_test3');
    process.env.DATABASE_URL = `postgresql://agenthub:agenthub@localhost:${PORT}/agenthub_test3`;
  }
  process.env.JWT_SECRET = 'test-secret';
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
  prismaRef = prisma;
});
after(async () => { await prisma?.$disconnect(); await pg?.stop(); });

async function register(email, name = 'Waha') {
  const res = await request(app).post('/api/v1/auth/register').send({ email, password: 'password123', name });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { res, cookie: res.headers['set-cookie'][0].split(';')[0], orgId: res.body.organization.id };
}
// Reassemble streamed delta text from an SSE response body.
const sseText = (res) => [...res.text.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)]
  .map((m) => JSON.parse(`"${m[1]}"`)).join('');
const connect = (cookie) => request(app).post('/api/v1/providers/openrouter/connect')
  .set('Cookie', cookie).send({ apiKey: GOOD_KEY });
async function connectAndDefault(cookie) {
  const res = await connect(cookie);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const def = await request(app).patch('/api/v1/providers/default').set('Cookie', cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini' });
  assert.equal(def.status, 200, JSON.stringify(def.body));
}
const agentPayload = (over = {}) => ({
  name: 'Test Agent', role: 'Tester', category: 'Development',
  description: 'A test agent', avatar: 'indigo:⌘',
  systemPrompt: 'You are a careful test agent. Answer briefly and honestly.',
  personality: 'Calm', temperature: 0.4, maxTokens: 2048, maxSteps: 5,
  memoryConfig: { enabled: true, scope: 'conversation', retentionDays: 30, notes: '' },
  permissions: { canChat: true, canUseTools: false, requiresApproval: true, allowedToolSlugs: [] },
  ...over,
});
const createAgent = (cookie, over) => request(app).post('/api/v1/agents')
  .set('Cookie', cookie).send(agentPayload(over));

test('templates: 30 total, 3 per category, specific prompts; instantiate creates editable copy', async () => {
  const { cookie } = await register('p3-templates@test.dev');
  const res = await request(app).get('/api/v1/agent-templates').set('Cookie', cookie);
  assert.equal(res.status, 200);
  assert.equal(res.body.templates.length, 30);
  assert.equal(res.body.categories.length, 10);
  for (const category of res.body.categories) {
    assert.equal(res.body.templates.filter((t) => t.category === category).length, 3, category);
  }
  assert.ok(res.body.templates.every((t) => t.systemPrompt.length > 300));
  const filtered = await request(app).get('/api/v1/agent-templates?category=E-commerce').set('Cookie', cookie);
  assert.equal(filtered.body.templates.length, 3);

  const inst = await request(app)
    .post('/api/v1/agent-templates/whatsapp-confirmation-agent/instantiate')
    .set('Cookie', cookie).send({ name: 'My Confirmation Agent' });
  assert.equal(inst.status, 201, JSON.stringify(inst.body));
  assert.equal(inst.body.agent.name, 'My Confirmation Agent');
  assert.equal(inst.body.agent.category, 'E-commerce');
  assert.equal(inst.body.agent.isTemplate, false);
  const versions = await request(app).get(`/api/v1/agents/${inst.body.agent.id}/versions`).set('Cookie', cookie);
  assert.equal(versions.body.versions.length, 1);
  assert.equal(versions.body.versions[0].version, 1);
});

test('CRUD: create/list filters+pagination/update versioning/duplicate/archive/restore', async () => {
  const { cookie } = await register('p3-crud@test.dev');
  const created = await createAgent(cookie, { name: 'Alpha Agent' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.agent.id;
  assert.equal(created.body.agent.status, 'AVAILABLE');
  await createAgent(cookie, { name: 'Beta Marketer', category: 'Marketing', role: 'Marketer' });
  await createAgent(cookie, { name: 'Gamma Marketer', category: 'Marketing', role: 'Marketer' });

  const search = await request(app).get('/api/v1/agents?search=Beta%20Marketer').set('Cookie', cookie);
  assert.equal(search.body.agents.length, 1);
  const byCategory = await request(app).get('/api/v1/agents?category=Marketing').set('Cookie', cookie);
  assert.equal(byCategory.body.agents.length, 4); // seeded Omar + Nadia, plus Beta + Gamma
  const page = await request(app).get('/api/v1/agents?limit=5&page=2').set('Cookie', cookie);
  assert.equal(page.body.pagination.total, 11); // 8 seeded + 3 created
  assert.equal(page.body.pagination.pages, 3);
  assert.equal(page.body.agents.length, 5);

  const patch = await request(app).patch(`/api/v1/agents/${id}`).set('Cookie', cookie)
    .send({ name: 'Alpha Agent v2', temperature: 0.9 });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.equal(patch.body.versionCreated, true);
  const noChange = await request(app).patch(`/api/v1/agents/${id}`).set('Cookie', cookie)
    .send({ name: 'Alpha Agent v2' });
  assert.equal(noChange.body.versionCreated, false);
  const versions = await request(app).get(`/api/v1/agents/${id}/versions`).set('Cookie', cookie);
  assert.deepEqual(versions.body.versions.map((v) => v.version), [2, 1]);

  const restored = await request(app).post(`/api/v1/agents/${id}/versions/1/restore`).set('Cookie', cookie);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.agent.name, 'Alpha Agent');
  assert.equal(restored.body.agent.temperature, 0.4);
  const versionsAfter = await request(app).get(`/api/v1/agents/${id}/versions`).set('Cookie', cookie);
  assert.deepEqual(versionsAfter.body.versions.map((v) => v.version), [3, 2, 1]);

  const dup = await request(app).post(`/api/v1/agents/${id}/duplicate`).set('Cookie', cookie).send({});
  assert.equal(dup.status, 201);
  assert.equal(dup.body.agent.name, 'Alpha Agent copy');
  assert.notEqual(dup.body.agent.id, id);

  const archived = await request(app).post(`/api/v1/agents/${id}/archive`).set('Cookie', cookie);
  assert.equal(archived.body.agent.isArchived, true);
  assert.equal(archived.body.agent.status, 'OFFLINE');
  const defaultList = await request(app).get('/api/v1/agents?search=Alpha%20Agent').set('Cookie', cookie);
  assert.ok(!defaultList.body.agents.some((a) => a.id === id));
  const archivedList = await request(app).get('/api/v1/agents?status=ARCHIVED').set('Cookie', cookie);
  assert.ok(archivedList.body.agents.some((a) => a.id === id));
  const dash = await request(app).get('/api/v1/dashboard').set('Cookie', cookie);
  assert.equal(dash.body.stats.totalAgents, 11);
  const restoredAgent = await request(app).post(`/api/v1/agents/${id}/restore`).set('Cookie', cookie);
  assert.equal(restoredAgent.body.agent.isArchived, false);
  assert.equal(restoredAgent.body.agent.status, 'AVAILABLE');
});

test('validation, assignment mismatch and role gates (viewer read-only, member writes)', async () => {
  const { cookie, orgId } = await register('p3-roles@test.dev');
  const badCategory = await createAgent(cookie, { category: 'Nope' });
  assert.equal(badCategory.status, 400);
  const badTemp = await createAgent(cookie, { temperature: 3 });
  assert.equal(badTemp.status, 400);
  const badMemory = await createAgent(cookie, { memoryConfig: { enabled: true, scope: 'everything' } });
  assert.equal(badMemory.status, 400);

  await connect(cookie);
  const providers = await request(app).get('/api/v1/providers').set('Cookie', cookie);
  const openrouter = providers.body.providers.find((p) => p.slug === 'openrouter');
  const openai = providers.body.providers.find((p) => p.slug === 'openai');
  // Phase 9 additive catalog refresh: pick by slug, not list order.
  const miniModel = openrouter.models.find((m) => m.slug === 'openai/gpt-4o-mini');
  const mismatch = await createAgent(cookie, {
    providerId: openai.id, modelId: miniModel.id,
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error.code, 'ASSIGNMENT_MISMATCH');
  const assigned = await createAgent(cookie, { modelId: miniModel.id });
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  assert.equal(assigned.body.agent.provider.slug, 'openrouter'); // derived from model
  assert.equal(assigned.body.agent.model.slug, 'openai/gpt-4o-mini');

  const { signToken, COOKIE } = await import('../src/middleware/auth.js');
  const mkUser = async (email, role) => {
    const user = await prisma.user.create({
      data: { email, passwordHash: 'x', name: role },
    });
    await prisma.membership.create({ data: { userId: user.id, organizationId: orgId, role } });
    return `${COOKIE}=${signToken(user, orgId)}`;
  };
  const viewer = await mkUser('p3-viewer@test.dev', 'VIEWER');
  const member = await mkUser('p3-member@test.dev', 'MEMBER');
  const viewerList = await request(app).get('/api/v1/agents').set('Cookie', viewer);
  assert.equal(viewerList.status, 200);
  const viewerCreate = await createAgent(viewer);
  assert.equal(viewerCreate.status, 403);
  const viewerChat = await request(app).post('/api/v1/conversations').set('Cookie', viewer)
    .send({ agentId: assigned.body.agent.id });
  assert.equal(viewerChat.status, 403);
  const memberCreate = await createAgent(member, { name: 'Member Agent' });
  assert.equal(memberCreate.status, 201);
});

test('org isolation: cross-org agent/conversation access is 404', async () => {
  const a = await register('p3-iso-a@test.dev', 'A');
  const b = await register('p3-iso-b@test.dev', 'B');
  const created = await createAgent(a.cookie, { name: 'Private Agent' });
  const id = created.body.agent.id;
  const conv = await request(app).post('/api/v1/conversations').set('Cookie', a.cookie)
    .send({ agentId: id });
  assert.equal(conv.status, 201);

  for (const attempt of [
    () => request(app).get(`/api/v1/agents/${id}`).set('Cookie', b.cookie),
    () => request(app).patch(`/api/v1/agents/${id}`).set('Cookie', b.cookie).send({ name: 'Hacked' }),
    () => request(app).post(`/api/v1/agents/${id}/archive`).set('Cookie', b.cookie),
    () => request(app).get(`/api/v1/agents/${id}/versions`).set('Cookie', b.cookie),
    () => request(app).post('/api/v1/conversations').set('Cookie', b.cookie).send({ agentId: id }),
    () => request(app).get(`/api/v1/conversations/${conv.body.conversation.id}`).set('Cookie', b.cookie),
    () => request(app).delete(`/api/v1/conversations/${conv.body.conversation.id}`).set('Cookie', b.cookie),
  ]) {
    const res = await attempt();
    assert.equal(res.status, 404, JSON.stringify(res.body));
  }
  const listB = await request(app).get('/api/v1/agents?search=Private').set('Cookie', b.cookie);
  assert.equal(listB.body.agents.length, 0);
});

test('simple creation: no-provider error is clear; mocked draft is validated and not auto-saved', async () => {
  const { cookie } = await register('p3-draft@test.dev');
  const noProvider = await request(app).post('/api/v1/agents/draft').set('Cookie', cookie)
    .send({ description: 'An agent that confirms COD orders in Darija on WhatsApp' });
  assert.equal(noProvider.status, 409);
  assert.equal(noProvider.body.error.code, 'NO_PROVIDER_SELECTED');

  await connectAndDefault(cookie);
  const before = await request(app).get('/api/v1/agents').set('Cookie', cookie);
  const res = await request(app).post('/api/v1/agents/draft').set('Cookie', cookie)
    .send({ description: 'An agent that confirms COD orders in Darija on WhatsApp' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.draft.name, 'Confirmation Helper');
  assert.equal(res.body.draft.category, 'E-commerce');
  assert.ok(res.body.draft.systemPrompt.length > 100);
  assert.equal(res.body.draft.recommendedModelSlug, 'openai/gpt-4o-mini');
  const afterDraft = await request(app).get('/api/v1/agents').set('Cookie', cookie);
  assert.equal(afterDraft.body.pagination.total, before.body.pagination.total); // not saved

  const bad = await request(app).post('/api/v1/agents/draft').set('Cookie', cookie)
    .send({ description: 'BADJSON please make an agent for support replies' });
  assert.equal(bad.status, 502);
  assert.equal(bad.body.error.code, 'DRAFT_INVALID');
});

test('playground: draft and saved agent stream, usage recorded, nothing persisted as conversation', async () => {
  const { cookie } = await register('p3-playground@test.dev');
  const noProvider = await request(app).post('/api/v1/agents/playground/stream').set('Cookie', cookie)
    .send({ draft: { systemPrompt: 'You are helpful.' }, prompt: 'hello' });
  assert.equal(noProvider.status, 409);
  assert.equal(noProvider.body.error.code, 'NO_PROVIDER_SELECTED');

  await connectAndDefault(cookie);
  const draftStream = await request(app).post('/api/v1/agents/playground/stream').set('Cookie', cookie)
    .send({ draft: { systemPrompt: 'You are a Darija support agent.', temperature: 0.5 }, prompt: 'Salam!' });
  assert.equal(draftStream.status, 200);
  assert.ok(sseText(draftStream).includes('Reply to: Salam!'));
  assert.ok(draftStream.text.includes('event: done'));

  const created = await createAgent(cookie, { name: 'Playground Agent' });
  const agentId = created.body.agent.id;
  state.watchAgentId = agentId; state.statusDuringCall = null;
  const savedStream = await request(app).post('/api/v1/agents/playground/stream').set('Cookie', cookie)
    .send({ agentId, prompt: 'Test me' });
  state.watchAgentId = null;
  assert.equal(savedStream.status, 200);
  assert.ok(sseText(savedStream).includes('Reply to: Test me'));
  assert.ok(['THINKING', 'WORKING'].includes(state.statusDuringCall),
    `status during call was ${state.statusDuringCall}`);
  const agentAfter = await request(app).get(`/api/v1/agents/${agentId}`).set('Cookie', cookie);
  assert.equal(agentAfter.body.agent.status, 'AVAILABLE');
  assert.equal(state.lastMessages[0].role, 'system');
  assert.ok(state.lastMessages[0].content.includes('careful test agent'));

  const conversations = await request(app).get('/api/v1/conversations').set('Cookie', cookie);
  assert.equal(conversations.body.conversations.length, 0); // ephemeral
  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 2);
  assert.ok(usage.body.usage.some((u) => u.agentId === agentId));
  assert.ok(usage.body.usage.some((u) => u.agentId === null));
});

test('persistent chat: history preserved, messages+usage saved, status transitions, search, delete', async () => {
  const { cookie } = await register('p3-chat@test.dev');
  const created = await createAgent(cookie, { name: 'Chat Agent' });
  const agentId = created.body.agent.id;
  const conv = await request(app).post('/api/v1/conversations').set('Cookie', cookie)
    .send({ agentId });
  assert.equal(conv.status, 201);
  const convId = conv.body.conversation.id;

  // No provider yet: clear JSON error, no message saved, status untouched.
  const noProvider = await request(app)
    .post(`/api/v1/conversations/${convId}/messages/stream`).set('Cookie', cookie)
    .send({ content: 'Salam, who are you?' });
  assert.equal(noProvider.status, 409);
  assert.equal(noProvider.body.error.code, 'NO_PROVIDER_SELECTED');
  let detail = await request(app).get(`/api/v1/conversations/${convId}`).set('Cookie', cookie);
  assert.equal(detail.body.messages.length, 0);

  await connectAndDefault(cookie);
  state.watchAgentId = agentId; state.statusDuringCall = null;
  const first = await request(app)
    .post(`/api/v1/conversations/${convId}/messages/stream`).set('Cookie', cookie)
    .send({ content: 'Salam, who are you?' });
  state.watchAgentId = null;
  assert.equal(first.status, 200);
  assert.ok(sseText(first).includes('Reply to: Salam, who are you?'));
  assert.ok(first.text.includes('"messageId"'));
  assert.ok(['THINKING', 'WORKING'].includes(state.statusDuringCall));

  const second = await request(app)
    .post(`/api/v1/conversations/${convId}/messages/stream`).set('Cookie', cookie)
    .send({ content: 'And what can you do?' });
  assert.equal(second.status, 200);
  // History sent to the model: system + user1 + assistant1 + user2.
  assert.deepEqual(state.lastMessages.map((m) => m.role),
    ['system', 'user', 'assistant', 'user']);
  assert.ok(state.lastMessages[2].content.includes('Reply to: Salam'));

  detail = await request(app).get(`/api/v1/conversations/${convId}`).set('Cookie', cookie);
  assert.equal(detail.body.messages.length, 4);
  assert.equal(detail.body.conversation.title, 'Salam, who are you?');
  assert.equal(detail.body.messages[1].metadata.modelSlug, 'openai/gpt-4o-mini');
  const agentAfter = await request(app).get(`/api/v1/agents/${agentId}`).set('Cookie', cookie);
  assert.equal(agentAfter.body.agent.status, 'AVAILABLE');

  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 2);
  assert.ok(usage.body.usage.every((u) => u.agentId === agentId && u.success));

  const search = await request(app).get('/api/v1/conversations?search=who%20are%20you').set('Cookie', cookie);
  assert.equal(search.body.conversations.length, 1);
  assert.equal(search.body.conversations[0].messageCount, 4);
  const byAgent = await request(app).get(`/api/v1/conversations?agentId=${agentId}`).set('Cookie', cookie);
  assert.equal(byAgent.body.conversations.length, 1);

  const renamed = await request(app).patch(`/api/v1/conversations/${convId}`).set('Cookie', cookie)
    .send({ title: 'Intro chat' });
  assert.equal(renamed.body.conversation.title, 'Intro chat');
  const deleted = await request(app).delete(`/api/v1/conversations/${convId}`).set('Cookie', cookie);
  assert.equal(deleted.body.ok, true);
  const gone = await request(app).get(`/api/v1/conversations/${convId}`).set('Cookie', cookie);
  assert.equal(gone.status, 404);
});

test('chat failure: honest error message saved, agent FAILED, next success recovers', async () => {
  const { cookie } = await register('p3-chat-fail@test.dev');
  await connectAndDefault(cookie);
  const created = await createAgent(cookie, { name: 'Fragile Agent' });
  const agentId = created.body.agent.id;
  const conv = await request(app).post('/api/v1/conversations').set('Cookie', cookie)
    .send({ agentId });
  const convId = conv.body.conversation.id;

  const failed = await request(app)
    .post(`/api/v1/conversations/${convId}/messages/stream`).set('Cookie', cookie)
    .send({ content: 'FAILME please' });
  assert.equal(failed.status, 200); // SSE stream with error event
  assert.ok(failed.text.includes('event: error'));
  assert.ok(failed.text.includes('PROVIDER_RATE_LIMIT'));
  let agent = await request(app).get(`/api/v1/agents/${agentId}`).set('Cookie', cookie);
  assert.equal(agent.body.agent.status, 'FAILED');
  let detail = await request(app).get(`/api/v1/conversations/${convId}`).set('Cookie', cookie);
  assert.equal(detail.body.messages.length, 2);
  assert.equal(detail.body.messages[1].metadata.error.code, 'PROVIDER_RATE_LIMIT');

  const recovered = await request(app)
    .post(`/api/v1/conversations/${convId}/messages/stream`).set('Cookie', cookie)
    .send({ content: 'try again normally' });
  assert.equal(recovered.status, 200);
  assert.ok(sseText(recovered).includes('Reply to: try again normally'));
  // Error message is excluded from model history.
  assert.ok(!state.lastMessages.some((m) => m.content.includes('Error:')));
  agent = await request(app).get(`/api/v1/agents/${agentId}`).set('Cookie', cookie);
  assert.equal(agent.body.agent.status, 'AVAILABLE');
  detail = await request(app).get(`/api/v1/conversations/${convId}`).set('Cookie', cookie);
  assert.equal(detail.body.messages.length, 4);
  const usage = await request(app).get('/api/v1/usage').set('Cookie', cookie);
  assert.equal(usage.body.usage.length, 2);
  assert.equal(usage.body.usage.filter((u) => !u.success).length, 1);
});

test('archived agent cannot chat or be tested; chat-disabled permission enforced', async () => {
  const { cookie } = await register('p3-archived-chat@test.dev');
  await connectAndDefault(cookie);
  const created = await createAgent(cookie, { name: 'Soon Archived' });
  const agentId = created.body.agent.id;
  const conv = await request(app).post('/api/v1/conversations').set('Cookie', cookie)
    .send({ agentId });
  await request(app).post(`/api/v1/agents/${agentId}/archive`).set('Cookie', cookie);
  const send = await request(app)
    .post(`/api/v1/conversations/${conv.body.conversation.id}/messages/stream`)
    .set('Cookie', cookie).send({ content: 'hello?' });
  assert.equal(send.status, 409);
  assert.equal(send.body.error.code, 'AGENT_ARCHIVED');
  const playground = await request(app).post('/api/v1/agents/playground/stream')
    .set('Cookie', cookie).send({ agentId, prompt: 'hello?' });
  assert.equal(playground.status, 409);

  const muted = await createAgent(cookie, {
    name: 'Muted Agent',
    permissions: { canChat: false, canUseTools: false, requiresApproval: true, allowedToolSlugs: [] },
  });
  const mutedPlayground = await request(app).post('/api/v1/agents/playground/stream')
    .set('Cookie', cookie).send({ agentId: muted.body.agent.id, prompt: 'hello?' });
  assert.equal(mutedPlayground.status, 403);
  assert.equal(mutedPlayground.body.error.code, 'CHAT_DISABLED');
});
