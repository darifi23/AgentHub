// Phase 7 — Workflows: graph validation, engine (sequential/parallel/
// conditional/transform/approval/team), webhook + scheduler triggers,
// cancel/pause/resume, retry/failure policies, isolation, honesty.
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
const PG_PORT = 55442;
const DB_URL = `postgresql://agenthub:agenthub@127.0.0.1:${PG_PORT}/agenthub`;
process.env.DATABASE_URL = DB_URL;
process.env.JWT_SECRET = 'phase7-test-secret';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
for (const [env, file] of [
  ['PRISMA_SCHEMA_ENGINE_BINARY', 'schema-engine-debian-openssl-3.0.x'],
  ['PRISMA_QUERY_ENGINE_LIBRARY', 'libquery_engine-debian-openssl-3.0.x.so.node'],
]) {
  const p = path.join(serverDir, 'node_modules/@prisma/engines', file);
  if (fs.existsSync(p)) process.env[env] = p;
}

const state = { calls: [], failOnce: new Map(), concurrent: 0, maxConcurrent: 0 };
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
    const body = JSON.parse(options.body);
    const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
    state.calls.push(user);
    if (user.includes('FAIL_ONCE')) {
      const n = (state.failOnce.get(user) || 0) + 1;
      state.failOnce.set(user, n);
      if (n === 1) return json(500, { error: { message: 'provider down once' } });
    }
    if (user.includes('ALWAYS_FAIL')) return json(500, { error: { message: 'always down' } });
    if (user.includes('SLOW')) {
      state.concurrent += 1;
      state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 900);
          options.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      } finally { state.concurrent -= 1; }
    }
    return json(200, {
      choices: [{ message: { content: `OUT(${user.slice(0, 300)})` } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
  }
  return json(404, { error: 'not found' });
};

let pg; let server; let base; let prisma; let runSchedulerTick; let nextCronRun;
let evaluateExpression;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  const dataDir = `/tmp/agenthub-phase7-pg-${process.pid}`;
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
  ({ runSchedulerTick, nextCronRun, evaluateExpression } = await import('../src/lib/workflows.js'));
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
async function register() {
  seq += 1;
  const res = await request(base).post('/api/v1/auth/register').send({
    name: `P7 User ${seq}`, email: `p7-${seq}@example.com`,
    password: 'password123',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return {
    token: res.headers['set-cookie'][0].split(';')[0],
    user: res.body.user, org: res.body.organization,
  };
}
const auth = (t) => (t.includes('=') ? { Cookie: t } : { Authorization: `Bearer ${t}` });
async function connectProvider(token) {
  const res = await request(base).post('/api/v1/providers/openrouter/connect')
    .set(auth(token)).send({ apiKey: 'good-key-ABCD' });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  const def = await request(base).patch('/api/v1/providers/default')
    .set(auth(token)).send({ providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini' });
  assert.equal(def.status, 200, JSON.stringify(def.body));
}
async function agentsByName(token) {
  const res = await request(base).get('/api/v1/agents?limit=50').set(auth(token));
  assert.equal(res.status, 200);
  return Object.fromEntries(res.body.agents.map((a) => [a.name, a]));
}
const node = (key, type, config = {}, label = key) => ({
  key, type, label, config, position: { x: 0, y: 0 },
});
const edge = (from, to, branch) => ({
  id: `${from}->${to}${branch === undefined ? '' : `:${branch}`}`,
  from, to, ...(branch === undefined ? {} : { branch }),
});
async function createWorkflow(token, name, definition) {
  const res = await request(base).post('/api/v1/workflows').set(auth(token))
    .send({ name, description: '', definition });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.workflow;
}
async function runWorkflow(token, workflowId, input = {}) {
  const res = await request(base).post(`/api/v1/workflows/${workflowId}/run`)
    .set(auth(token)).send({ input });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.run;
}
async function waitRun(token, runId, statuses, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let run;
  while (Date.now() < deadline) {
    const res = await request(base).get(`/api/v1/workflow-runs/${runId}`).set(auth(token));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    run = res.body.run;
    if (statuses.includes(run.status)) return run;
    await sleep(120);
  }
  throw new Error(`run ${runId} stuck in ${run?.status}`);
}
const TERMINAL = ['COMPLETED', 'FAILED', 'CANCELLED'];

test('graph validation rejects cycle, no trigger, unreachable, bad config', async () => {
  const { token } = await register();
  const bad = async (definition, pattern) => {
    const res = await request(base).post('/api/v1/workflows').set(auth(token))
      .send({ name: 'bad', definition });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.error.code, 'WORKFLOW_INVALID');
    assert.match(JSON.stringify(res.body.error.details), pattern);
  };
  // Cycle
  await bad({
    nodes: [node('t', 'manual_trigger'), node('a', 'transform', { operation: 'template', template: 'x' }),
      node('b', 'transform', { operation: 'template', template: 'y' }), node('o', 'output')],
    edges: [edge('t', 'a'), edge('a', 'b'), edge('b', 'a'), edge('b', 'o')],
  }, /cycle/i);
  // No trigger
  await bad({
    nodes: [node('a', 'transform', { operation: 'template', template: 'x' }), node('o', 'output')],
    edges: [edge('a', 'o')],
  }, /exactly one trigger/i);
  // Unreachable (orphan with incoming from unreachable node)
  await bad({
    nodes: [node('t', 'manual_trigger'), node('o', 'output'),
      node('x', 'transform', { operation: 'template', template: 'x' }),
      node('y', 'transform', { operation: 'template', template: 'y' })],
    edges: [edge('t', 'o'), edge('x', 'y'), edge('y', 'x')],
  }, /unreachable|cycle/i);
  // Bad configs: cron, expression, agent without id, conditional edge w/o branch
  await bad({
    nodes: [node('t', 'scheduled_trigger', { cron: 'not a cron' }), node('o', 'output')],
    edges: [edge('t', 'o')],
  }, /cron/i);
  await bad({
    nodes: [node('t', 'manual_trigger'), node('c', 'conditional', { expression: 'input.x >> 1' }),
      node('o', 'output')],
    edges: [edge('t', 'c'), edge('c', 'o', true)],
  }, /expression/i);
  await bad({
    nodes: [node('t', 'manual_trigger'), node('a', 'agent', { promptTemplate: 'hi' }),
      node('o', 'output')],
    edges: [edge('t', 'a'), edge('a', 'o')],
  }, /agent/i);
  await bad({
    nodes: [node('t', 'manual_trigger'),
      node('c', 'conditional', { expression: 'input.x > 1' }), node('o', 'output')],
    edges: [edge('t', 'c'), edge('c', 'o')],
  }, /branch/i);
  // Expression evaluator units (no eval)
  assert.equal(evaluateExpression('input.amount > 100 AND input.name contains "ab"',
    { input: { amount: 150, name: 'xabx' }, nodes: {}, variables: {} }), true);
  assert.equal(evaluateExpression('NOT (input.amount <= 100)',
    { input: { amount: 50 }, nodes: {}, variables: {} }), false);
  assert.throws(() => evaluateExpression('process.exit()',
    { input: {}, nodes: {}, variables: {} }));
});

test('sequential agent chain passes variables and links usage', async () => {
  const { token } = await register();
  await connectProvider(token);
  const agents = await agentsByName(token);
  const wf = await createWorkflow(token, 'Chain', {
    nodes: [
      node('t', 'manual_trigger'),
      node('first', 'agent', { agentId: agents.Nadia.id, promptTemplate: 'Research {{input.topic}}' }),
      node('second', 'agent', {
        agentId: agents.Karim.id,
        promptTemplate: 'Write from: {{node.first.output.text}}',
      }),
      node('o', 'output', { template: 'Final: {{node.second.output.text}}' }),
    ],
    edges: [edge('t', 'first'), edge('first', 'second'), edge('second', 'o')],
  });
  const before = state.calls.length;
  const run = await runWorkflow(token, wf.id, { topic: 'COD Morocco' });
  const done = await waitRun(token, run.id, TERMINAL);
  assert.equal(done.status, 'COMPLETED', JSON.stringify(done.error));
  assert.match(done.finalOutput, /Final: OUT\(Write from: OUT\(Research COD Morocco\)\)/);
  assert.equal(state.calls.length - before, 2);
  const usage = await prisma.usageRecord.findMany({
    where: { workflowExecutionId: run.id },
  });
  assert.equal(usage.length, 2);
  assert.equal(done.usage.calls, 2);
  assert.ok(done.events.some((e) => e.type === 'workflow.completed'));
});

test('parallel branches run concurrently and merge into output', async () => {
  const { token } = await register();
  await connectProvider(token);
  const agents = await agentsByName(token);
  state.maxConcurrent = 0;
  const wf = await createWorkflow(token, 'Parallel', {
    nodes: [
      node('t', 'manual_trigger'),
      node('a', 'agent', { agentId: agents.Nadia.id, promptTemplate: 'SLOW branch A {{input.x}}' }),
      node('b', 'agent', { agentId: agents.Salma.id, promptTemplate: 'SLOW branch B {{input.x}}' }),
      node('o', 'output', { template: 'A={{node.a.output.text}} B={{node.b.output.text}}' }),
    ],
    edges: [edge('t', 'a'), edge('t', 'b'), edge('a', 'o'), edge('b', 'o')],
    settings: { maxParallel: 2 },
  });
  const run = await runWorkflow(token, wf.id, { x: '1' });
  const done = await waitRun(token, run.id, TERMINAL);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.match(done.finalOutput, /branch A/);
  assert.match(done.finalOutput, /branch B/);
  assert.ok(state.maxConcurrent >= 2, `maxConcurrent=${state.maxConcurrent}`);
});

test('conditional routes true and false branches', async () => {
  const { token } = await register();
  const wf = await createWorkflow(token, 'Cond', {
    nodes: [
      node('t', 'manual_trigger'),
      node('c', 'conditional', { expression: 'input.amount > 100' }),
      node('big', 'transform', { operation: 'template', template: 'BIG {{input.amount}}' }),
      node('small', 'transform', { operation: 'template', template: 'small {{input.amount}}' }),
      node('o', 'output', { template: '{{node.big.output.text}}{{node.small.output.text}}' }),
    ],
    edges: [edge('t', 'c'), edge('c', 'big', true), edge('c', 'small', false),
      edge('big', 'o'), edge('small', 'o')],
  });
  const r1 = await waitRun(token, (await runWorkflow(token, wf.id, { amount: 150 })).id, TERMINAL);
  assert.equal(r1.status, 'COMPLETED', r1.error || '');
  assert.equal(r1.finalOutput, 'BIG 150');
  assert.equal(r1.nodeRuns.find((n) => n.nodeKey === 'small').status, 'SKIPPED');
  const r2 = await waitRun(token, (await runWorkflow(token, wf.id, { amount: 50 })).id, TERMINAL);
  assert.equal(r2.finalOutput, 'small 50');
  assert.equal(r2.nodeRuns.find((n) => n.nodeKey === 'big').status, 'SKIPPED');
});

test('transform operations: pick, map, concat, json parse/stringify', async () => {
  const { token } = await register();
  const wf = await createWorkflow(token, 'Transforms', {
    nodes: [
      node('t', 'manual_trigger'),
      node('pick', 'transform', { operation: 'pick', path: 'input.user.name' }),
      node('map', 'transform', {
        operation: 'map',
        mapping: { greeting: 'Hello {{node.pick.output.text}}', city: '{{input.user.city}}' },
      }),
      node('str', 'transform', { operation: 'json_stringify', path: 'node.map.output.value' }),
      node('parse', 'transform', { operation: 'json_parse', path: 'node.str.output.text' }),
      node('cat', 'transform', {
        operation: 'concat', separator: ' / ',
        templates: ['{{node.parse.output.value.greeting}}', '{{node.parse.output.value.city}}'],
      }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'pick'), edge('pick', 'map'), edge('map', 'str'),
      edge('str', 'parse'), edge('parse', 'cat'), edge('cat', 'o')],
  });
  const run = await runWorkflow(token, wf.id, { user: { name: 'Waha', city: 'Agadir' } });
  const done = await waitRun(token, run.id, TERMINAL);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.equal(done.finalOutput, 'Hello Waha / Agadir');
});

test('human approval pauses, approve resumes, reject fails honestly', async () => {
  const { token } = await register();
  const def = {
    nodes: [
      node('t', 'manual_trigger'),
      node('gate', 'human_approval', { message: 'Approve this?' }),
      node('o', 'output', { template: 'Approved: {{node.gate.output.comment}}' }),
    ],
    edges: [edge('t', 'gate'), edge('gate', 'o')],
  };
  const wf = await createWorkflow(token, 'Approval', def);
  const run = await runWorkflow(token, wf.id, {});
  const waiting = await waitRun(token, run.id, ['WAITING_APPROVAL']);
  assert.equal(waiting.nodeRuns.find((n) => n.nodeKey === 'gate').status, 'WAITING_APPROVAL');
  const approve = await request(base)
    .post(`/api/v1/workflow-runs/${run.id}/nodes/gate/approve`).set(auth(token))
    .send({ approve: true, comment: 'go ahead' });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  const done = await waitRun(token, run.id, TERMINAL);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.equal(done.finalOutput, 'Approved: go ahead');

  const run2 = await runWorkflow(token, wf.id, {});
  await waitRun(token, run2.id, ['WAITING_APPROVAL']);
  await request(base).post(`/api/v1/workflow-runs/${run2.id}/nodes/gate/approve`)
    .set(auth(token)).send({ approve: false, comment: 'no budget' });
  const rejected = await waitRun(token, run2.id, TERMINAL);
  assert.equal(rejected.status, 'FAILED');
  assert.match(rejected.error, /APPROVAL_REJECTED/);
  assert.equal(rejected.nodeRuns.find((n) => n.nodeKey === 'o').status, 'SKIPPED');
});

test('webhook trigger: token auth, idempotency, HMAC, rotation', async () => {
  const { token } = await register();
  const wf = await createWorkflow(token, 'Hook', {
    nodes: [
      node('t', 'webhook_trigger', {}),
      node('x', 'transform', { operation: 'template', template: 'Hook {{input.name}}' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'x'), edge('x', 'o')],
  });
  // Disabled webhook refuses.
  let res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .send({ name: 'early' });
  assert.equal(res.status, 401);
  const enable = await request(base).post(`/api/v1/workflows/${wf.id}/enable`)
    .set(auth(token)).send({});
  assert.equal(enable.status, 200, JSON.stringify(enable.body));
  const hookToken = enable.body.webhookToken;
  assert.ok(hookToken?.startsWith('whk_'));
  assert.equal(enable.body.workflow.webhookTokenHash, undefined);
  const stored = await prisma.workflow.findUnique({ where: { id: wf.id } });
  assert.notEqual(stored.webhookTokenHash, hookToken);
  assert.equal(stored.webhookTokenHash,
    crypto.createHash('sha256').update(hookToken).digest('hex'));
  // Wrong token.
  res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set('x-workflow-token', 'whk_wrong').send({ name: 'x' });
  assert.equal(res.status, 401);
  // Correct + idempotency.
  res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set('x-workflow-token', hookToken).set('idempotency-key', 'order-1')
    .send({ name: 'Waha' });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const runId = res.body.runId;
  res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set('x-workflow-token', hookToken).set('idempotency-key', 'order-1')
    .send({ name: 'Waha' });
  assert.equal(res.status, 200);
  assert.equal(res.body.runId, runId);
  assert.equal(res.body.duplicate, true);
  const done = await waitRun(token, runId, TERMINAL);
  assert.equal(done.finalOutput, 'Hook Waha');
  // HMAC secret: unsigned now rejected, signed accepted.
  const secretRes = await request(base)
    .post(`/api/v1/workflows/${wf.id}/webhook/secret`).set(auth(token))
    .send({ generate: true });
  assert.equal(secretRes.status, 200, JSON.stringify(secretRes.body));
  const secret = secretRes.body.webhookSecret;
  assert.ok(secret.startsWith('whsec_'));
  res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set('x-workflow-token', hookToken).send({ name: 'unsigned' });
  assert.equal(res.status, 401);
  const body = { name: 'signed' };
  const sig = `sha256=${crypto.createHmac('sha256', secret)
    .update(JSON.stringify(body)).digest('hex')}`;
  res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set('x-workflow-token', hookToken).set('x-agenthub-signature', sig).send(body);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  // Rotation invalidates old token.
  const rotate = await request(base)
    .post(`/api/v1/workflows/${wf.id}/webhook/rotate-token`).set(auth(token)).send({});
  assert.equal(rotate.status, 200);
  res = await request(base).post(`/api/v1/webhooks/workflows/${wf.id}`)
    .set('x-workflow-token', hookToken).send({ name: 'old' });
  assert.equal(res.status, 401);
});

test('scheduled trigger: nextRun computed, due claim fires once (injected clock)', async () => {
  // Cron units incl. timezone.
  assert.equal(
    nextCronRun('0 9 * * *', 'UTC', new Date('2026-12-13T10:00:00Z')).toISOString(),
    '2026-12-14T09:00:00.000Z');
  assert.equal(
    nextCronRun('0 9 * * *', 'Africa/Casablanca', new Date('2026-06-13T10:00:00Z')).toISOString(),
    '2026-06-14T08:00:00.000Z');
  assert.equal(
    nextCronRun('*/15 * * * *', 'UTC', new Date('2026-12-13T10:07:00Z')).toISOString(),
    '2026-12-13T10:15:00.000Z');

  const { token } = await register();
  const wf = await createWorkflow(token, 'Daily', {
    nodes: [
      node('t', 'scheduled_trigger', { cron: '0 9 * * *', timezone: 'Africa/Casablanca' }),
      node('x', 'transform', { operation: 'template', template: 'Daily digest' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'x'), edge('x', 'o')],
  });
  const enable = await request(base).post(`/api/v1/workflows/${wf.id}/enable`)
    .set(auth(token)).send({});
  assert.equal(enable.status, 200);
  assert.ok(enable.body.workflow.nextRunAt, 'nextRunAt shown');
  // Force due, then two concurrent ticks must fire exactly one run.
  await prisma.workflow.update({
    where: { id: wf.id }, data: { nextRunAt: new Date(Date.now() - 60000) },
  });
  const now = new Date();
  const [t1, t2] = await Promise.all([
    runSchedulerTick(now, { fetchImpl: mockFetch }),
    runSchedulerTick(now, { fetchImpl: mockFetch }),
  ]);
  assert.equal(t1.fired.length + t2.fired.length, 1);
  const runs = await prisma.workflowExecution.findMany({ where: { workflowId: wf.id } });
  assert.equal(runs.length, 1);
  const done = await waitRun(token, runs[0].id, TERMINAL);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.equal(done.finalOutput, 'Daily digest');
  const afterRow = await prisma.workflow.findUnique({ where: { id: wf.id } });
  assert.ok(afterRow.nextRunAt > now, 'nextRunAt advanced');
  // Disabled schedule does not fire.
  await request(base).post(`/api/v1/workflows/${wf.id}/disable`).set(auth(token)).send({});
  await prisma.workflow.update({
    where: { id: wf.id }, data: { nextRunAt: new Date(Date.now() - 60000) },
  });
  const tick = await runSchedulerTick(new Date(), { fetchImpl: mockFetch });
  assert.equal(tick.fired.length, 0);
});

test('team_execution node runs a Phase 5 execution and waits', async () => {
  const { token } = await register();
  await connectProvider(token);
  const agents = await agentsByName(token);
  const teamRes = await request(base).post('/api/v1/teams').set(auth(token)).send({
    name: 'Launch team',
    memberAgentIds: [agents.Nadia.id, agents.Karim.id],
    leaderAgentId: agents.Nadia.id,
  });
  assert.equal(teamRes.status, 201, JSON.stringify(teamRes.body));
  const team = teamRes.body.team;
  const wf = await createWorkflow(token, 'Team wf', {
    nodes: [
      node('t', 'manual_trigger'),
      node('team', 'team_execution', {
        teamId: team.id, mode: 'sequential',
        objectiveTemplate: 'Launch {{input.product}}',
        maxAgentCalls: 4,
      }),
      node('o', 'output', { template: 'Team result: {{node.team.output.text}}' }),
    ],
    edges: [edge('t', 'team'), edge('team', 'o')],
  });
  const run = await runWorkflow(token, wf.id, { product: 'BaloBali' });
  const done = await waitRun(token, run.id, TERMINAL, 60000);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.match(done.finalOutput, /Team result:/);
  const teamNode = done.nodeRuns.find((n) => n.nodeKey === 'team');
  assert.ok(teamNode.executionId, 'linked Phase 5 execution');
  const execution = await prisma.execution.findUnique({ where: { id: teamNode.executionId } });
  assert.equal(execution.status, 'COMPLETED');
  assert.ok(done.usage.calls >= 2, `usage calls ${done.usage.calls}`);
});

test('cancel, pause and resume control a running workflow', async () => {
  const { token } = await register();
  await connectProvider(token);
  const agents = await agentsByName(token);
  const wf = await createWorkflow(token, 'Slow chain', {
    nodes: [
      node('t', 'manual_trigger'),
      node('a', 'agent', { agentId: agents.Nadia.id, promptTemplate: 'SLOW first' }),
      node('b', 'agent', { agentId: agents.Karim.id, promptTemplate: 'second step' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'a'), edge('a', 'b'), edge('b', 'o')],
  });
  // Pause: takes effect between nodes.
  const run = await runWorkflow(token, wf.id, {});
  await sleep(250);
  const pause = await request(base).post(`/api/v1/workflow-runs/${run.id}/pause`)
    .set(auth(token)).send({});
  assert.equal(pause.status, 200, JSON.stringify(pause.body));
  const paused = await waitRun(token, run.id, ['PAUSED'], 15000);
  assert.equal(paused.nodeRuns.find((n) => n.nodeKey === 'a').status, 'COMPLETED');
  assert.equal(paused.nodeRuns.find((n) => n.nodeKey === 'b').status, 'PENDING');
  await request(base).post(`/api/v1/workflow-runs/${run.id}/resume`)
    .set(auth(token)).send({});
  const done = await waitRun(token, run.id, TERMINAL);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  // Cancel: aborts the slow node.
  const run2 = await runWorkflow(token, wf.id, {});
  await sleep(250);
  const cancel = await request(base).post(`/api/v1/workflow-runs/${run2.id}/cancel`)
    .set(auth(token)).send({});
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const cancelled = await waitRun(token, run2.id, TERMINAL, 15000);
  assert.equal(cancelled.status, 'CANCELLED');
});

test('retry succeeds after transient failure; failure policies stop/continue', async () => {
  const { token } = await register();
  await connectProvider(token);
  const agents = await agentsByName(token);
  const retryWf = await createWorkflow(token, 'Retry', {
    nodes: [
      node('t', 'manual_trigger'),
      node('a', 'agent', {
        agentId: agents.Nadia.id, promptTemplate: 'FAIL_ONCE please',
        maxRetries: 2, retryBackoffMs: 50,
      }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'a'), edge('a', 'o')],
  });
  const r1 = await waitRun(token, (await runWorkflow(token, retryWf.id, {})).id, TERMINAL);
  assert.equal(r1.status, 'COMPLETED', r1.error || '');
  assert.equal(r1.nodeRuns.find((n) => n.nodeKey === 'a').attempts, 2);

  const continueWf = await createWorkflow(token, 'Continue', {
    nodes: [
      node('t', 'manual_trigger'),
      node('a', 'agent', {
        agentId: agents.Nadia.id, promptTemplate: 'ALWAYS_FAIL now',
        failurePolicy: 'continue',
      }),
      node('x', 'transform', { operation: 'template', template: 'fallback output' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'a'), edge('a', 'x'), edge('x', 'o')],
  });
  const r2 = await waitRun(token, (await runWorkflow(token, continueWf.id, {})).id, TERMINAL);
  assert.equal(r2.status, 'COMPLETED', r2.error || '');
  assert.equal(r2.finalOutput, 'fallback output');
  assert.equal(r2.nodeRuns.find((n) => n.nodeKey === 'a').status, 'FAILED');

  const stopWf = await createWorkflow(token, 'Stop', {
    nodes: [
      node('t', 'manual_trigger'),
      node('a', 'agent', { agentId: agents.Nadia.id, promptTemplate: 'ALWAYS_FAIL stop' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'a'), edge('a', 'o')],
  });
  const r3 = await waitRun(token, (await runWorkflow(token, stopWf.id, {})).id, TERMINAL);
  assert.equal(r3.status, 'FAILED');
  assert.match(r3.error, /PROVIDER_DOWN|always down/);
  // Manual retry of the failed node re-runs it (still fails honestly).
  await request(base).post(`/api/v1/workflow-runs/${r3.id}/nodes/a/retry`)
    .set(auth(token)).send({});
  const r3b = await waitRun(token, r3.id, TERMINAL);
  assert.equal(r3b.status, 'FAILED');
});

test('org isolation, viewer read-only, duplicate/version snapshot', async () => {
  const a = await register();
  const b = await register();
  const wf = await createWorkflow(a.token, 'Private wf', {
    nodes: [
      node('t', 'manual_trigger'),
      node('x', 'transform', { operation: 'template', template: 'v1 {{input.x}}' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'x'), edge('x', 'o')],
  });
  // Cross-org read/write/run are 404.
  for (const [method, url, body] of [
    ['get', `/api/v1/workflows/${wf.id}`, undefined],
    ['post', `/api/v1/workflows/${wf.id}/run`, { input: {} }],
    ['post', `/api/v1/workflows/${wf.id}/enable`, {}],
    ['delete', `/api/v1/workflows/${wf.id}`, undefined],
  ]) {
    const res = await request(base)[method](url).set(auth(b.token)).send(body);
    assert.equal(res.status, 404, `${method} ${url} -> ${res.status}`);
  }
  // Viewer in org A cannot write.
  await prisma.user.create({
    data: {
      name: 'Viewer', email: `viewer-${seq}@example.com`,
      passwordHash: 'x',
      memberships: { create: { organizationId: a.org.id, role: 'VIEWER' } },
    },
  });
  const { signToken } = await import('../src/middleware/auth.js');
  const viewer = await prisma.user.findUnique({ where: { email: `viewer-${seq}@example.com` } });
  const viewerToken = signToken(viewer, a.org.id);
  const list = await request(base).get('/api/v1/workflows').set(auth(viewerToken));
  assert.equal(list.status, 200);
  const denied = await request(base).post('/api/v1/workflows').set(auth(viewerToken))
    .send({ name: 'nope', definition: wf.definition });
  assert.equal(denied.status, 403);
  const deniedRun = await request(base).post(`/api/v1/workflows/${wf.id}/run`)
    .set(auth(viewerToken)).send({ input: {} });
  assert.equal(deniedRun.status, 403);
  // Duplicate + version snapshot/restore.
  const dup = await request(base).post(`/api/v1/workflows/${wf.id}/duplicate`)
    .set(auth(a.token)).send({});
  assert.equal(dup.status, 201);
  assert.equal(dup.body.workflow.status, 'DRAFT');
  const patch = await request(base).patch(`/api/v1/workflows/${wf.id}`)
    .set(auth(a.token)).send({
      definition: {
        nodes: [
          node('t', 'manual_trigger'),
          node('x', 'transform', { operation: 'template', template: 'v2 {{input.x}}' }),
          node('o', 'output'),
        ],
        edges: [edge('t', 'x'), edge('x', 'o')],
      },
    });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.equal(patch.body.workflow.version, 2);
  const versions = await request(base).get(`/api/v1/workflows/${wf.id}/versions`)
    .set(auth(a.token));
  assert.equal(versions.body.versions.length, 2);
  const restore = await request(base)
    .post(`/api/v1/workflows/${wf.id}/versions/1/restore`).set(auth(a.token)).send({});
  assert.equal(restore.status, 200, JSON.stringify(restore.body));
  assert.equal(restore.body.workflow.version, 3);
  const run = await runWorkflow(a.token, wf.id, { x: 'hi' });
  const done = await waitRun(a.token, run.id, TERMINAL);
  assert.equal(done.finalOutput, 'v1 hi');
});

test('no-provider agent node fails honestly; transform-only works without provider', async () => {
  const { token } = await register(); // no provider connected
  const agents = await agentsByName(token);
  const wf = await createWorkflow(token, 'Needs AI', {
    nodes: [
      node('t', 'manual_trigger'),
      node('a', 'agent', { agentId: agents.Nadia.id, promptTemplate: 'hello' }),
      node('o', 'output'),
    ],
    edges: [edge('t', 'a'), edge('a', 'o')],
  });
  const callsBefore = state.calls.length;
  const run = await runWorkflow(token, wf.id, {});
  const done = await waitRun(token, run.id, TERMINAL);
  assert.equal(done.status, 'FAILED');
  assert.match(done.error, /NO_PROVIDER_SELECTED/);
  assert.equal(state.calls.length, callsBefore, 'no provider call made');
  const usage = await prisma.usageRecord.count({ where: { workflowExecutionId: run.id } });
  assert.equal(usage, 0);
  // Health reports current phase.
  const health = await request(base).get('/health');
  assert.equal(health.body.phase, 9);
});
