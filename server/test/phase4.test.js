// Phase 4 Virtual Office tests. Real HTTP + Socket.IO server, mocked
// provider fetch, embedded PostgreSQL. Verifies that every status event
// comes from a real DB transition and stays inside its org room.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { io as ioClient } from 'socket.io-client';
import { embeddedPgInitdbFlags } from '../scripts/pg-locale.mjs';

const GOOD_KEY = 'good-key-ABCD';
const state = { duringCall: null, watchAgentId: null };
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
    if (state.watchAgentId && prismaRef) {
      const agent = await prismaRef.agent.findUnique({ where: { id: state.watchAgentId } });
      state.duringCall = { status: agent?.status, currentActivity: agent?.currentActivity };
    }
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser.includes('FAILME')) return json(429, { error: { message: 'Rate limit exceeded' } });
    const reply = `Reply to: ${lastUser.slice(0, 60)}`;
    return sse(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\n` +
      'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":7,"cost":0.000006}}\n\n' +
      'data: [DONE]\n\n');
  }
  return json(404, { error: { message: `unmocked ${url}` } });
}

let pg = null, server, io, prisma, base;
const sockets = [];
const PORT = 55436;
before(async () => {
  if (!process.env.DATABASE_URL) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-pg4-'));
    pg = new EmbeddedPostgres({
      databaseDir: dir, user: 'agenthub', password: 'agenthub', port: PORT,
      persistent: false, initdbFlags: embeddedPgInitdbFlags(),
    });
    await pg.initialise(); await pg.start(); await pg.createDatabase('agenthub_test4');
    process.env.DATABASE_URL = `postgresql://agenthub:agenthub@localhost:${PORT}/agenthub_test4`;
  }
  process.env.JWT_SECRET = 'phase4-test-secret';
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
  const { attachRealtime } = await import('../src/lib/realtime.js');
  server = http.createServer(createApp({ fetchImpl: mockFetch }));
  io = attachRealtime(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  ({ prisma } = await import('../src/lib/prisma.js'));
  prismaRef = prisma;
});
after(async () => {
  for (const s of sockets) s.disconnect();
  io?.close();
  await new Promise((resolve) => server?.close(resolve));
  await prisma?.$disconnect();
  await pg?.stop();
});

async function register(email, name = 'Waha') {
  const res = await request(server).post('/api/v1/auth/register')
    .send({ email, password: 'password123', name });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { cookie: res.headers['set-cookie'][0].split(';')[0], orgId: res.body.organization.id };
}
const get = (cookie, url) => request(server).get(url).set('Cookie', cookie);
const post = (cookie, url, body = {}) => request(server).post(url).set('Cookie', cookie).send(body);

function connectSocket(cookie) {
  const socket = ioClient(base, {
    extraHeaders: cookie ? { Cookie: cookie } : {},
    transports: ['websocket'], reconnection: false, timeout: 5000,
  });
  sockets.push(socket);
  socket.collected = { status: [], snapshots: [], teams: [] };
  socket.on('agent:status', (e) => socket.collected.status.push(e));
  socket.on('office:snapshot', (e) => socket.collected.snapshots.push(e));
  socket.on('team:updated', (e) => socket.collected.teams.push(e));
  return socket;
}
const waitFor = async (fn, label, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
};
const waitConnected = (socket) => waitFor(
  () => socket.connected && socket.collected.snapshots[0], 'socket snapshot');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agentPayload = (over = {}) => ({
  name: 'Office Agent', role: 'Tester', category: 'Development',
  description: 'Phase 4 test agent', avatar: 'indigo:⌘',
  systemPrompt: 'You are a careful test agent. Answer briefly and honestly.',
  personality: 'Calm', temperature: 0.4, maxTokens: 2048, maxSteps: 5,
  memoryConfig: { enabled: true, scope: 'conversation', retentionDays: 30, notes: '' },
  permissions: { canChat: true, canUseTools: false, requiresApproval: true, allowedToolSlugs: [] },
  ...over,
});
async function connectAndDefault(cookie) {
  const res = await post(cookie, '/api/v1/providers/openrouter/connect', { apiKey: GOOD_KEY });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const def = await request(server).patch('/api/v1/providers/default').set('Cookie', cookie)
    .send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini' });
  assert.equal(def.status, 200, JSON.stringify(def.body));
}

test('socket auth: unauthenticated rejected; authenticated gets DB snapshot of 8 agents', async () => {
  const anon = connectSocket(null);
  const err = await waitFor(() => anon.collected.error, 'auth error', 3000).catch(() => null);
  // connect_error is not collected above; listen directly on a fresh socket.
  const anon2 = ioClient(base, { transports: ['websocket'], reconnection: false, timeout: 3000 });
  sockets.push(anon2);
  const connectError = await new Promise((resolve) => {
    anon2.on('connect_error', (e) => resolve(e.message));
    anon2.on('connect', () => resolve(null));
    setTimeout(() => resolve('timeout'), 3000);
  });
  assert.equal(connectError, 'unauthenticated');
  assert.equal(err, null);

  const { cookie } = await register('p4-socket@test.dev');
  const socket = connectSocket(cookie);
  const snapshot = await waitConnected(socket);
  assert.equal(snapshot.agents.length, 8);
  assert.equal(snapshot.summary.totalAgents, 8);
  assert.equal(snapshot.summary.byStatus.AVAILABLE, 8);
  assert.equal(snapshot.summary.workingNow, 0);
  assert.equal(snapshot.teams.length, 1);
  assert.equal(snapshot.teams[0].name, 'Team Room');
  assert.equal(snapshot.teams[0].memberCount, 8);
  for (const a of snapshot.agents) {
    assert.equal(a.currentActivity, null, 'idle agents show no activity');
    assert.equal(a.usage.calls, 0);
    assert.equal(a.usage.estimatedCost, null);
    assert.equal(a.lastActivityAt, null);
  }
});

test('org isolation: create/archive/restore events reach only the owning org', async () => {
  const a = await register('p4-iso-a@test.dev');
  const b = await register('p4-iso-b@test.dev');
  const sockA = connectSocket(a.cookie);
  const sockB = connectSocket(b.cookie);
  await waitConnected(sockA); await waitConnected(sockB);

  const created = await post(a.cookie, '/api/v1/agents', agentPayload());
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const agentId = created.body.agent.id;
  const ev = await waitFor(
    () => sockA.collected.status.find((e) => e.agentId === agentId), 'created event');
  assert.equal(ev.status, 'AVAILABLE');
  assert.equal(ev.activity, 'created');
  assert.equal(ev.currentActivity, null);
  assert.ok(ev.timestamp);

  const archived = await post(a.cookie, `/api/v1/agents/${agentId}/archive`);
  assert.equal(archived.status, 200);
  const archEv = await waitFor(
    () => sockA.collected.status.find((e) => e.agentId === agentId && e.activity === 'archived'),
    'archived event');
  assert.equal(archEv.status, 'OFFLINE');
  assert.equal(archEv.isArchived, true);

  const restored = await post(a.cookie, `/api/v1/agents/${agentId}/restore`);
  assert.equal(restored.status, 200);
  const restEv = await waitFor(
    () => sockA.collected.status.find((e) => e.agentId === agentId && e.activity === 'restored'),
    'restored event');
  assert.equal(restEv.status, 'AVAILABLE');
  assert.equal(restEv.isArchived, false);

  await sleep(300);
  assert.equal(sockB.collected.status.filter((e) => e.agentId === agentId).length, 0,
    'other org must receive nothing');
});

test('chat emits THINKING -> WORKING -> AVAILABLE with persisted currentActivity only while working', async () => {
  const { cookie } = await register('p4-chat@test.dev');
  await connectAndDefault(cookie);
  const office = await get(cookie, '/api/v1/office');
  const agent = office.body.agents[0];
  const conv = await post(cookie, '/api/v1/conversations', { agentId: agent.id });
  assert.equal(conv.status, 201);

  const socket = connectSocket(cookie);
  await waitConnected(socket);
  state.watchAgentId = agent.id; state.duringCall = null;
  const res = await post(cookie,
    `/api/v1/conversations/${conv.body.conversation.id}/messages/stream`,
    { content: 'Hello office' });
  assert.equal(res.status, 200, res.text);
  state.watchAgentId = null;

  const events = await waitFor(() => {
    const list = socket.collected.status.filter((e) => e.agentId === agent.id);
    return list.length >= 3 ? list : null;
  }, 'chat status sequence');
  assert.deepEqual(events.map((e) => e.status), ['THINKING', 'WORKING', 'AVAILABLE']);
  assert.ok(events.every((e) => e.activity === 'chat'));
  assert.equal(events[0].currentActivity, 'chat');
  assert.equal(events[1].currentActivity, 'chat');
  assert.equal(events[2].currentActivity, null);
  assert.deepEqual(state.duringCall, { status: 'WORKING', currentActivity: 'chat' });

  const row = await prisma.agent.findUnique({ where: { id: agent.id } });
  assert.equal(row.status, 'AVAILABLE');
  assert.equal(row.currentActivity, null, 'cleared after the call');
});

test('snapshot resync: office:resync and reconnect both reflect current DB state', async () => {
  const { cookie } = await register('p4-resync@test.dev');
  const socket = connectSocket(cookie);
  const first = await waitConnected(socket);
  assert.equal(first.agents.length, 8);

  const created = await post(cookie, '/api/v1/agents', agentPayload({ name: 'Resync Agent' }));
  assert.equal(created.status, 201);
  socket.emit('office:resync');
  const resynced = await waitFor(
    () => socket.collected.snapshots.find((s) => s.agents.length === 9), 'resync snapshot');
  assert.ok(resynced.agents.some((a) => a.name === 'Resync Agent'));

  socket.disconnect();
  const socket2 = connectSocket(cookie);
  const reconnected = await waitConnected(socket2);
  assert.equal(reconnected.agents.length, 9, 'reconnect snapshot comes from DB');
});

test('teams CRUD, leader/member rules, multi-team agents, org isolation, viewer read-only', async () => {
  const a = await register('p4-teams-a@test.dev');
  const b = await register('p4-teams-b@test.dev');
  const office = await get(a.cookie, '/api/v1/office');
  const [yassine, salma, omar] = office.body.agents;

  const seeded = await get(a.cookie, '/api/v1/teams');
  assert.equal(seeded.body.teams.length, 1);
  assert.equal(seeded.body.teams[0].memberCount, 8);
  assert.equal(seeded.body.teams[0].leader.name, 'Yassine');
  assert.equal(seeded.body.teams[0].statusSummary.AVAILABLE, 8);

  // Leader who is not a member is rejected, nothing created.
  const badLeader = await post(a.cookie, '/api/v1/teams', {
    name: 'Bad', memberAgentIds: [salma.id], leaderAgentId: omar.id,
  });
  assert.equal(badLeader.status, 409);
  assert.equal(badLeader.body.error.code, 'LEADER_NOT_MEMBER');

  const created = await post(a.cookie, '/api/v1/teams', {
    name: 'Growth', description: 'Marketing + design',
    instructions: 'Ship weekly.', memberAgentIds: [salma.id, omar.id],
    leaderAgentId: omar.id,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const team = created.body.team;
  assert.equal(team.memberCount, 2);
  assert.equal(team.leader.id, omar.id);
  assert.ok(team.members.find((m) => m.agentId === omar.id).isLeader);
  // Salma/Omar are now in two teams (seeded Team Room + Growth).
  const office2 = await get(a.cookie, '/api/v1/office');
  assert.equal(office2.body.agents.find((x) => x.id === salma.id).teams.length, 2);

  const dup = await post(a.cookie, `/api/v1/teams/${team.id}/members`, { agentId: salma.id });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'ALREADY_MEMBER');

  const added = await post(a.cookie, `/api/v1/teams/${team.id}/members`,
    { agentId: yassine.id, roleInTeam: 'builder' });
  assert.equal(added.status, 201);
  assert.equal(added.body.team.memberCount, 3);

  const leaderBad = await request(server).put(`/api/v1/teams/${team.id}/leader`)
    .set('Cookie', a.cookie).send({ leaderAgentId: office.body.agents[3].id });
  assert.equal(leaderBad.status, 409);
  const leaderOk = await request(server).put(`/api/v1/teams/${team.id}/leader`)
    .set('Cookie', a.cookie).send({ leaderAgentId: salma.id });
  assert.equal(leaderOk.status, 200);
  assert.equal(leaderOk.body.team.leader.id, salma.id);

  // Removing the leader clears leadership.
  const removed = await request(server)
    .delete(`/api/v1/teams/${team.id}/members/${salma.id}`).set('Cookie', a.cookie);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.team.leaderAgentId, null);
  assert.equal(removed.body.team.memberCount, 2);

  const patched = await request(server).patch(`/api/v1/teams/${team.id}`)
    .set('Cookie', a.cookie).send({ name: 'Growth & Content', instructions: 'Ship twice weekly.' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.team.name, 'Growth & Content');

  // Cross-org: read/write/member all 404.
  for (const res of [
    await get(b.cookie, `/api/v1/teams/${team.id}`),
    await request(server).patch(`/api/v1/teams/${team.id}`).set('Cookie', b.cookie).send({ name: 'Hijack' }),
    await post(b.cookie, `/api/v1/teams/${team.id}/members`, { agentId: salma.id }),
    await request(server).delete(`/api/v1/teams/${team.id}`).set('Cookie', b.cookie),
  ]) assert.equal(res.status, 404, JSON.stringify(res.body));

  // Archived agent cannot join.
  const arch = await post(a.cookie, '/api/v1/agents', agentPayload({ name: 'Soon Archived' }));
  await post(a.cookie, `/api/v1/agents/${arch.body.agent.id}/archive`);
  const addArchived = await post(a.cookie, `/api/v1/teams/${team.id}/members`,
    { agentId: arch.body.agent.id });
  assert.equal(addArchived.status, 409);
  assert.equal(addArchived.body.error.code, 'AGENT_ARCHIVED');

  // Viewer: read-only.
  const bcrypt = (await import('bcryptjs')).default;
  const viewer = await prisma.user.create({
    data: { email: 'p4-viewer@test.dev', name: 'Viewer', passwordHash: await bcrypt.hash('password123', 12) },
  });
  await prisma.membership.create({
    data: { userId: viewer.id, organizationId: a.orgId, role: 'VIEWER' },
  });
  const { signToken, COOKIE } = await import('../src/middleware/auth.js');
  const viewerCookie = `${COOKIE}=${signToken(viewer, a.orgId)}`;
  assert.equal((await get(viewerCookie, '/api/v1/office')).status, 200);
  assert.equal((await get(viewerCookie, '/api/v1/teams')).status, 200);
  assert.equal((await post(viewerCookie, '/api/v1/teams', { name: 'Nope' })).status, 403);

  const deleted = await request(server).delete(`/api/v1/teams/${team.id}`).set('Cookie', a.cookie);
  assert.equal(deleted.status, 200);
  assert.equal((await get(a.cookie, `/api/v1/teams/${team.id}`)).status, 404);
});

test('office aggregates: usage, success rate, unknown cost, last activity, assignment source, activity guard', async () => {
  const { cookie } = await register('p4-office@test.dev');
  await connectAndDefault(cookie);
  const before1 = await get(cookie, '/api/v1/office');
  const agent = before1.body.agents[0];
  assert.equal(agent.provider.slug, 'openrouter');
  assert.equal(agent.provider.source, 'organization-default');
  assert.equal(agent.model.slug, 'openai/gpt-4o-mini');
  assert.equal(agent.model.source, 'organization-default');

  const conv = await post(cookie, '/api/v1/conversations', { agentId: agent.id });
  const convId = conv.body.conversation.id;
  const ok = await post(cookie, `/api/v1/conversations/${convId}/messages/stream`,
    { content: 'First question' });
  assert.equal(ok.status, 200, ok.text);
  const failed = await post(cookie, `/api/v1/conversations/${convId}/messages/stream`,
    { content: 'FAILME please' });
  assert.equal(failed.status, 200, failed.text); // SSE error event, failure recorded

  const office = await get(cookie, '/api/v1/office');
  const row = office.body.agents.find((x) => x.id === agent.id);
  assert.equal(row.status, 'FAILED', 'last call failed, status is honest');
  assert.equal(row.currentActivity, null);
  assert.equal(row.usage.calls, 2);
  assert.equal(row.usage.successes, 1);
  assert.equal(row.usage.failures, 1);
  assert.equal(row.usage.successRate, 0.5);
  assert.equal(row.usage.inputTokens, 15);
  assert.equal(row.usage.outputTokens, 7);
  assert.equal(row.usage.estimatedCost, null, 'unknown-cost record => no partial sum');
  assert.ok(row.usage.knownCost > 0);
  assert.equal(row.usage.unknownCostRecords, 1);
  assert.ok(row.lastActivityAt);
  assert.equal(office.body.summary.byStatus.FAILED, 1);
  assert.equal(office.body.summary.byStatus.AVAILABLE, 7);

  // Activity guard: persisted activity shows only while THINKING/WORKING.
  await prisma.agent.update({
    where: { id: agent.id }, data: { status: 'WORKING', currentActivity: 'chat' },
  });
  let check = await get(cookie, '/api/v1/office');
  assert.equal(check.body.agents.find((x) => x.id === agent.id).currentActivity, 'chat');
  assert.equal(check.body.summary.workingNow, 1);
  await prisma.agent.update({
    where: { id: agent.id }, data: { status: 'AVAILABLE' }, // stale currentActivity remains in DB
  });
  check = await get(cookie, '/api/v1/office');
  assert.equal(check.body.agents.find((x) => x.id === agent.id).currentActivity, null,
    'stale activity never shown for an idle agent');
});
