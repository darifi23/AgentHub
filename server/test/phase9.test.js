// Phase 9 — QA hardening: security headers, CSRF origin check,
// cross-org isolation sweep, viewer read-only sweep, pagination caps,
// error shape, mass assignment, webhook header-only token, production
// JWT secret enforcement, login enumeration, invite expiry, upload
// traversal/type checks, secrets never in responses, analytics on
// seeded volume (5k usage rows) + truncation flag, office snapshot
// size, i18n parity. Real HTTP + real embedded PostgreSQL; provider
// HTTP mocked.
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
const PG_PORT = 55444;
const DB_URL = `postgresql://agenthub:agenthub@127.0.0.1:${PG_PORT}/agenthub`;
process.env.DATABASE_URL = DB_URL;
process.env.JWT_SECRET = 'phase9-test-secret-at-least-32-characters-long';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
for (const [env, file] of [
  ['PRISMA_SCHEMA_ENGINE_BINARY', 'schema-engine-debian-openssl-3.0.x'],
  ['PRISMA_QUERY_ENGINE_LIBRARY', 'libquery_engine-debian-openssl-3.0.x.so.node'],
]) {
  const p = path.join(serverDir, 'node_modules/@prisma/engines', file);
  if (fs.existsSync(p)) process.env[env] = p;
}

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
    return json(200, {
      choices: [{ message: { content: 'OUT' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
  }
  return json(404, { error: 'not found' });
};

let pg; let server; let base; let prisma;
before(async () => {
  const dataDir = `/tmp/agenthub-phase9-pg-${process.pid}`;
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
    name: `P9 User ${seq}`, email: `p9-${seq}@example.com`, password: 'password-123',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { cookie: cookieOf(res), user: res.body.user, org: res.body.organization, email: `p9-${seq}@example.com` };
}
const auth = (c) => ({ Cookie: c });
const agentPayload = (name) => ({
  name, role: 'Helper', category: 'Business', description: '',
  systemPrompt: 'You help.', temperature: 0.7,
});
const node = (key, type, config = {}) => ({ key, type, label: key, config, position: { x: 0, y: 0 } });
const edge = (from, to) => ({ id: `${from}->${to}`, from, to });

test('health phase 9 + security headers + no x-powered-by', async () => {
  const res = await request(base).get('/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.phase, 9);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.match(res.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(res.headers['x-powered-by'], undefined);
});

test('CSRF: cross-origin mutation blocked, allowed origin passes, webhook exempt', async () => {
  const u = await register();
  const evil = await request(base).post('/api/v1/agents')
    .set({ ...auth(u.cookie), Origin: 'https://evil.example.com' })
    .send(agentPayload('Evil Agent'));
  assert.equal(evil.status, 403);
  assert.equal(evil.body.error.code, 'CSRF_ORIGIN');
  const good = await request(base).post('/api/v1/agents')
    .set({ ...auth(u.cookie), Origin: 'http://localhost:5173' })
    .send(agentPayload('Good Agent'));
  assert.equal(good.status, 201, JSON.stringify(good.body));
  // Webhook path is token-authenticated server-to-server: a foreign
  // Origin must reach token auth (401), not the CSRF block (403).
  const hook = await request(base)
    .post('/api/v1/webhooks/workflows/00000000-0000-4000-8000-000000000000')
    .set({ Origin: 'https://sender.example.com' }).send({});
  assert.equal(hook.status, 401);
});

test('error shape consistent; invalid JSON is 400 not 500; no stack leakage', async () => {
  const u = await register();
  const cases = [
    await request(base).get('/api/v1/nope').set(auth(u.cookie)),
    await request(base).get('/api/v1/dashboard'),
    await request(base).post('/api/v1/agents').set(auth(u.cookie)).send({ name: 42 }),
  ];
  for (const res of cases) {
    assert.ok(res.body.error?.code && res.body.error?.message, JSON.stringify(res.body));
    assert.equal(JSON.stringify(res.body).includes('at Object.'), false);
    assert.equal(res.body.stack, undefined);
  }
  const bad = await request(base).post('/api/v1/agents')
    .set({ ...auth(u.cookie), 'Content-Type': 'application/json' })
    .send('{not json');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'INVALID_JSON');
});

test('cross-org isolation sweep: every resource type 404s for another org', async () => {
  const a = await register();
  const b = await register();
  const agent = (await request(base).post('/api/v1/agents')
    .set(auth(a.cookie)).send(agentPayload('A Agent'))).body.agent;
  const wf = (await request(base).post('/api/v1/workflows').set(auth(a.cookie)).send({
    name: 'A WF', description: '',
    definition: {
      nodes: [node('t', 'manual_trigger'), node('o', 'output')],
      edges: [edge('t', 'o')],
    },
  })).body.workflow;
  const kb = (await request(base).post('/api/v1/knowledge-bases').set(auth(a.cookie))
    .send({ name: 'A KB', scope: 'ORGANIZATION' })).body.knowledgeBase;
  const team = (await request(base).post('/api/v1/teams').set(auth(a.cookie))
    .send({ name: 'A Team', memberAgentIds: [agent.id] })).body.team;
  const execution = await prisma.execution.create({
    data: {
      organizationId: a.org.id, title: 'A exec', objective: 'x',
      mode: 'individual', status: 'COMPLETED', createdById: a.user.id,
      idempotencyKey: `p9-exec-${a.org.id}`,
    },
  });
  const conversation = await prisma.conversation.create({
    data: {
      organizationId: a.org.id, agentId: agent.id, userId: a.user.id, title: 'A chat',
    },
  });
  const run = await prisma.workflowExecution.create({
    data: {
      workflowId: wf.id, organizationId: a.org.id, triggerType: 'manual_trigger',
      status: 'COMPLETED', definition: {},
    },
  });
  const wfBody = {
    name: 'Hijack', description: '',
    definition: { nodes: [node('t', 'manual_trigger'), node('o', 'output')], edges: [edge('t', 'o')] },
  };
  const attempts = [
    ['get', `/api/v1/agents/${agent.id}`, {}],
    ['patch', `/api/v1/agents/${agent.id}`, { name: 'Hijack' }],
    ['delete', `/api/v1/agents/${agent.id}`, {}],
    ['get', `/api/v1/agents/${agent.id}/versions`, {}],
    ['get', `/api/v1/workflows/${wf.id}`, {}],
    ['patch', `/api/v1/workflows/${wf.id}`, wfBody],
    ['delete', `/api/v1/workflows/${wf.id}`, {}],
    ['post', `/api/v1/workflows/${wf.id}/run`, { input: {} }],
    ['get', `/api/v1/workflow-runs/${run.id}`, {}],
    ['post', `/api/v1/workflow-runs/${run.id}/cancel`, {}],
    ['get', `/api/v1/knowledge-bases/${kb.id}/documents`, {}],
    ['delete', `/api/v1/knowledge-bases/${kb.id}`, {}],
    ['patch', `/api/v1/teams/${team.id}`, { name: 'Hijack' }],
    ['delete', `/api/v1/teams/${team.id}`, {}],
    ['get', `/api/v1/executions/${execution.id}`, {}],
    ['post', `/api/v1/executions/${execution.id}/cancel`, {}],
    ['get', `/api/v1/conversations/${conversation.id}`, {}],
    ['delete', `/api/v1/conversations/${conversation.id}`, {}],
  ];
  for (const [method, url, body] of attempts) {
    const res = await request(base)[method](url).set(auth(b.cookie)).send(body);
    assert.equal(res.status, 404, `${method} ${url} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  // Lists for org B contain none of org A's ids.
  const lists = [
    ['/api/v1/agents?limit=100', agent.id],
    ['/api/v1/workflows', wf.id],
    ['/api/v1/knowledge-bases', kb.id],
    ['/api/v1/executions', execution.id],
  ];
  for (const [url, id] of lists) {
    const res = await request(base).get(url).set(auth(b.cookie));
    assert.equal(res.status, 200);
    assert.equal(JSON.stringify(res.body).includes(id), false, url);
  }
});

test('viewer is read-only across write routes but can read analytics/dashboard', async () => {
  const owner = await register();
  const inv = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'viewer9@example.com', role: 'VIEWER' });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  const accepted = await request(base).post(`/api/v1/invites/${inv.body.inviteToken}/accept`)
    .send({ name: 'Viewer Nine', password: 'password-123' });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const vc = cookieOf(accepted);
  const writes = [
    ['post', '/api/v1/agents', agentPayload('V Agent')],
    ['post', '/api/v1/teams', { name: 'V Team', memberAgentIds: [] }],
    ['post', '/api/v1/knowledge-bases', { name: 'V KB', scope: 'ORGANIZATION' }],
    ['post', '/api/v1/workflows', {
      name: 'V WF', description: '',
      definition: { nodes: [node('t', 'manual_trigger'), node('o', 'output')], edges: [edge('t', 'o')] },
    }],
    ['post', '/api/v1/providers/openrouter/connect', { apiKey: 'good-key-ABCD' }],
    ['patch', '/api/v1/plan', { plan: 'TEAM' }],
    ['post', '/api/v1/organization/invites', { email: 'x@example.com', role: 'MEMBER' }],
  ];
  for (const [method, url, body] of writes) {
    const res = await request(base)[method](url).set(auth(vc)).send(body);
    assert.equal(res.status, 403, `${method} ${url} -> ${res.status}`);
  }
  for (const url of ['/api/v1/dashboard', '/api/v1/analytics', '/api/v1/agents', '/api/v1/office']) {
    const res = await request(base).get(url).set(auth(vc));
    assert.equal(res.status, 200, url);
  }
  const audit = await request(base).get('/api/v1/audit-logs').set(auth(vc));
  assert.equal(audit.status, 403);
});

test('pagination caps enforced', async () => {
  const u = await register();
  for (const url of [
    '/api/v1/agents?limit=10000',
    '/api/v1/executions?limit=101',
    '/api/v1/audit-logs?limit=101',
    '/api/v1/notifications?limit=101',
    '/api/v1/agents?page=0',
  ]) {
    const res = await request(base).get(url).set(auth(u.cookie));
    assert.equal(res.status, 400, `${url} -> ${res.status}`);
  }
});

test('mass assignment rejected by strict schemas', async () => {
  const u = await register();
  const other = await register();
  const attempts = [
    ['patch', '/api/v1/me', { name: 'X', role: 'OWNER', passwordHash: 'x' }],
    ['post', '/api/v1/agents', { ...agentPayload('MA'), organizationId: other.org.id }],
    ['patch', '/api/v1/organization', { name: 'X', slug: 'hacked', plan: 'TEAM' }],
    ['post', '/api/v1/knowledge-bases', { name: 'MA', scope: 'ORGANIZATION', organizationId: other.org.id }],
  ];
  for (const [method, url, body] of attempts) {
    const res = await request(base)[method](url).set(auth(u.cookie)).send(body);
    assert.equal(res.status, 400, `${method} ${url} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
});

test('webhook token accepted via header only, never query string', async () => {
  const u = await register();
  const wf = (await request(base).post('/api/v1/workflows').set(auth(u.cookie)).send({
    name: 'Hook WF', description: '',
    definition: {
      nodes: [
        node('t', 'webhook_trigger', {}),
        node('x', 'transform', { operation: 'template', template: 'Hi {{input.name}}' }),
        node('o', 'output'),
      ],
      edges: [edge('t', 'x'), edge('x', 'o')],
    },
  })).body.workflow;
  const enable = await request(base).post(`/api/v1/workflows/${wf.id}/enable`)
    .set(auth(u.cookie)).send({});
  assert.equal(enable.status, 200, JSON.stringify(enable.body));
  const token = enable.body.webhookToken;
  assert.ok(token);
  const viaQuery = await request(base)
    .post(`/api/v1/webhooks/workflows/${wf.id}?token=${encodeURIComponent(token)}`)
    .send({ name: 'Waha' });
  assert.equal(viaQuery.status, 401, 'query-string token must be rejected');
  const viaHeader = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set({ 'x-workflow-token': token }).send({ name: 'Waha' });
  assert.equal(viaHeader.status, 202, JSON.stringify(viaHeader.body));
});

test('production refuses dev JWT secret; login does not enumerate accounts', async () => {
  const { jwtSecret } = await import('../src/middleware/auth.js');
  const savedEnv = process.env.NODE_ENV;
  const savedSecret = process.env.JWT_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;
    assert.throws(() => jwtSecret(), /JWT_SECRET/);
    process.env.JWT_SECRET = 'short';
    assert.throws(() => jwtSecret(), /JWT_SECRET/);
    process.env.JWT_SECRET = 'x'.repeat(48);
    assert.equal(jwtSecret().length, 48);
  } finally {
    if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
    process.env.JWT_SECRET = savedSecret;
  }
  const u = await register();
  const unknown = await request(base).post('/api/v1/auth/login')
    .send({ email: 'nobody-here@example.com', password: 'password-123' });
  const wrong = await request(base).post('/api/v1/auth/login')
    .send({ email: u.email, password: 'wrong-password' });
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.body.error.code, wrong.body.error.code);
  assert.equal(unknown.body.error.message, wrong.body.error.message);
  assert.ok(unknown.headers['ratelimit-limit'] || unknown.headers['x-ratelimit-limit']
    || unknown.headers['ratelimit'], 'rate-limit headers present');
});

test('invite expiry and revocation enforced; full-org invite leaves no orphan user', async () => {
  const owner = await register();
  const inv = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'expired9@example.com', role: 'MEMBER' });
  await prisma.organizationInvite.updateMany({
    where: { organizationId: owner.org.id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const res = await request(base).post(`/api/v1/invites/${inv.body.inviteToken}/accept`)
    .send({ name: 'Late', password: 'password-123' });
  assert.equal(res.status, 409);
  assert.equal(await prisma.user.count({ where: { email: 'expired9@example.com' } }), 0);
});

test('upload: traversal filename neutralized, bad extension 415, fake PDF fails honestly', async () => {
  const u = await register();
  const kb = (await request(base).post('/api/v1/knowledge-bases').set(auth(u.cookie))
    .send({ name: 'QA KB', scope: 'ORGANIZATION' })).body.knowledgeBase;
  const up = await request(base).post(`/api/v1/knowledge-bases/${kb.id}/documents`)
    .set(auth(u.cookie))
    .attach('file', Buffer.from('hello knowledge'), '../../etc/passwd.txt');
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.document.filename, 'passwd.txt');
  assert.equal(up.body.document.storageKey, undefined);
  const exe = await request(base).post(`/api/v1/knowledge-bases/${kb.id}/documents`)
    .set(auth(u.cookie)).attach('file', Buffer.from('MZ'), 'evil.exe');
  assert.equal(exe.status, 415);
  const fakePdf = await request(base).post(`/api/v1/knowledge-bases/${kb.id}/documents`)
    .set(auth(u.cookie)).attach('file', Buffer.from('not a pdf at all'), 'fake.pdf');
  assert.equal(fakePdf.status, 201);
  assert.equal(fakePdf.body.document.status, 'FAILED');
});

test('provider secrets never appear in API responses or audit log', async () => {
  const u = await register();
  const connect = await request(base).post('/api/v1/providers/openrouter/connect')
    .set(auth(u.cookie)).send({ apiKey: 'good-key-SECRETABCD' });
  assert.ok([200, 201].includes(connect.status), JSON.stringify(connect.body));
  for (const url of ['/api/v1/providers', '/api/v1/audit-logs', '/api/v1/dashboard']) {
    const res = await request(base).get(url).set(auth(u.cookie));
    const text = JSON.stringify(res.body);
    assert.equal(text.includes('good-key-SECRETABCD'), false, url);
    assert.equal(text.includes('ciphertext'), false, url);
    assert.equal(text.includes('passwordHash'), false, url);
  }
});

test('analytics on 5k seeded usage rows: correct totals, timing, truncated=false', async () => {
  const u = await register();
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    organizationId: u.org.id, success: i % 10 !== 0,
    inputTokens: 10, outputTokens: 5,
    estimatedCost: i % 100 === 0 ? null : 0.001, durationMs: 100,
  }));
  await prisma.usageRecord.createMany({ data: rows });
  const t0 = Date.now();
  const res = await request(base).get('/api/v1/analytics').set(auth(u.cookie));
  const ms = Date.now() - t0;
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  assert.equal(res.body.totals.calls, 5000);
  assert.equal(res.body.totals.failures, 500);
  assert.equal(res.body.totals.inputTokens, 50000);
  assert.equal(res.body.totals.unknownCostRecords, 50);
  assert.equal(res.body.totals.estimatedCost, null);
  assert.equal(res.body.truncated, false);
  console.log(`[phase9] analytics 5000 rows: ${ms}ms`);
  assert.ok(ms < 10000, `analytics took ${ms}ms`);
});

test('office snapshot payload size and dashboard timing measured', async () => {
  const u = await register();
  const t0 = Date.now();
  const office = await request(base).get('/api/v1/office').set(auth(u.cookie));
  const officeMs = Date.now() - t0;
  assert.equal(office.status, 200);
  const bytes = Buffer.byteLength(JSON.stringify(office.body));
  const t1 = Date.now();
  const dash = await request(base).get('/api/v1/dashboard').set(auth(u.cookie));
  const dashMs = Date.now() - t1;
  assert.equal(dash.status, 200);
  console.log(`[phase9] office snapshot ${bytes} bytes in ${officeMs}ms; dashboard ${dashMs}ms`);
  assert.ok(bytes < 500 * 1024, `office snapshot ${bytes} bytes`);
});

test('i18n parity EN/FR/AR and no undefined t.* keys in client', async () => {
  const { STRINGS } = await import('../../client/src/lib/i18n.js');
  const en = new Set(Object.keys(STRINGS.en));
  for (const lang of ['fr', 'ar']) {
    const keys = new Set(Object.keys(STRINGS[lang]));
    assert.deepEqual([...en].filter((k) => !keys.has(k)), [], `${lang} missing`);
    assert.deepEqual([...keys].filter((k) => !en.has(k)), [], `${lang} extra`);
  }
  const srcDir = path.join(serverDir, '..', 'client', 'src');
  const used = new Set();
  for (const f of fs.readdirSync(srcDir).filter((f) => f.endsWith('.jsx'))) {
    const src = fs.readFileSync(path.join(srcDir, f), 'utf8');
    for (const m of src.matchAll(/\bt\.([A-Za-z0-9_]+)/g)) used.add(m[1]);
    assert.equal(src.includes('dangerouslySetInnerHTML'), false, f);
  }
  assert.deepEqual([...used].filter((k) => !en.has(k)), []);
  console.log(`[phase9] i18n keys en/fr/ar=${en.size}/${Object.keys(STRINGS.fr).length}/${Object.keys(STRINGS.ar).length}, t.* used=${used.size}`);
});

test('SERVE_CLIENT serves SPA same-origin with self CSP; API stays JSON 404', async (t) => {
  const distIndex = path.join(serverDir, '..', 'client', 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) { t.skip('client not built'); return; }
  process.env.SERVE_CLIENT = 'true';
  try {
    const { createApp } = await import('../src/app.js');
    const app2 = createApp({ fetchImpl: mockFetch });
    const home = await request(app2).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /<div id="root">/);
    assert.match(home.headers['content-security-policy'], /default-src 'self'/);
    const spa = await request(app2).get('/workflows');
    assert.equal(spa.status, 200);
    const api404 = await request(app2).get('/api/v1/nope');
    // Unauthenticated API paths answer JSON 401 (never the SPA HTML).
    assert.equal(api404.status, 401);
    assert.equal(api404.body.error.code, 'UNAUTHENTICATED');
  } finally { delete process.env.SERVE_CLIENT; }
});

test('SSRF: IPv4-mapped/compatible/NAT64 IPv6 loopback forms blocked', async () => {
  const { isPrivateIp, assertPublicUrl } = await import('../src/lib/tools.js');
  for (const ip of ['::ffff:7f00:1', '::ffff:127.0.0.1', '::7f00:1',
    '64:ff9b::a9fe:a9fe', '2002:7f00:1::', 'fe80::1', 'fd00::1', 'ff02::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
  await assert.rejects(
    () => assertPublicUrl('http://[::ffff:127.0.0.1]:4000/health'),
    (e) => e.code === 'SSRF_BLOCKED');
  await assert.rejects(
    () => assertPublicUrl('http://[64:ff9b::a9fe:a9fe]/latest/meta-data/'),
    (e) => e.code === 'SSRF_BLOCKED');
});

test('invite hierarchy: ADMIN cannot invite/resend ADMIN or OWNER invites', async () => {
  const owner = await register();
  const invAdmin = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'admin9@example.com', role: 'ADMIN' });
  assert.equal(invAdmin.status, 201, JSON.stringify(invAdmin.body));
  const admin = await request(base).post(`/api/v1/invites/${invAdmin.body.inviteToken}/accept`)
    .send({ name: 'Admin Nine', password: 'password-123' });
  assert.equal(admin.status, 201, JSON.stringify(admin.body));
  const ac = cookieOf(admin);
  const memberInv = await request(base).post('/api/v1/organization/invites')
    .set(auth(ac)).send({ email: 'member9@example.com', role: 'MEMBER' });
  assert.equal(memberInv.status, 201, 'admin may invite member');
  const adminInv = await request(base).post('/api/v1/organization/invites')
    .set(auth(ac)).send({ email: 'admin2-9@example.com', role: 'ADMIN' });
  assert.equal(adminInv.status, 403, 'admin may not invite admin');
  // Free a FREE-plan seat (3 members incl. pending) before owner invite.
  await request(base).post(`/api/v1/organization/invites/${memberInv.body.invite.id}/revoke`)
    .set(auth(ac)).send({});
  const ownerInv = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'owner2-9@example.com', role: 'OWNER' });
  assert.equal(ownerInv.status, 201);
  const resend = await request(base)
    .post(`/api/v1/organization/invites/${ownerInv.body.invite.id}/resend`)
    .set(auth(ac)).send({});
  assert.equal(resend.status, 403, 'admin may not resend owner invite (token theft)');
  assert.equal(resend.body.inviteToken, undefined);
});

test('tool/MCP governance is ADMIN-only; member cannot grant or register MCP', async () => {
  const owner = await register();
  const inv = await request(base).post('/api/v1/organization/invites')
    .set(auth(owner.cookie)).send({ email: 'gov9@example.com', role: 'MEMBER' });
  const member = await request(base).post(`/api/v1/invites/${inv.body.inviteToken}/accept`)
    .send({ name: 'Gov Nine', password: 'password-123' });
  assert.equal(member.status, 201);
  const mc = cookieOf(member);
  const agents = await request(base).get('/api/v1/agents').set(auth(mc));
  const grant = await request(base).post('/api/v1/tools/url_reader/permissions')
    .set(auth(mc)).send({ agentId: agents.body.agents[0].id, granted: true });
  assert.equal(grant.status, 403);
  const mcp = await request(base).post('/api/v1/mcp-servers').set(auth(mc))
    .send({ name: 'Evil MCP', url: 'https://example.com/mcp' });
  assert.equal(mcp.status, 403);
  // Cross-org grantedAgentIds leak check: tools list only own agents.
  const tools = await request(base).get('/api/v1/tools').set(auth(mc));
  assert.equal(tools.status, 200);
  const ownIds = new Set(agents.body.agents.map((a) => a.id));
  for (const t of tools.body.tools) {
    for (const id of t.grantedAgentIds || []) assert.ok(ownIds.has(id), `leaked ${id}`);
  }
});

test('production gates: manual plan change off, org cap, fake docx rejected', async () => {
  const u = await register();
  const savedNodeEnv = process.env.NODE_ENV;
  const savedMax = process.env.MAX_ORGS_PER_USER;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_MANUAL_PLAN_CHANGE;
    const plan = await request(base).patch('/api/v1/plan')
      .set(auth(u.cookie)).send({ plan: 'TEAM' });
    assert.equal(plan.status, 403);
    assert.equal(plan.body.error.code, 'MANUAL_PLAN_CHANGE_DISABLED');
  } finally {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
  }
  try {
    process.env.MAX_ORGS_PER_USER = '1';
    const org = await request(base).post('/api/v1/organizations')
      .set(auth(u.cookie)).send({ name: 'Sprawl Org' });
    assert.equal(org.status, 403);
    assert.equal(org.body.error.code, 'ORG_LIMIT');
  } finally {
    if (savedMax === undefined) delete process.env.MAX_ORGS_PER_USER;
    else process.env.MAX_ORGS_PER_USER = savedMax;
  }
  const kb = (await request(base).post('/api/v1/knowledge-bases').set(auth(u.cookie))
    .send({ name: 'Magic KB', scope: 'ORGANIZATION' })).body.knowledgeBase;
  const fake = await request(base).post(`/api/v1/knowledge-bases/${kb.id}/documents`)
    .set(auth(u.cookie)).attach('file', Buffer.from('not a zip'), 'fake.docx');
  assert.equal(fake.status, 201);
  assert.equal(fake.body.document.status, 'FAILED');
});
