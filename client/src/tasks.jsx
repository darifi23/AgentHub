// Phase 5 — Tasks / Orchestration UI. Objectives become real executions
// through the gateway; plan preview requires human approval for
// autonomous/supervisor modes; live updates arrive over Socket.IO
// (task:updated / execution:updated) with polling fallback while running.
import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { api } from './lib/api.js';
import { AgentAvatar, Markdown } from './agents.jsx';

const MODES = ['individual', 'manual', 'sequential', 'parallel', 'autonomous', 'supervisor'];
const TASK_STATUSES = ['PENDING', 'QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED'];
const STATUS_COLOR = {
  PENDING: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  QUEUED: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  RUNNING: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200',
  WAITING_APPROVAL: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  COMPLETED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  FAILED: 'bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-200',
  CANCELLED: 'bg-slate-300 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
  PAUSED: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
};
const badge = (t, prefix, status) => (
  <span className={`badge ${STATUS_COLOR[status] || STATUS_COLOR.PENDING}`}>
    {t[`${prefix}_${status}`] || status}
  </span>
);
const fmtCost = (t, v) => (v === null || v === undefined ? t.unknown : `$${Number(v).toFixed(6)}`);

function NewObjective({ t, agents, teams, onCreated }) {
  const [mode, setMode] = useState('autonomous');
  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [teamId, setTeamId] = useState('');
  const [supervisorAgentId, setSupervisorAgentId] = useState('');
  const [selected, setSelected] = useState([]);
  const [subtasks, setSubtasks] = useState([{ title: '', instruction: '', agentId: '', dependsOn: '' }]);
  const [budgets, setBudgets] = useState({
    maxAgentCalls: 20, maxSteps: 20, maxRetries: 1, concurrency: 3,
    tokenBudget: '', costBudgetUsd: '', taskTimeoutSec: 120, overallTimeoutMin: 15,
  });
  const [approvalExec, setApprovalExec] = useState(false);
  const [approvalCompile, setApprovalCompile] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const needsSubtasks = ['manual', 'sequential', 'parallel'].includes(mode);
  const toggleAgent = (id) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const setSub = (i, k, v) => setSubtasks((rows) => rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const num = (k) => (e) => setBudgets((b) => ({ ...b, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const body = {
        mode, objective: objective.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(teamId ? { teamId } : {}),
        ...(supervisorAgentId ? { supervisorAgentId } : {}),
        agentIds: mode === 'individual' ? selected.slice(0, 1) : selected,
        ...(mode === 'individual' && selected[0] ? { agentId: selected[0] } : {}),
        maxAgentCalls: Number(budgets.maxAgentCalls), maxSteps: Number(budgets.maxSteps),
        maxRetries: Number(budgets.maxRetries), concurrency: Number(budgets.concurrency),
        taskTimeoutMs: Number(budgets.taskTimeoutSec) * 1000,
        overallTimeoutMs: Number(budgets.overallTimeoutMin) * 60000,
        tokenBudget: budgets.tokenBudget === '' ? null : Number(budgets.tokenBudget),
        costBudgetUsd: budgets.costBudgetUsd === '' ? null : Number(budgets.costBudgetUsd),
        requireApprovalBeforeExecution: approvalExec,
        requireApprovalBeforeCompile: approvalCompile,
      };
      if (needsSubtasks && subtasks.some((s) => s.title.trim() || s.instruction.trim())) {
        body.subtasks = subtasks.filter((s) => s.title.trim()).map((s, i) => ({
          key: `task-${i + 1}`, title: s.title.trim(), instruction: s.instruction.trim(),
          agentId: s.agentId || selected[0] || agents[0]?.id,
          dependsOn: s.dependsOn.split(',').map((x) => x.trim()).filter(Boolean),
        }));
      }
      const d = await api('/api/v1/executions', { method: 'POST', body });
      onCreated(d.execution.id);
    } catch (err) {
      setError(err.message);
      if (err.execution?.id) onCreated(err.execution.id);
    } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="card p-5 space-y-4">
      <h2 className="font-bold">{t.newObjective}</h2>
      <p className="text-sm text-slate-500">{t.tasksNote}</p>
      <div className="grid sm:grid-cols-2 gap-3">
        <div><label className="label">{t.mode}</label>
          <select className="input" value={mode} onChange={(e) => setMode(e.target.value)}>
            {MODES.map((m) => <option key={m} value={m}>{t[`mode_${m}`]}</option>)}
          </select></div>
        <div><label className="label">{t.objectiveTitle}</label>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></div>
      </div>
      <div><label className="label">{t.objective}</label>
        <textarea className="input" rows={3} required value={objective}
          placeholder={t.objectivePlaceholder} onChange={(e) => setObjective(e.target.value)} /></div>
      <div className="grid sm:grid-cols-2 gap-3">
        <div><label className="label">{t.team}</label>
          <select className="input" value={teamId} onChange={(e) => setTeamId(e.target.value)}>
            <option value="">{t.selectTeam}</option>
            {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </select></div>
        {(mode === 'supervisor' || mode === 'autonomous') && (
          <div><label className="label">{t.supervisor}</label>
            <select className="input" value={supervisorAgentId}
              onChange={(e) => setSupervisorAgentId(e.target.value)}>
              <option value="">{t.none}</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name} — {a.role}</option>)}
            </select></div>
        )}
      </div>
      <div>
        <label className="label">{t.selectAgents}</label>
        <div className="flex flex-wrap gap-2">
          {agents.map((a) => (
            <button type="button" key={a.id} onClick={() => toggleAgent(a.id)}
              className={`badge !py-1.5 !px-3 ${selected.includes(a.id)
                ? 'bg-brand-600 text-white'
                : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'}`}>
              {a.name} · {a.role}
            </button>
          ))}
        </div>
      </div>
      {needsSubtasks && (
        <div className="space-y-3">
          <label className="label">{t.subtasks}</label>
          {subtasks.map((s, i) => (
            <div key={i} className="grid sm:grid-cols-2 gap-2 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
              <input className="input" placeholder={`${t.subtaskTitle} (task-${i + 1})`} value={s.title}
                onChange={(e) => setSub(i, 'title', e.target.value)} />
              <select className="input" value={s.agentId} onChange={(e) => setSub(i, 'agentId', e.target.value)}>
                <option value="">{t.selectAgent}</option>
                {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <textarea className="input sm:col-span-2" rows={2} placeholder={t.instruction}
                value={s.instruction} onChange={(e) => setSub(i, 'instruction', e.target.value)} />
              <input className="input sm:col-span-2" placeholder={t.dependsOn} value={s.dependsOn}
                onChange={(e) => setSub(i, 'dependsOn', e.target.value)} />
            </div>
          ))}
          <button type="button" className="btn-ghost"
            onClick={() => setSubtasks((rows) => [...rows, { title: '', instruction: '', agentId: '', dependsOn: '' }])}>
            + {t.addSubtask}
          </button>
        </div>
      )}
      <details>
        <summary className="font-bold text-sm cursor-pointer">{t.budgets}</summary>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-3">
          {[['maxAgentCalls', t.maxAgentCalls], ['maxSteps', t.maxSteps],
            ['maxRetries', t.maxRetries], ['concurrency', t.concurrency],
            ['tokenBudget', t.tokenBudget], ['costBudgetUsd', t.costBudget],
            ['taskTimeoutSec', t.taskTimeout], ['overallTimeoutMin', t.overallTimeout],
          ].map(([k, label]) => (
            <div key={k}><label className="label">{label}</label>
              <input className="input" type="number" min="0" step="any"
                value={budgets[k]} onChange={num(k)} /></div>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm mt-3">
          <input type="checkbox" checked={approvalExec}
            onChange={(e) => setApprovalExec(e.target.checked)} /> {t.approvalBeforeExecution}
        </label>
        <label className="flex items-center gap-2 text-sm mt-2">
          <input type="checkbox" checked={approvalCompile}
            onChange={(e) => setApprovalCompile(e.target.checked)} /> {t.approvalBeforeCompile}
        </label>
      </details>
      {error && <p className="text-sm text-rose-600">{error}</p>}
      <button className="btn" disabled={busy || !objective.trim()}>{busy ? t.working : t.startExecution}</button>
    </form>
  );
}

function PlanEditor({ t, execution, agents, reload }) {
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    setRows((execution.plan?.subtasks || []).map((s) => ({ ...s, dependsOn: (s.dependsOn || []).join(', ') })));
  }, [execution.id, execution.plan]);
  if (!rows) return null;
  const act = async (kind, fn) => {
    setBusy(kind); setError('');
    try { await fn(); await reload(); } catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const setRow = (i, k, v) => setRows((r) => r.map((row, j) => (j === i ? { ...row, [k]: v } : row)));
  return (
    <div className="card p-5 space-y-3 border-amber-300 dark:border-amber-700">
      <h3 className="font-bold">{t.planPreview}</h3>
      {execution.plan?.summary && <p className="text-sm text-slate-500">{execution.plan.summary}</p>}
      {rows.map((s, i) => (
        <div key={s.key} className="grid sm:grid-cols-2 gap-2 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-xs font-mono text-slate-500 sm:col-span-2">{s.key}</div>
          <input className="input" value={s.title} onChange={(e) => setRow(i, 'title', e.target.value)} />
          <select className="input" value={s.agentId} onChange={(e) => setRow(i, 'agentId', e.target.value)}>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name} — {a.role}</option>)}
          </select>
          <textarea className="input sm:col-span-2" rows={2} value={s.instruction}
            onChange={(e) => setRow(i, 'instruction', e.target.value)} />
          <input className="input sm:col-span-2" placeholder={t.dependsOn} value={s.dependsOn}
            onChange={(e) => setRow(i, 'dependsOn', e.target.value)} />
        </div>
      ))}
      {error && <p className="text-sm text-rose-600">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button className="btn" disabled={busy} onClick={() => act('approve', async () => {
          await api(`/api/v1/executions/${execution.id}/plan`, {
            method: 'PATCH',
            body: {
              subtasks: rows.map((s) => ({
                key: s.key, title: s.title, instruction: s.instruction, agentId: s.agentId,
                dependsOn: String(s.dependsOn).split(',').map((x) => x.trim()).filter(Boolean),
              })),
            },
          });
          await api(`/api/v1/executions/${execution.id}/approve`, { method: 'POST' });
        })}>{busy === 'approve' ? t.working : t.approveStart}</button>
        <button className="btn-ghost" disabled={busy} onClick={() => act('save', () => api(
          `/api/v1/executions/${execution.id}/plan`, {
            method: 'PATCH',
            body: {
              subtasks: rows.map((s) => ({
                key: s.key, title: s.title, instruction: s.instruction, agentId: s.agentId,
                dependsOn: String(s.dependsOn).split(',').map((x) => x.trim()).filter(Boolean),
              })),
            },
          }))}>{t.savePlan}</button>
        {['autonomous', 'supervisor'].includes(execution.mode) && (
          <button className="btn-ghost" disabled={busy} onClick={() => act('replan',
            () => api(`/api/v1/executions/${execution.id}/plan`, { method: 'POST' }))}>
            {busy === 'replan' ? t.working : t.replan}
          </button>
        )}
      </div>
    </div>
  );
}

function ExecutionDetail({ t, execution, agents, reload }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const act = async (kind, path) => {
    setBusy(kind); setError('');
    try { await api(path, { method: 'POST' }); await reload(); }
    catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const download = () => {
    const blob = new Blob([`# ${execution.title}\n\n${execution.finalOutput || ''}`],
      { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'agenthub-deliverable.md'; a.click();
    URL.revokeObjectURL(url);
  };
  const taskById = Object.fromEntries(execution.tasks.map((task) => [task.id, task]));
  const waitingPlan = execution.status === 'WAITING_APPROVAL'
    && execution.config?.approvalStage === 'plan';
  return (
    <div className="space-y-4">
      <div className="card p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="font-bold text-lg">{execution.title}</h2>
            <p className="text-sm text-slate-500">{t[`mode_${execution.mode}`] || execution.mode}</p>
          </div>
          {badge(t, 'execStatus', execution.status)}
        </div>
        <p className="text-sm whitespace-pre-wrap">{execution.objective}</p>
        {execution.error && <p className="text-sm text-rose-600">{execution.errorCode}: {execution.error}</p>}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
          <div><div className="font-bold">{execution.agentCallsUsed}</div>
            <div className="text-xs text-slate-500">{t.agentCalls}</div></div>
          <div><div className="font-bold">{execution.stepsUsed}</div>
            <div className="text-xs text-slate-500">{t.steps}</div></div>
          <div><div className="font-bold">{execution.usage.totalTokens}</div>
            <div className="text-xs text-slate-500">{t.tokens}</div></div>
          <div><div className="font-bold">{fmtCost(t, execution.usage.estimatedCost)}</div>
            <div className="text-xs text-slate-500">{t.cost}</div></div>
        </div>
        {error && <p className="text-sm text-rose-600">{error}</p>}
        <div className="flex flex-wrap gap-2">
          {execution.status === 'WAITING_APPROVAL' && !waitingPlan && (
            <button className="btn" disabled={busy}
              onClick={() => act('approve', `/api/v1/executions/${execution.id}/approve`)}>
              {t.approveStart}
            </button>
          )}
          {execution.status === 'RUNNING' && (
            <button className="btn-ghost" disabled={busy}
              onClick={() => act('pause', `/api/v1/executions/${execution.id}/pause`)}>{t.pause}</button>
          )}
          {execution.status === 'PAUSED' && (
            <button className="btn" disabled={busy}
              onClick={() => act('resume', `/api/v1/executions/${execution.id}/resume`)}>{t.resume}</button>
          )}
          {!['COMPLETED', 'FAILED', 'CANCELLED'].includes(execution.status) && (
            <button className="btn-ghost !border-rose-300 text-rose-600" disabled={busy}
              onClick={() => act('cancel', `/api/v1/executions/${execution.id}/cancel`)}>
              {t.cancelExecution}
            </button>
          )}
        </div>
      </div>

      {waitingPlan && <PlanEditor t={t} execution={execution} agents={agents} reload={reload} />}

      <div className="card p-5">
        <h3 className="font-bold mb-3">{t.taskBoard}</h3>
        <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">
          {TASK_STATUSES.map((status) => {
            const tasks = execution.tasks.filter((task) => task.status === status);
            if (!tasks.length && !['PENDING', 'RUNNING', 'COMPLETED', 'FAILED'].includes(status)) return null;
            return (
              <div key={status} className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  {badge(t, 'taskStatus', status)}
                  <span className="text-xs text-slate-500">{tasks.length}</span>
                </div>
                {tasks.length === 0 && <p className="text-xs text-slate-500">{t.emptyColumn}</p>}
                {tasks.map((task) => (
                  <details key={task.id} className="card p-3">
                    <summary className="cursor-pointer">
                      <span className="font-medium text-sm">{task.title}</span>
                      <span className="flex items-center gap-2 mt-1 text-xs text-slate-500">
                        {task.assignedAgent && <AgentAvatar agent={task.assignedAgent} size="w-6 h-6 text-[10px]" />}
                        {task.assignedAgent?.name || '—'} · {t.attempts}: {task.attempts}
                      </span>
                    </summary>
                    <div className="mt-2 space-y-2 text-sm">
                      <p className="whitespace-pre-wrap text-slate-600 dark:text-slate-300">
                        {task.input?.instruction || task.description}
                      </p>
                      <p className="text-xs text-slate-500">
                        {t.dependencies}: {task.dependsOnTaskIds.length
                          ? task.dependsOnTaskIds.map((id) => taskById[id]?.title || id).join(', ')
                          : t.none}
                      </p>
                      {task.error && <p className="text-rose-600">{t.errorLabel}: {task.error}</p>}
                      {task.output?.text && (
                        <div><div className="label">{t.output}</div>
                          <Markdown text={task.output.text} /></div>
                      )}
                      {task.status === 'FAILED' && (
                        <button className="btn-ghost" disabled={busy}
                          onClick={() => act(`retry-${task.id}`,
                            `/api/v1/executions/${execution.id}/tasks/${task.id}/retry`)}>
                          {t.retryTask}
                        </button>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            );
          })}
        </div>
      </div>

      {execution.finalOutput && (
        <div className="card p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-bold">{t.finalDeliverable}</h3>
            <div className="flex gap-2">
              <button className="btn-ghost" onClick={async () => {
                await navigator.clipboard.writeText(execution.finalOutput).catch(() => {});
                setCopied(true); setTimeout(() => setCopied(false), 1500);
              }}>{copied ? t.copied : t.copy}</button>
              <button className="btn-ghost" onClick={download}>{t.downloadMd}</button>
            </div>
          </div>
          <Markdown text={execution.finalOutput} />
        </div>
      )}

      <div className="card p-5">
        <h3 className="font-bold mb-2">{t.timeline}</h3>
        <ol className="space-y-1 text-sm">
          {execution.events.map((e) => (
            <li key={e.id} className="flex gap-2">
              <span className="text-xs text-slate-500 shrink-0">
                {new Date(e.createdAt).toLocaleTimeString()}
              </span>
              <span>{e.message || e.type}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

export function TasksPage({ t }) {
  const [agents, setAgents] = useState([]);
  const [teams, setTeams] = useState([]);
  const [executions, setExecutions] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const selectedRef = useRef(null);
  selectedRef.current = selectedId;

  const reloadList = useCallback(async () => {
    const d = await api('/api/v1/executions?limit=50');
    setExecutions(d.executions);
    return d.executions;
  }, []);
  const reloadDetail = useCallback(async (id = selectedRef.current) => {
    if (!id) return;
    const d = await api(`/api/v1/executions/${id}`);
    setDetail(d.execution);
  }, []);
  const reload = useCallback(async () => {
    await Promise.all([reloadList(), reloadDetail()]);
  }, [reloadList, reloadDetail]);

  useEffect(() => {
    (async () => {
      try {
        const [a, tm, list] = await Promise.all([
          api('/api/v1/agents?limit=100'), api('/api/v1/teams'), reloadList(),
        ]);
        setAgents(a.agents); setTeams(tm.teams);
        if (list.length) setSelectedId(list[0].id);
      } catch (e) { setError(e.message); }
    })();
  }, [reloadList]);

  useEffect(() => { reloadDetail(selectedId).catch((e) => setError(e.message)); },
    [selectedId, reloadDetail]);

  // Live updates + polling fallback while anything is running.
  useEffect(() => {
    const socket = io({ withCredentials: true });
    let timer = null;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => reload().catch(() => {}), 250);
    };
    socket.on('task:updated', schedule);
    socket.on('execution:updated', schedule);
    socket.on('agent:status', schedule);
    return () => { clearTimeout(timer); socket.disconnect(); };
  }, [reload]);
  useEffect(() => {
    if (!detail || !['RUNNING', 'QUEUED'].includes(detail.status)) return undefined;
    const timer = setInterval(() => reload().catch(() => {}), 3000);
    return () => clearInterval(timer);
  }, [detail?.status, reload]);

  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold">{t.tasks}</h1>
      {error && <p className="text-rose-600 text-sm">{error}</p>}
      <NewObjective t={t} agents={agents} teams={teams}
        onCreated={async (id) => { setSelectedId(id); await reloadList().catch(() => {}); }} />
      <div className="card p-5">
        <h2 className="font-bold mb-3">{t.executions}</h2>
        {executions.length === 0
          ? <p className="text-sm text-slate-500">{t.noExecutions}</p>
          : (
            <div className="flex flex-wrap gap-2">
              {executions.map((e) => (
                <button key={e.id} onClick={() => setSelectedId(e.id)}
                  className={`rounded-xl border px-3 py-2 text-start text-sm ${e.id === selectedId
                    ? 'border-brand-500 ring-2 ring-brand-500/40'
                    : 'border-slate-200 dark:border-slate-800'}`}>
                  <span className="font-medium block max-w-[260px] truncate">{e.title}</span>
                  <span className="flex items-center gap-2 mt-1">
                    {badge(t, 'execStatus', e.status)}
                    <span className="text-xs text-slate-500">{t[`mode_${e.mode}`] || e.mode}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
      </div>
      {detail && detail.id === selectedId && (
        <ExecutionDetail t={t} execution={detail} agents={agents} reload={reload} />
      )}
    </div>
  );
}
