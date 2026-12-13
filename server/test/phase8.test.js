// Phase 8 — SaaS readiness: organizations/members/invites/roles,
// plan limits enforced, analytics, audit viewer, notifications,
// billing preparation (honest 501, no charges).
// Real HTTP + real embedded PostgreSQL; provider HTTP is mocked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';
import request from 'supertest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(__dirname, '..');
const PG_PORT = 55443;
const DB_URL = `postgresql://agenthub:agenthub@127.0.0.1:${PG_PORT}/agenthub`;
process.env.DATABASE_URL = DB_URL;
process.env.JWT_SECRET = 'phase8-test-secret';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
for (const [env, file] of [
  ['PRISMA_SCHEMA_ENGINE_BINARY', 'schema-engine-debian-openssl-3.0.x'],
  ['PRISMA_QUERY_ENGINE_LIBRARY', 'libquery_engine-debian-openssl-3.0.x.so.node'],
]) {
  const p = path.join(serverDir, 'node_modules/@prisma/engines', file);
  if (fs.existsSync(p)) process.env[env] = p;
}

const state = { calls: 0 };
const mockFetch = async (url, options = {}) => {
  const u = new URL(url);
  const json = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
  if (u.hostname !== 'openrouter.ai') return json(404, { error: 'unknown host' });
  const auth = options.headers?.authorization || options.headers?.Authorization || '';
  if (!String(auth).includes('good-key')) return json(401, { error: { message: 'bad key' } });
  if (u.pathname.endsWith('/auth/key')) return json(200, { data: { label: 'test' } });
  if (u.pathname.endsWith('/models')) {
    return json(200, { data: [{ id: 'openai/gpt-4o-mini', name: 'GPT-4o mini' }] });
  }
  if (u.pathname.endsWith('/chat/completions')) {
    state.calls += 1;
    return json(200, {
      choices: [{ message: { content: 'OUT' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
  }
  return json(404, { error: 'not found' });
};

let pg; let server; let base; let prisma;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  const dataDir = `/tmp/agenthub-phase8-pg-${process.pid}`;
  fs.rmSync(dataDir, { recursive: true, force: true });
  const { embeddedPgInitdbFlags } = await import('../scripts/pg-locale.mjs');
  pg = new EmbeddedPostgres({
    databaseDir: dataDir, user: 'agenthub', password: 'agenthub',
    port: PG_PORT, persistent: false, initdbFlags: embeddedPgInitdbFlags(),
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('agenthub');
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    cwd: serverDir, env: { ...process.env, DATABASE_URL: DB_URL }, stdio: 'pipe',
  });
  const { createApp } = await import('../src/app.js');
  const { attachRealtime } = await import('../src/lib/realtime.js');
  ({ prisma } = await import('../src/lib/prisma.js'));
  const app = createApp({ fetchImpl: mockFetch });
  server = http.createServer(app);
  attachRealtime(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await prisma?.$disconnect();
  await pg?.stop();
});

let seq = 0;
const cookieOf = (res) => res.headers['set-cookie'][0].split(';')[0];
async function register() {
  seq += 1;
  const res = await request(base).post('/api/v1/auth/register').send({
    name: `P8 User ${seq}`, email: `p8-${seq}@example.com`, password: 'password-123',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { cookie: cookieOf(res), user: res.body.user, org: res.body.organization };
}
const auth = (c) => ({ Cookie: c });
async function invite(owner, email, role = 'MEMBER') {
  const res = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email, role });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}
async function acceptNew(token, name = 'Invited User') {
  const res = await request(base).post(`/api/v1/invites/${token}/accept`)
    .send({ name, password: 'password-123' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { cookie: cookieOf(res), ...res.body };
}
async function membersOf(owner) {
  const res = await request(base).get('/api/v1/members').set(auth(owner.cookie));
  assert.equal(res.status, 200);
  return res.body.members;
}
const agentPayload = (name) => ({
  name, role: 'Helper', category: 'Business', description: '',
  systemPrompt: 'You help.', temperature: 0.7,
});
async function connectProvider(cookie) {
  const res = await request(base).post('/api/v1/providers/openrouter/connect')
    .set(auth(cookie)).send({ apiKey: 'good-key-ABCD' });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  const def = await request(base).patch('/api/v1/providers/default')
    .set(auth(cookie)).send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini' });
  assert.equal(def.status, 200, JSON.stringify(def.body));
}
const node = (key, type, config = {}) => ({ key, type, label: key, config, position: { x: 0, y: 0 } });
const edge = (from, to) => ({ id: `${from}->${to}`, from, to });
const simpleWorkflow = (name) => ({
  name, description: '',
  definition: {
    nodes: [node('t', 'manual_trigger'), node('x', 'transform', { operation: 'template', template: 'Hi' }),
      node('o', 'output')],
    edges: [edge('t', 'x'), edge('x', 'o')],
  },
});

test('invite lifecycle: new user accepts, token hashed, role applied, admin notified', async () => {
  const owner = await register();
  const inv = await invite(owner, 'newcomer@example.com', 'VIEWER');
  assert.ok(inv.inviteToken);
  assert.equal(inv.emailProviderConnected, false);
  const row = await prisma.organizationInvite.findUnique({ where: { id: inv.invite.id } });
  assert.notEqual(row.tokenHash, inv.inviteToken);
  assert.equal(row.tokenHash, crypto.createHash('sha256').update(inv.inviteToken).digest('hex'));
  const preview = await request(base).get(`/api/v1/invites/${inv.inviteToken}`);
  assert.equal(preview.body.invite.status, 'PENDING');
  assert.equal(preview.body.invite.organization.id, owner.org.id);
  const accepted = await acceptNew(inv.inviteToken);
  assert.equal(accepted.role, 'VIEWER');
  assert.equal(accepted.organization.id, owner.org.id);
  const me = await request(base).get('/api/v1/auth/me').set(auth(accepted.cookie));
  assert.equal(me.body.role, 'VIEWER');
  assert.equal(me.body.organizations.length, 1);
  const notifs = await request(base).get('/api/v1/notifications').set(auth(owner.cookie));
  assert.ok(notifs.body.notifications.some((n) => n.type === 'invite.accepted'));
  // Second accept is blocked.
  const again = await request(base).post(`/api/v1/invites/${inv.inviteToken}/accept`)
    .send({ name: 'X', password: 'password-123' });
  assert.equal(again.status, 409);
  // Duplicate member invite blocked.
  const dup = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'newcomer@example.com', role: 'MEMBER' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'ALREADY_MEMBER');
});

test('invite existing user: received notification, login required, mismatch blocked, accept logged in', async () => {
  const owner = await register();
  const existing = await register();
  const inv = await invite(owner, existing.user.email, 'ADMIN');
  const notifs = await request(base).get('/api/v1/notifications').set(auth(existing.cookie));
  assert.ok(notifs.body.notifications.some((n) => n.type === 'invite.received'));
  const noSession = await request(base).post(`/api/v1/invites/${inv.inviteToken}/accept`)
    .send({ name: 'X', password: 'password-123' });
  assert.equal(noSession.status, 409);
  assert.equal(noSession.body.error.code, 'LOGIN_REQUIRED');
  const other = await register();
  const mismatch = await request(base).post(`/api/v1/invites/${inv.inviteToken}/accept`)
    .set(auth(other.cookie)).send({});
  assert.equal(mismatch.status, 403);
  const accepted = await request(base).post(`/api/v1/invites/${inv.inviteToken}/accept`)
    .set(auth(existing.cookie)).send({});
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.equal(accepted.body.role, 'ADMIN');
  assert.equal(accepted.body.organization.id, owner.org.id);
});

test('invite expire, revoke, resend rotates token', async () => {
  const owner = await register();
  const inv = await invite(owner, 'expire@example.com');
  await prisma.organizationInvite.update({
    where: { id: inv.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const preview = await request(base).get(`/api/v1/invites/${inv.inviteToken}`);
  assert.equal(preview.body.invite.status, 'EXPIRED');
  const acceptExpired = await request(base).post(`/api/v1/invites/${inv.inviteToken}/accept`)
    .send({ name: 'X', password: 'password-123' });
  assert.equal(acceptExpired.status, 409);
  const resent = await request(base).post(`/api/v1/organization/invites/${inv.invite.id}/resend`)
    .set(auth(owner.cookie)).send({});
  assert.equal(resent.status, 200);
  assert.notEqual(resent.body.inviteToken, inv.inviteToken);
  const oldPreview = await request(base).get(`/api/v1/invites/${inv.inviteToken}`);
  assert.equal(oldPreview.status, 404);
  const revoked = await request(base).post(`/api/v1/organization/invites/${inv.invite.id}/revoke`)
    .set(auth(owner.cookie)).send({});
  assert.equal(revoked.body.invite.status, 'REVOKED');
  const acceptRevoked = await request(base).post(`/api/v1/invites/${resent.body.inviteToken}/accept`)
    .send({ name: 'X', password: 'password-123' });
  assert.equal(acceptRevoked.status, 409);
});

test('last-owner protection, transfer ownership, leave, admin cannot grant owner', async () => {
  const owner = await register();
  const [self] = await membersOf(owner);
  const demote = await request(base).patch(`/api/v1/members/${self.id}/role`)
    .set(auth(owner.cookie)).send({ role: 'MEMBER' });
  assert.equal(demote.status, 409);
  assert.equal(demote.body.error.code, 'LAST_OWNER');
  const leave = await request(base).post('/api/v1/organization/leave').set(auth(owner.cookie)).send({});
  assert.equal(leave.status, 409);
  const inv = await invite(owner, 'second@example.com', 'ADMIN');
  const second = await acceptNew(inv.inviteToken);
  const members = await membersOf(owner);
  const secondMember = members.find((m) => m.email === 'second@example.com');
  const grantOwner = await request(base).patch(`/api/v1/members/${secondMember.id}/role`)
    .set(auth(second.cookie)).send({ role: 'OWNER' });
  assert.equal(grantOwner.status, 403);
  const inviteOwner = await request(base).post('/api/v1/organization/invites')
    .set(auth(second.cookie)).send({ email: 'third@example.com', role: 'OWNER' });
  assert.equal(inviteOwner.status, 403);
  const transfer = await request(base).post('/api/v1/organization/transfer-ownership')
    .set(auth(owner.cookie)).send({ membershipId: secondMember.id });
  assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
  const after = await membersOf(owner);
  assert.equal(after.find((m) => m.isSelf).role, 'ADMIN');
  assert.equal(after.find((m) => m.email === 'second@example.com').role, 'OWNER');
  // Former owner (now admin) can leave.
  const leave2 = await request(base).post('/api/v1/organization/leave').set(auth(owner.cookie)).send({});
  assert.equal(leave2.status, 200, JSON.stringify(leave2.body));
  assert.equal(leave2.body.organization, null);
});

test('role matrix: viewer read-only, member limits, admin credentials', async () => {
  const owner = await register();
  const viewer = await acceptNew((await invite(owner, 'viewer@example.com', 'VIEWER')).inviteToken);
  const member = await acceptNew((await invite(owner, 'member@example.com', 'MEMBER')).inviteToken);
  // Viewer reads.
  for (const path of ['/api/v1/dashboard', '/api/v1/agents', '/api/v1/analytics', '/api/v1/members', '/api/v1/plan']) {
    const res = await request(base).get(path).set(auth(viewer.cookie));
    assert.equal(res.status, 200, `${path} ${JSON.stringify(res.body)}`);
  }
  // Viewer cannot write anywhere.
  const viewerWrites = [
    request(base).post('/api/v1/agents').set(auth(viewer.cookie)).send(agentPayload('Nope')),
    request(base).post('/api/v1/teams').set(auth(viewer.cookie)).send({ name: 'Nope' }),
    request(base).post('/api/v1/workflows').set(auth(viewer.cookie)).send(simpleWorkflow('Nope')),
    request(base).post('/api/v1/gateway/generate').set(auth(viewer.cookie)).send({ prompt: 'hi' }),
    request(base).post('/api/v1/organization/invites').set(auth(viewer.cookie))
      .send({ email: 'x@example.com', role: 'MEMBER' }),
    request(base).get('/api/v1/audit-logs').set(auth(viewer.cookie)),
    request(base).patch('/api/v1/plan').set(auth(viewer.cookie)).send({ plan: 'PRO' }),
  ];
  for (const p of viewerWrites) assert.equal((await p).status, 403);
  // Member cannot manage credentials/invites/audit/plan/org.
  const memberBlocked = [
    request(base).post('/api/v1/providers/openrouter/connect').set(auth(member.cookie))
      .send({ apiKey: 'good-key-ABCD' }),
    request(base).post('/api/v1/organization/invites').set(auth(member.cookie))
      .send({ email: 'y@example.com', role: 'MEMBER' }),
    request(base).get('/api/v1/audit-logs').set(auth(member.cookie)),
    request(base).patch('/api/v1/plan').set(auth(member.cookie)).send({ plan: 'PRO' }),
    request(base).patch('/api/v1/organization').set(auth(member.cookie)).send({ name: 'Hacked' }),
  ];
  for (const p of memberBlocked) assert.equal((await p).status, 403);
  // Member can create an agent.
  const created = await request(base).post('/api/v1/agents').set(auth(member.cookie))
    .send(agentPayload('Member Agent'));
  assert.equal(created.status, 201, JSON.stringify(created.body));
});

test('org switching isolation, create organization, slug uniqueness', async () => {
  const a = await register();
  const b = await register();
  // b joins a's org as member.
  const inv = await invite(a, b.user.email, 'MEMBER');
  const accepted = await request(base).post(`/api/v1/invites/${inv.inviteToken}/accept`)
    .set(auth(b.cookie)).send({});
  const bInA = cookieOf(accepted);
  const orgs = await request(base).get('/api/v1/organizations').set(auth(bInA));
  assert.equal(orgs.body.organizations.length, 2);
  assert.equal(orgs.body.activeOrganizationId, a.org.id);
  // Create a marker agent in A, switch to B's own org, marker invisible.
  await request(base).post('/api/v1/agents').set(auth(a.cookie)).send(agentPayload('MarkerA'));
  const switched = await request(base).post(`/api/v1/organizations/${b.org.id}/switch`)
    .set(auth(bInA)).send({});
  assert.equal(switched.status, 200);
  const agents = await request(base).get('/api/v1/agents?limit=50').set(auth(cookieOf(switched)));
  assert.ok(!agents.body.agents.some((x) => x.name === 'MarkerA'));
  // Cannot switch to an org without membership.
  const c = await register();
  const denied = await request(base).post(`/api/v1/organizations/${c.org.id}/switch`)
    .set(auth(bInA)).send({});
  assert.equal(denied.status, 403);
  // Create organization seeds starter team/agents and switches.
  const created = await request(base).post('/api/v1/organizations').set(auth(a.cookie))
    .send({ name: 'Second Org' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dash = await request(base).get('/api/v1/dashboard').set(auth(cookieOf(created)));
  assert.equal(dash.body.stats.totalAgents, 8);
  // Slug uniqueness.
  const slug = created.body.organization.slug;
  const clash = await request(base).patch('/api/v1/organization').set(auth(b.cookie))
    .send({ slug });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error.code, 'SLUG_TAKEN');
  const badSlug = await request(base).patch('/api/v1/organization').set(auth(b.cookie))
    .send({ slug: 'Bad Slug!' });
  assert.equal(badSlug.status, 400);
});

test('plan limits: members + agents, 80% warning notification, manual plan change lifts', async () => {
  const owner = await register();
  const plan = await request(base).get('/api/v1/plan').set(auth(owner.cookie));
  assert.equal(plan.body.plan, 'FREE');
  assert.equal(plan.body.billingConnected, false);
  const agentsLimit = plan.body.limits.find((l) => l.key === 'agents');
  assert.equal(agentsLimit.current, 8); // seeded
  assert.equal(agentsLimit.max, 15);
  // Members: owner + 2 pending invites = 3 = FREE max; next blocked.
  await invite(owner, 'm1@example.com');
  await invite(owner, 'm2@example.com');
  const blockedInvite = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'm3@example.com', role: 'MEMBER' });
  assert.equal(blockedInvite.status, 402);
  assert.equal(blockedInvite.body.error.code, 'PLAN_LIMIT');
  assert.equal(blockedInvite.body.error.details.limit, 'members');
  assert.equal(blockedInvite.body.error.details.max, 3);
  // Agents: create 7 (9..15, crossing 80% at 12), next blocked;
  // warning notification exists exactly once.
  for (const name of ['Extra1', 'Extra2', 'Extra3', 'Extra4', 'Extra5', 'Extra6', 'Extra7']) {
    const res = await request(base).post('/api/v1/agents').set(auth(owner.cookie))
      .send(agentPayload(name));
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  const blockedAgent = await request(base).post('/api/v1/agents').set(auth(owner.cookie))
    .send(agentPayload('Extra8'));
  assert.equal(blockedAgent.status, 402);
  assert.equal(blockedAgent.body.error.details.limit, 'agents');
  const planAfter = await request(base).get('/api/v1/plan').set(auth(owner.cookie));
  assert.equal(planAfter.body.limits.find((l) => l.key === 'agents').exceeded, true);
  const notifs = await request(base).get('/api/v1/notifications?limit=50').set(auth(owner.cookie));
  const warnings = notifs.body.notifications.filter(
    (n) => n.type === 'limit.warning' && n.data?.limit === 'agents');
  assert.equal(warnings.length, 1);
  // Manual plan change (owner, no payment) lifts the limit.
  const changed = await request(base).patch('/api/v1/plan').set(auth(owner.cookie))
    .send({ plan: 'PRO', planSource: 'manual' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.plan, 'PRO');
  const nowOk = await request(base).post('/api/v1/agents').set(auth(owner.cookie))
    .send(agentPayload('Extra8'));
  assert.equal(nowOk.status, 201);
});

test('plan limits: teams + workflows', async () => {
  const owner = await register();
  for (const name of ['Team2', 'Team3']) {
    const res = await request(base).post('/api/v1/teams').set(auth(owner.cookie)).send({ name });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  const blockedTeam = await request(base).post('/api/v1/teams').set(auth(owner.cookie))
    .send({ name: 'Team4' });
  assert.equal(blockedTeam.status, 402);
  assert.equal(blockedTeam.body.error.details.limit, 'teams');
  let lastWorkflow;
  for (let i = 1; i <= 5; i += 1) {
    const res = await request(base).post('/api/v1/workflows').set(auth(owner.cookie))
      .send(simpleWorkflow(`WF${i}`));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    lastWorkflow = res.body.workflow;
  }
  const blockedWf = await request(base).post('/api/v1/workflows').set(auth(owner.cookie))
    .send(simpleWorkflow('WF6'));
  assert.equal(blockedWf.status, 402);
  assert.equal(blockedWf.body.error.details.limit, 'workflows');
  const dup = await request(base).post(`/api/v1/workflows/${lastWorkflow.id}/duplicate`)
    .set(auth(owner.cookie)).send({});
  assert.equal(dup.status, 402);
});

test('plan limits: documents + storage bytes block upload before writing', async () => {
  const owner = await register();
  const kb = await prisma.knowledgeBase.create({
    data: { organizationId: owner.org.id, name: 'Seed KB', scope: 'ORGANIZATION' },
  });
  // Seed 20 documents (FREE max) with big storage.
  await prisma.document.createMany({
    data: Array.from({ length: 20 }, (_, i) => ({
      organizationId: owner.org.id, knowledgeBaseId: kb.id,
      filename: `seed${i}.txt`, mimeType: 'text/plain', sizeBytes: 100, status: 'READY',
    })),
  });
  const upload = await request(base)
    .post(`/api/v1/knowledge-bases/${kb.id}/documents`)
    .set(auth(owner.cookie))
    .attach('file', Buffer.from('hello world'), 'hello.txt');
  assert.equal(upload.status, 402, JSON.stringify(upload.body));
  assert.equal(upload.body.error.details.limit, 'documents');
  // Storage: fresh org, seed one doc just under 50MB, upload pushes over.
  const owner2 = await register();
  const kb2 = await prisma.knowledgeBase.create({
    data: { organizationId: owner2.org.id, name: 'KB2', scope: 'ORGANIZATION' },
  });
  await prisma.document.create({
    data: {
      organizationId: owner2.org.id, knowledgeBaseId: kb2.id, filename: 'big.txt',
      mimeType: 'text/plain', sizeBytes: 50 * 1024 * 1024 - 5, status: 'READY',
    },
  });
  const upload2 = await request(base)
    .post(`/api/v1/knowledge-bases/${kb2.id}/documents`)
    .set(auth(owner2.cookie))
    .attach('file', Buffer.from('hello world, more than five bytes'), 'hello.txt');
  assert.equal(upload2.status, 402, JSON.stringify(upload2.body));
  assert.equal(upload2.body.error.details.limit, 'storageBytes');
  assert.equal(await prisma.document.count({ where: { organizationId: owner2.org.id } }), 1);
});

test('plan limits: monthly AI calls + tokens block gateway before provider call', async () => {
  const owner = await register();
  await connectProvider(owner.cookie);
  const ok = await request(base).post('/api/v1/gateway/generate').set(auth(owner.cookie))
    .send({ prompt: 'hello' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const callsBefore = state.calls;
  // Seed usage to the FREE monthly call cap (200).
  await prisma.usageRecord.createMany({
    data: Array.from({ length: 199 }, () => ({
      organizationId: owner.org.id, inputTokens: 1, outputTokens: 1, success: true,
    })),
  });
  const blocked = await request(base).post('/api/v1/gateway/generate').set(auth(owner.cookie))
    .send({ prompt: 'hello again' });
  assert.equal(blocked.status, 402, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.details.limit, 'monthlyAiCalls');
  assert.equal(state.calls, callsBefore); // provider never called
  // Tokens: fresh org, one huge recorded usage.
  const owner2 = await register();
  await connectProvider(owner2.cookie);
  await prisma.usageRecord.create({
    data: { organizationId: owner2.org.id, inputTokens: 200000, outputTokens: 0, success: true },
  });
  const blockedTokens = await request(base).post('/api/v1/gateway/generate')
    .set(auth(owner2.cookie)).send({ prompt: 'hi' });
  assert.equal(blockedTokens.status, 402);
  assert.equal(blockedTokens.body.error.details.limit, 'monthlyTokens');
});

test('plan limits: monthly executions block execution + workflow run creation', async () => {
  const owner = await register();
  await connectProvider(owner.cookie);
  const wf = await request(base).post('/api/v1/workflows').set(auth(owner.cookie))
    .send(simpleWorkflow('RunLimit'));
  assert.equal(wf.status, 201);
  // Seed 50 executions this month (FREE cap).
  const rootTask = await prisma.task.create({
    data: { organizationId: owner.org.id, title: 'seed root', kind: 'root' },
  });
  await prisma.execution.createMany({
    data: Array.from({ length: 50 }, (_, i) => ({
      organizationId: owner.org.id, taskId: rootTask.id, mode: 'manual',
      objective: 'seed', status: 'COMPLETED', idempotencyKey: `seed-${owner.org.id}-${i}`,
    })),
  });
  const blockedRun = await request(base).post(`/api/v1/workflows/${wf.body.workflow.id}/run`)
    .set(auth(owner.cookie)).send({ input: {} });
  assert.equal(blockedRun.status, 402, JSON.stringify(blockedRun.body));
  assert.equal(blockedRun.body.error.details.limit, 'monthlyExecutions');
  const agents = await request(base).get('/api/v1/agents?limit=5').set(auth(owner.cookie));
  const blockedExec = await request(base).post('/api/v1/executions').set(auth(owner.cookie))
    .send({
      objective: 'Do a thing', mode: 'manual',
      subtasks: [{ key: 'a', title: 'T', instruction: 'Do it', agentId: agents.body.agents[0].id }],
    });
  assert.equal(blockedExec.status, 402, JSON.stringify(blockedExec.body));
  assert.equal(blockedExec.body.error.details.limit, 'monthlyExecutions');
});

test('analytics aggregates vs seeded usage, unknown cost honest, team double-count documented', async () => {
  const owner = await register();
  await connectProvider(owner.cookie);
  const agents = (await request(base).get('/api/v1/agents?limit=50').set(auth(owner.cookie))).body.agents;
  const yassine = agents.find((a) => a.name === 'Yassine');
  const provider = await prisma.aIProvider.findFirst({ where: { slug: 'openrouter' } });
  const model = await prisma.aIModel.findFirst({ where: { providerId: provider.id } });
  // Yassine is in seeded Team Room; add a second team containing him.
  const team2 = await prisma.team.create({
    data: { organizationId: owner.org.id, name: 'Second Team' },
  });
  await prisma.teamMember.create({ data: { teamId: team2.id, agentId: yassine.id } });
  const now = new Date();
  await prisma.usageRecord.createMany({
    data: [
      {
        organizationId: owner.org.id, providerId: provider.id, modelId: model.id,
        agentId: yassine.id, inputTokens: 100, outputTokens: 50,
        estimatedCost: 0.01, durationMs: 1000, success: true, createdAt: now,
      },
      {
        organizationId: owner.org.id, providerId: provider.id, modelId: model.id,
        agentId: yassine.id, inputTokens: 10, outputTokens: 5,
        estimatedCost: null, durationMs: 500, success: false,
        errorCode: 'PROVIDER_ERROR', createdAt: now,
      },
      {
        organizationId: owner.org.id, providerId: provider.id, modelId: model.id,
        agentId: null, inputTokens: 20, outputTokens: 10,
        estimatedCost: 0.02, durationMs: 300, success: true, createdAt: now,
      },
    ],
  });
  const from = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const to = new Date(now.getTime() + 3600 * 1000).toISOString();
  const res = await request(base).get(`/api/v1/analytics?from=${from}&to=${to}`)
    .set(auth(owner.cookie));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body;
  assert.equal(d.totals.calls, 3);
  assert.equal(d.totals.successes, 2);
  assert.equal(d.totals.failures, 1);
  assert.equal(d.totals.totalTokens, 195);
  assert.equal(d.totals.estimatedCost, null); // unknown present -> honest null
  assert.equal(d.totals.knownCost, 0.03);
  assert.equal(d.totals.unknownCostRecords, 1);
  assert.equal(d.totals.avgDurationMs, 600);
  assert.equal(d.byAgent.find((r) => r.label === 'Yassine').calls, 2);
  // Team double-count: Yassine in 2 teams -> each team shows his 2 calls,
  // team sum (4) exceeds org agent-attributed calls (2). Documented.
  const teamCalls = d.byTeam.reduce((s, r) => s + r.calls, 0);
  assert.equal(teamCalls, 4);
  assert.match(d.teamAttributionNote, /double-count|every team/);
  assert.equal(d.series.reduce((s, r) => s + r.calls, 0), 3);
  // Empty org analytics honest zeros.
  const empty = await register();
  const emptyRes = await request(base).get('/api/v1/analytics').set(auth(empty.cookie));
  assert.equal(emptyRes.body.totals.calls, 0);
  assert.equal(emptyRes.body.totals.estimatedCost, 0);
  assert.equal(emptyRes.body.totals.successRate, null);
});

test('audit viewer: owner/admin filter + pagination, member denied; notifications own-only', async () => {
  const owner = await register();
  const member = await acceptNew((await invite(owner, 'aud@example.com', 'MEMBER')).inviteToken);
  const denied = await request(base).get('/api/v1/audit-logs').set(auth(member.cookie));
  assert.equal(denied.status, 403);
  const all = await request(base).get('/api/v1/audit-logs?limit=5').set(auth(owner.cookie));
  assert.equal(all.status, 200);
  assert.ok(all.body.total >= 2);
  assert.equal(all.body.logs.length, Math.min(5, all.body.total));
  const filtered = await request(base).get('/api/v1/audit-logs?action=member.invited')
    .set(auth(owner.cookie));
  assert.ok(filtered.body.logs.every((l) => l.action === 'member.invited'));
  assert.ok(filtered.body.total >= 1);
  assert.equal(filtered.body.logs[0].user.email, owner.user.email);
  // Notifications: owner has invite.accepted; member cannot mark it read.
  const ownerNotifs = await request(base).get('/api/v1/notifications').set(auth(owner.cookie));
  const target = ownerNotifs.body.notifications[0];
  const steal = await request(base).patch(`/api/v1/notifications/${target.id}/read`)
    .set(auth(member.cookie)).send({});
  assert.equal(steal.status, 404);
  const read = await request(base).patch(`/api/v1/notifications/${target.id}/read`)
    .set(auth(owner.cookie)).send({});
  assert.equal(read.body.notification.isRead, true);
  const readAll = await request(base).post('/api/v1/notifications/read-all')
    .set(auth(owner.cookie)).send({});
  assert.equal(readAll.status, 200);
  const unread = await request(base).get('/api/v1/notifications?unreadOnly=true')
    .set(auth(owner.cookie));
  assert.equal(unread.body.unreadCount, 0);
});

test('approval requested notification from workflow human approval', async () => {
  const owner = await register();
  const wf = await request(base).post('/api/v1/workflows').set(auth(owner.cookie)).send({
    name: 'NeedsApproval', description: '',
    definition: {
      nodes: [
        node('t', 'manual_trigger'),
        node('a', 'human_approval', { message: 'Approve this?' }),
        node('o', 'output'),
      ],
      edges: [edge('t', 'a'), edge('a', 'o')],
    },
  });
  assert.equal(wf.status, 201, JSON.stringify(wf.body));
  const run = await request(base).post(`/api/v1/workflows/${wf.body.workflow.id}/run`)
    .set(auth(owner.cookie)).send({ input: {} });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  let found = null;
  for (let i = 0; i < 50 && !found; i += 1) {
    const notifs = await request(base).get('/api/v1/notifications').set(auth(owner.cookie));
    found = notifs.body.notifications.find((n) => n.type === 'approval.requested');
    if (!found) await sleep(150);
  }
  assert.ok(found, 'approval.requested notification created');
});

test('billing preparation honest 501, catalog not purchasable, downgrade blocked over limits', async () => {
  const owner = await register();
  const plans = await request(base).get('/api/v1/plans').set(auth(owner.cookie));
  assert.equal(plans.body.billingConnected, false);
  assert.ok(plans.body.plans.every((p) => p.purchasable === false));
  assert.deepEqual(plans.body.plans.map((p) => p.plan), ['FREE', 'PRO', 'TEAM']);
  const billing = await request(base).get('/api/v1/billing').set(auth(owner.cookie));
  assert.equal(billing.body.billingConnected, false);
  for (const path of ['/api/v1/billing/checkout', '/api/v1/billing/portal']) {
    const res = await request(base).post(path).set(auth(owner.cookie)).send({});
    assert.equal(res.status, 501);
    assert.equal(res.body.error.code, 'BILLING_NOT_CONNECTED');
  }
  const webhook = await request(base).post('/api/v1/billing/webhook').send({ any: 'thing' });
  assert.equal(webhook.status, 501);
  // Downgrade blocked when over target limits, data untouched.
  await request(base).patch('/api/v1/plan').set(auth(owner.cookie)).send({ plan: 'PRO' });
  for (const name of ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8']) {
    await request(base).post('/api/v1/agents').set(auth(owner.cookie)).send(agentPayload(name));
  } // 16 agents > FREE 15
  const downgrade = await request(base).patch('/api/v1/plan').set(auth(owner.cookie))
    .send({ plan: 'FREE' });
  assert.equal(downgrade.status, 409);
  assert.equal(downgrade.body.error.code, 'PLAN_DOWNGRADE_BLOCKED');
  assert.ok(downgrade.body.error.details.overLimits.some((l) => l.key === 'agents'));
  const agents = await request(base).get('/api/v1/agents?limit=50').set(auth(owner.cookie));
  assert.equal(agents.body.agents.length, 16); // nothing deleted
  const plan = await request(base).get('/api/v1/plan').set(auth(owner.cookie));
  assert.equal(plan.body.plan, 'PRO');
});
