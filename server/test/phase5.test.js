// Phase 5 Orchestration tests. Real HTTP server, mocked provider fetch,
// embedded PostgreSQL. The mock is a deterministic stand-in for the
// provider HTTP API only — planning, DAG execution, budgets, cancel /
// pause / retry and usage recording are the real engine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { embeddedPgInitdbFlags } from '../scripts/pg-locale.mjs';

const GOOD_KEY = 'good-key-ABCD';
const state = {
  calls: [], concurrent: 0, maxConcurrent: 0,
  failOnce: new Map(), failAlways: false,
};
const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sleepAbortable = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
  }
});

async function mockFetch(url, opts = {}) {
  const u = new URL(url);
  const body = opts.body ? JSON.parse(opts.body) : {};
  const key = (opts.headers?.Authorization || '').replace('Bearer ', '');
  if (u.hostname !== 'openrouter.ai') return json(404, { error: { message: `unmocked ${url}` } });
  if (key !== GOOD_KEY) return json(401, { error: { message: 'Invalid API key provided' } });
  if (u.pathname.endsWith('/auth/key')) return json(200, { data: { label: 'test key' } });
  if (u.pathname.endsWith('/models')) {
    return json(200, { data: [
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', context_length: 128000,
        pricing: { prompt: '0.00000015', completion: '0.0000006' } },
    ] });
  }
  if (!u.pathname.endsWith('/chat/completions')) {
    return json(404, { error: { message: `unmocked ${url}` } });
  }
  const system = body.messages?.find((m) => m.role === 'system')?.content || '';
  const user = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
  state.calls.push({ system, user });
  state.concurrent += 1;
  state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
  try {
    if (system.includes('orchestrator planner')) {
      const agents = JSON.parse(user.split('Available agents (JSON):\n')[1]);
      const byName = (name) => agents.find((a) => a.name === name)?.id || agents[0].id;
      const plan = {
        summary: 'Research then write',
        subtasks: [
          { key: 'research', title: 'Research the market', instruction: 'RESEARCH_STEP gather facts',
            agentId: byName('Nadia'), dependsOn: [] },
          { key: 'write', title: 'Write the copy', instruction: 'WRITE_STEP use research',
            agentId: byName('Karim'), dependsOn: ['research'] },
        ],
      };
      return json(200, {
        choices: [{ message: { content: JSON.stringify(plan) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 30, cost: 0.00001 },
      });
    }
    const title = ([...user.matchAll(/Your subtask: (.+)/g)].at(-1)?.[1] || 'task').trim();
    if (user.includes('SLOW800')) await sleepAbortable(800, opts.signal);
    else if (user.includes('SLOW400')) await sleepAbortable(400, opts.signal);
    else if (user.includes('SLOW150')) await sleepAbortable(150, opts.signal);
    if (user.includes('FAIL_ALWAYS') && state.failAlways) {
      return json(429, { error: { message: 'Rate limit exceeded' } });
    }
    if (user.includes('FAIL_ONCE')) {
      const n = (state.failOnce.get(title) || 0) + 1;
      state.failOnce.set(title, n);
      if (n === 1) return json(429, { error: { message: 'Rate limit exceeded' } });
    }
    const sawDep = user.includes('Outputs from prerequisite subtasks');
    const depSnippet = sawDep ? user.split('Outputs from prerequisite subtasks:\n')[1].slice(0, 120) : '';
    const text = `OUTPUT[${title}]${sawDep ? ` SAW_DEP:${depSnippet}` : ''}`;
    let usage = { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 };
    if (user.includes('EXPENSIVE')) usage = { prompt_tokens: 10, completion_tokens: 5, cost: 5 };
    if (user.includes('MANYTOKENS')) usage = { prompt_tokens: 5000, completion_tokens: 5000, cost: 0.001 };
    if (user.includes('UNKNOWNUSAGE')) usage = {};
    return json(200, {
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage,
    });
  } finally {
    state.concurrent -= 1;
  }
}

let pg = null, server, io, prisma;
const PORT = 55437;
before(async () => {
  if (!process.env.DATABASE_URL) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-pg5-'));
    pg = new EmbeddedPostgres({
      databaseDir: dir, user: 'agenthub', password: 'agenthub', port: PORT,
      persistent: false, initdbFlags: embeddedPgInitdbFlags(),
    });
    await pg.initialise(); await pg.start(); await pg.createDatabase('agenthub_test5');
    process.env.DATABASE_URL = `postgresql://agenthub:agenthub@localhost:${PORT}/agenthub_test5`;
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
  const { attachRealtime } = await import('../src/lib/realtime.js');
  server = http.createServer(createApp({ fetchImpl: mockFetch }));
  io = attachRealtime(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ({ prisma } = await import('../src/lib/prisma.js'));
});
after(async () => {
  io?.close();
  await new Promise((resolve) => server?.close(resolve));
  await prisma?.$disconnect();
  await pg?.stop();
});

async function register(email) {
  const res = await request(server).post('/api/v1/auth/register')
    .send({ email, password: 'password123', name: 'Waha' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { cookie: res.headers['set-cookie'][0].split(';')[0], orgId: res.body.organization.id };
}
const get = (cookie, url) => request(server).get(url).set('Cookie', cookie);
const post = (cookie, url, body = {}) => request(server).post(url).set('Cookie', cookie).send(body);
const patch = (cookie, url, body = {}) => request(server).patch(url).set('Cookie', cookie).send(body);

async function setupOrg(email) {
  const { cookie, orgId } = await register(email);
  const connect = await post(cookie, '/api/v1/providers/openrouter/connect', { apiKey: GOOD_KEY });
  assert.ok([200,201].includes(connect.status), JSON.stringify(connect.body));
  const def = await patch(cookie, '/api/v1/providers/default',
    { providerSlug: 'openrouter', modelSlug: 'openai/gpt-4o-mini' });
  assert.equal(def.status, 200, JSON.stringify(def.body));
  const agentsRes = await get(cookie, '/api/v1/agents?limit=50');
  const agents = Object.fromEntries(agentsRes.body.agents.map((a) => [a.name, a]));
  return { cookie, orgId, agents };
}
async function poll(cookie, id, statuses, timeoutMs = 15000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    const res = await get(cookie, `/api/v1/executions/${id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    last = res.body.execution;
    if (statuses.includes(last.status)) return last;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`execution ${id} stuck at ${last?.status} (wanted ${statuses})`);
}

test('sequential: order enforced, output passed to dependent, usage totals', async () => {
  const { cookie, agents } = await setupOrg('seq@test.dev');
  const before = state.calls.length;
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'sequential', objective: 'Launch a COD product page',
    subtasks: [
      { key: 'a', title: 'Positioning', instruction: 'STEP_A positioning', agentId: agents.Omar.id },
      { key: 'b', title: 'Copy', instruction: 'STEP_B copy', agentId: agents.Karim.id, dependsOn: ['a'] },
    ],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', JSON.stringify(done.error));
  assert.deepEqual(done.tasks.map((t) => t.status), ['COMPLETED', 'COMPLETED']);
  assert.match(done.tasks[1].output.text, /SAW_DEP:.*OUTPUT\[Positioning\]/s);
  assert.match(done.finalOutput, /## Positioning/);
  assert.match(done.finalOutput, /## Copy/);
  assert.equal(done.usage.calls, 2);
  assert.equal(done.usage.totalTokens, 30);
  assert.ok(done.usage.estimatedCost > 0);
  assert.equal(done.agentCallsUsed, 2);
  const calls = state.calls.slice(before);
  assert.match(calls[0].user, /STEP_A/);
  assert.match(calls[1].user, /STEP_B/);
  assert.ok(done.events.some((e) => e.type === 'task.completed'));
});

test('parallel: independent subtasks run concurrently under the cap', async () => {
  const { cookie, agents } = await setupOrg('par@test.dev');
  state.maxConcurrent = 0;
  const started = Date.now();
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'parallel', objective: 'Three independent analyses', concurrency: 3,
    subtasks: ['Yassine', 'Salma', 'Mehdi'].map((name, i) => ({
      key: `p${i}`, title: `Analysis ${name}`, instruction: 'SLOW150 analyse',
      agentId: agents[name].id,
    })),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.ok(state.maxConcurrent >= 2, `maxConcurrent=${state.maxConcurrent}`);
  assert.ok(Date.now() - started < 1200, 'parallel should beat sequential 450ms+overhead');
});

test('manual DAG: cycle rejected, nothing created', async () => {
  const { cookie, agents } = await setupOrg('cycle@test.dev');
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'manual', objective: 'Cyclic plan',
    subtasks: [
      { key: 'a', title: 'A', instruction: 'do a', agentId: agents.Omar.id, dependsOn: ['b'] },
      { key: 'b', title: 'B', instruction: 'do b', agentId: agents.Karim.id, dependsOn: ['a'] },
    ],
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'PLAN_CYCLE');
  const list = await get(cookie, '/api/v1/executions');
  assert.equal(list.body.executions.length, 0);
});

test('autonomous: plan preview, edit, approval gate, compile deliverable', async () => {
  const { cookie } = await setupOrg('auto@test.dev');
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'autonomous', objective: 'Research and write a landing page for a ruffle abaya',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const exec = res.body.execution;
  assert.equal(exec.status, 'WAITING_APPROVAL');
  assert.equal(exec.plan.subtasks.length, 2);
  assert.equal(exec.tasks.length, 3); // 2 subtasks + compile
  const start = await post(cookie, `/api/v1/executions/${exec.id}/start`);
  assert.equal(start.status, 409);
  assert.equal(start.body.error.code, 'APPROVAL_REQUIRED');
  const edited = exec.plan.subtasks.map((s) => s.key === 'write'
    ? { ...s, title: 'Write Darija copy' } : s);
  const edit = await patch(cookie, `/api/v1/executions/${exec.id}/plan`, { subtasks: edited });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const approve = await post(cookie, `/api/v1/executions/${exec.id}/approve`);
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  const done = await poll(cookie, exec.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.ok(done.tasks.every((t) => t.status === 'COMPLETED'));
  assert.match(done.finalOutput, /OUTPUT\[Review & compile/);
  assert.match(done.finalOutput, /SAW_DEP/);
  assert.equal(done.usage.calls, 4); // planner + 2 workers + compile
  assert.equal(done.agentCallsUsed, 4);
});

test('supervisor: team leader plans and compiles, workers execute', async () => {
  const { cookie, agents } = await setupOrg('sup@test.dev');
  const team = await post(cookie, '/api/v1/teams', {
    name: 'Growth', memberAgentIds: [agents.Sara.id, agents.Nadia.id, agents.Karim.id],
    leaderAgentId: agents.Sara.id,
  });
  assert.equal(team.status, 201, JSON.stringify(team.body));
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'supervisor', objective: 'SUPERVISOR_PLAN grow COD sales',
    teamId: team.body.team.id,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const exec = res.body.execution;
  assert.equal(exec.status, 'WAITING_APPROVAL');
  const compile = exec.tasks.find((t) => t.kind === 'compile');
  assert.equal(compile.assignedAgentId, agents.Sara.id);
  await post(cookie, `/api/v1/executions/${exec.id}/approve`);
  const done = await poll(cookie, exec.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.match(done.finalOutput, /OUTPUT\[Review & compile/);
});

test('budgets: call cap, token, cost and unknown-cost stops are honest', async () => {
  const { cookie, agents } = await setupOrg('budget@test.dev');
  // Call cap: 2 sequential subtasks, only 1 call allowed.
  let res = await post(cookie, '/api/v1/executions', {
    mode: 'sequential', objective: 'Budget calls', maxAgentCalls: 1,
    subtasks: [
      { key: 'a', title: 'First', instruction: 'one', agentId: agents.Omar.id },
      { key: 'b', title: 'Second', instruction: 'two', agentId: agents.Karim.id, dependsOn: ['a'] },
    ],
  });
  let done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'FAILED');
  assert.equal(done.errorCode, 'BUDGET_EXCEEDED');
  assert.equal(done.tasks.filter((t) => t.status === 'COMPLETED').length, 1);
  // Token budget.
  res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'MANYTOKENS please', agentId: agents.Mehdi.id,
    tokenBudget: 100,
  });
  done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'FAILED');
  assert.equal(done.errorCode, 'TOKEN_BUDGET_EXCEEDED');
  // Cost budget.
  res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'EXPENSIVE please', agentId: agents.Mehdi.id,
    costBudgetUsd: 1,
  });
  done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'FAILED');
  assert.equal(done.errorCode, 'COST_BUDGET_EXCEEDED');
  // Unknown usage under a cost budget: stop, never invent.
  res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'UNKNOWNUSAGE please', agentId: agents.Mehdi.id,
    costBudgetUsd: 10,
  });
  done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'FAILED');
  assert.equal(done.errorCode, 'COST_BUDGET_UNVERIFIABLE');
  assert.equal(done.usage.estimatedCost, null);
});

test('timeout: per-task timeout fails the task with TIMEOUT', async () => {
  const { cookie, agents } = await setupOrg('timeout@test.dev');
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'SLOW400 work', agentId: agents.Yassine.id,
    taskTimeoutMs: 100, maxRetries: 0, overallTimeoutMs: 5000,
  });
  const done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'FAILED');
  assert.match(done.tasks[0].error, /TIMEOUT/);
});

test('cancel mid-run aborts the call and frees the agent', async () => {
  const { cookie, agents } = await setupOrg('cancel@test.dev');
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'SLOW800 work', agentId: agents.Yassine.id,
    taskTimeoutMs: 10000,
  });
  const id = res.body.execution.id;
  await poll(cookie, id, ['RUNNING']);
  const cancel = await post(cookie, `/api/v1/executions/${id}/cancel`);
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const done = await poll(cookie, id, ['CANCELLED', 'COMPLETED', 'FAILED']);
  assert.equal(done.status, 'CANCELLED');
  assert.equal(done.tasks[0].status, 'CANCELLED');
  const agent = await prisma.agent.findUnique({ where: { id: agents.Yassine.id } });
  assert.equal(agent.status, 'AVAILABLE');
  assert.equal(agent.currentTaskId, null);
});

test('pause between steps, then resume to completion', async () => {
  const { cookie, agents } = await setupOrg('pause@test.dev');
  const res = await post(cookie, '/api/v1/executions', {
    mode: 'sequential', objective: 'Pausable work',
    subtasks: [
      { key: 'a', title: 'Slow first', instruction: 'SLOW400 first', agentId: agents.Omar.id },
      { key: 'b', title: 'Second', instruction: 'second', agentId: agents.Karim.id, dependsOn: ['a'] },
    ],
  });
  const id = res.body.execution.id;
  await poll(cookie, id, ['RUNNING']);
  const pause = await post(cookie, `/api/v1/executions/${id}/pause`);
  assert.equal(pause.status, 200, JSON.stringify(pause.body));
  const paused = await poll(cookie, id, ['PAUSED', 'COMPLETED']);
  assert.equal(paused.status, 'PAUSED');
  assert.equal(paused.tasks[0].status, 'COMPLETED');
  assert.equal(paused.tasks[1].status, 'PENDING');
  const resume = await post(cookie, `/api/v1/executions/${id}/resume`);
  assert.equal(resume.status, 200, JSON.stringify(resume.body));
  const done = await poll(cookie, id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
});

test('retry: automatic backoff retry and manual retry endpoint', async () => {
  const { cookie, agents } = await setupOrg('retry@test.dev');
  let res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'FAIL_ONCE flaky', agentId: agents.Lina.id,
    maxRetries: 2, retryBackoffMs: 10,
  });
  let done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  assert.equal(done.tasks[0].attempts, 2);
  state.failAlways = true;
  res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'FAIL_ALWAYS broken', agentId: agents.Lina.id,
    maxRetries: 0,
  });
  const id = res.body.execution.id;
  done = await poll(cookie, id, ['FAILED', 'COMPLETED']);
  assert.equal(done.status, 'FAILED');
  state.failAlways = false;
  const retry = await post(cookie, `/api/v1/executions/${id}/tasks/${done.tasks[0].id}/retry`);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  done = await poll(cookie, id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
});

test('approval gates: before execution and before compile', async () => {
  const { cookie, agents } = await setupOrg('approve@test.dev');
  let res = await post(cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'Needs approval', agentId: agents.Sara.id,
    requireApprovalBeforeExecution: true,
  });
  assert.equal(res.body.execution.status, 'WAITING_APPROVAL');
  const blocked = await post(cookie, `/api/v1/executions/${res.body.execution.id}/start`);
  assert.equal(blocked.status, 409);
  await post(cookie, `/api/v1/executions/${res.body.execution.id}/approve`);
  let done = await poll(cookie, res.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  // Compile gate on autonomous.
  res = await post(cookie, '/api/v1/executions', {
    mode: 'autonomous', objective: 'Plan then compile gate',
    requireApprovalBeforeCompile: true,
  });
  const id = res.body.execution.id;
  await post(cookie, `/api/v1/executions/${id}/approve`); // plan approval
  const waiting = await poll(cookie, id, ['WAITING_APPROVAL', 'COMPLETED', 'FAILED']);
  assert.equal(waiting.status, 'WAITING_APPROVAL');
  assert.equal(waiting.config.approvalStage, 'compile');
  assert.equal(waiting.tasks.find((t) => t.kind === 'compile').status, 'WAITING_APPROVAL');
  await post(cookie, `/api/v1/executions/${id}/approve`); // compile approval
  done = await poll(cookie, id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
});

test('idempotent create + double start never double-executes', async () => {
  const { cookie, agents } = await setupOrg('idem@test.dev');
  const body = {
    mode: 'individual', objective: 'UNIQUE_IDEM objective', agentId: agents.Yassine.id,
    idempotencyKey: 'idem-key-12345678',
  };
  const first = await post(cookie, '/api/v1/executions', body);
  const second = await post(cookie, '/api/v1/executions', body);
  assert.equal(first.body.execution.id, second.body.execution.id);
  await post(cookie, `/api/v1/executions/${first.body.execution.id}/start`);
  await post(cookie, `/api/v1/executions/${first.body.execution.id}/start`);
  const done = await poll(cookie, first.body.execution.id, ['COMPLETED', 'FAILED']);
  assert.equal(done.status, 'COMPLETED', done.error || '');
  const calls = state.calls.filter((c) => c.user.includes('UNIQUE_IDEM'));
  assert.equal(calls.length, 1);
});

test('org isolation, viewer role gate, no-provider honesty', async () => {
  const a = await setupOrg('iso-a@test.dev');
  const res = await post(a.cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'Private objective', agentId: a.agents.Sara.id,
  });
  const id = res.body.execution.id;
  const b = await setupOrg('iso-b@test.dev');
  assert.equal((await get(b.cookie, `/api/v1/executions/${id}`)).status, 404);
  assert.equal((await post(b.cookie, `/api/v1/executions/${id}/cancel`)).status, 404);
  await poll(a.cookie, id, ['COMPLETED', 'FAILED']);
  // Viewer cannot create executions.
  const viewer = await register('viewer@test.dev');
  await prisma.membership.updateMany({
    where: { organizationId: viewer.orgId }, data: { role: 'VIEWER' },
  });
  const agentsRes = await get(viewer.cookie, '/api/v1/agents?limit=5');
  const denied = await post(viewer.cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'Viewer attempt', agentId: agentsRes.body.agents[0].id,
  });
  assert.equal(denied.status, 403);
  // No provider connected: clear 409, nothing created, board empty.
  const fresh = await register('noprovider@test.dev');
  const freshAgents = await get(fresh.cookie, '/api/v1/agents?limit=5');
  const noProv = await post(fresh.cookie, '/api/v1/executions', {
    mode: 'individual', objective: 'Will not run', agentId: freshAgents.body.agents[0].id,
  });
  assert.equal(noProv.status, 409);
  assert.equal(noProv.body.error.code, 'NO_PROVIDER_SELECTED');
  const list = await get(fresh.cookie, '/api/v1/executions');
  assert.equal(list.body.executions.length, 0);
  const board = await get(fresh.cookie, '/api/v1/tasks');
  assert.equal(board.body.tasks.length, 0);
  assert.deepEqual(board.body.counts, {});
});
