// Phase 7 — Workflows UI: list, visual editor (draggable node cards +
// SVG edges, connect mode, per-type config), schedule/webhook
// management (token/secret shown once), manual runs and live run
// detail with approvals. Live updates via Socket.IO workflow:updated
// with polling fallback. On phones the canvas scrolls horizontally
// and settings stack below it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { api } from './lib/api.js';

const NODE_TYPES = ['manual_trigger', 'scheduled_trigger', 'webhook_trigger',
  'agent', 'team_execution', 'conditional', 'transform', 'human_approval', 'output'];
const STATUS_COLOR = {
  DRAFT: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  ACTIVE: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  PAUSED: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  ARCHIVED: 'bg-slate-300 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
  QUEUED: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  RUNNING: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200',
  WAITING_APPROVAL: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  COMPLETED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  FAILED: 'bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-200',
  CANCELLED: 'bg-slate-300 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
  PENDING: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  SKIPPED: 'bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
};
const badge = (label, status) => (
  <span className={`badge ${STATUS_COLOR[status] || STATUS_COLOR.PENDING}`}>{label}</span>
);
const fmtDate = (v) => (v ? new Date(v).toLocaleString() : null);
const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

function defaultConfig(type, agents, teams) {
  switch (type) {
    case 'scheduled_trigger': return { cron: '0 9 * * *', timezone: 'Africa/Casablanca' };
    case 'webhook_trigger': return { requireHmac: false };
    case 'agent': return {
      agentId: agents[0]?.id || '', promptTemplate: 'Do this: {{input.text}}', useKnowledge: true,
    };
    case 'team_execution': return {
      teamId: teams[0]?.id || '', mode: 'sequential',
      objectiveTemplate: 'Objective: {{input.text}}', maxAgentCalls: 10,
    };
    case 'conditional': return { expression: 'input.amount > 100' };
    case 'transform': return { operation: 'template', template: 'Hello {{input.name}}' };
    case 'human_approval': return { message: 'Approve to continue?', onTimeout: 'reject' };
    case 'output': return { template: '' };
    default: return {};
  }
}

function NodeConfig({ t, node, agents, teams, onChange }) {
  const c = node.config || {};
  const set = (k, v) => onChange({ ...node, config: { ...c, [k]: v } });
  const num = (k) => (e) => set(k, e.target.value === '' ? undefined : Number(e.target.value));
  const field = (label, el) => (
    <div><label className="label">{label}</label>{el}</div>
  );
  const input = (k, props = {}) => (
    <input className="input" value={c[k] ?? ''} onChange={(e) => set(k, e.target.value)} {...props} />
  );
  const area = (k, rows = 3) => (
    <textarea className="input" rows={rows} value={c[k] ?? ''}
      onChange={(e) => set(k, e.target.value)} />
  );
  return (
    <div className="space-y-3">
      {field(t.wfLabel, (
        <input className="input" value={node.label}
          onChange={(e) => onChange({ ...node, label: e.target.value })} />
      ))}
      {node.type === 'scheduled_trigger' && <>
        {field(t.wfCron, input('cron'))}
        {field(t.wfTimezone, input('timezone'))}
      </>}
      {node.type === 'webhook_trigger' && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={Boolean(c.requireHmac)}
            onChange={(e) => set('requireHmac', e.target.checked)} />{t.wfRequireHmac}
        </label>
      )}
      {node.type === 'agent' && <>
        {field(t.wfSelectAgent, (
          <select className="input" value={c.agentId || ''} onChange={(e) => set('agentId', e.target.value)}>
            <option value="">—</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        ))}
        {field(t.wfPromptTemplate, area('promptTemplate', 4))}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={c.useKnowledge !== false}
            onChange={(e) => set('useKnowledge', e.target.checked)} />{t.wfUseKnowledge}
        </label>
      </>}
      {node.type === 'team_execution' && <>
        {field(t.wfSelectTeam, (
          <select className="input" value={c.teamId || ''} onChange={(e) => set('teamId', e.target.value)}>
            <option value="">—</option>
            {teams.map((tm) => <option key={tm.id} value={tm.id}>{tm.name}</option>)}
          </select>
        ))}
        {field(t.wfMode, (
          <select className="input" value={c.mode || 'sequential'} onChange={(e) => set('mode', e.target.value)}>
            {['manual', 'sequential', 'parallel', 'autonomous', 'supervisor']
              .map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        ))}
        {field(t.wfObjectiveTemplate, area('objectiveTemplate', 3))}
        {field('maxAgentCalls', (
          <input className="input" type="number" min="1" value={c.maxAgentCalls ?? ''}
            onChange={num('maxAgentCalls')} />
        ))}
      </>}
      {node.type === 'conditional' && field(t.wfExpression, area('expression', 2))}
      {node.type === 'transform' && <>
        {field(t.wfOperation, (
          <select className="input" value={c.operation || 'template'}
            onChange={(e) => set('operation', e.target.value)}>
            {['template', 'pick', 'map', 'concat', 'json_parse', 'json_stringify']
              .map((op) => <option key={op} value={op}>{op}</option>)}
          </select>
        ))}
        {(c.operation === 'template' || !c.operation) && field(t.wfTemplate, area('template', 3))}
        {['pick', 'json_parse', 'json_stringify'].includes(c.operation) && field(t.wfPath, input('path'))}
        {c.operation === 'map' && field(t.wfMapping, (
          <textarea className="input" rows={4}
            value={typeof c.mapping === 'string' ? c.mapping : JSON.stringify(c.mapping || {}, null, 2)}
            onChange={(e) => {
              try { set('mapping', JSON.parse(e.target.value)); }
              catch { set('mapping', e.target.value); }
            }} />
        ))}
        {c.operation === 'concat' && <>
          {field(t.wfParts, (
            <textarea className="input" rows={3} value={(c.templates || []).join('\n')}
              onChange={(e) => set('templates', e.target.value.split('\n'))} />
          ))}
          {field(t.wfSeparator, input('separator'))}
        </>}
      </>}
      {node.type === 'human_approval' && <>
        {field(t.wfMessage, area('message', 2))}
        {field(t.wfTimeoutMinutes, (
          <input className="input" type="number" min="1" value={c.timeoutMinutes ?? ''}
            onChange={(e) => set('timeoutMinutes',
              e.target.value === '' ? null : Number(e.target.value))} />
        ))}
        {field(t.wfOnTimeout, (
          <select className="input" value={c.onTimeout || 'reject'}
            onChange={(e) => set('onTimeout', e.target.value)}>
            <option value="reject">{t.wfReject}</option>
            <option value="approve">{t.wfApprove}</option>
          </select>
        ))}
      </>}
      {node.type === 'output' && field(t.wfTemplate, area('template', 3))}
      {!node.type.endsWith('_trigger') && <>
        {field(t.wfFailurePolicy, (
          <select className="input" value={c.failurePolicy || 'stop'}
            onChange={(e) => set('failurePolicy', e.target.value)}>
            <option value="stop">{t.wfStop}</option>
            <option value="continue">{t.wfContinue}</option>
          </select>
        ))}
        {field(t.wfMaxRetries, (
          <input className="input" type="number" min="0" max="5" value={c.maxRetries ?? 0}
            onChange={num('maxRetries')} />
        ))}
      </>}
    </div>
  );
}

export function WorkflowsPage({ t, session }) {
  const canWrite = session.role !== 'VIEWER';
  const [workflows, setWorkflows] = useState([]);
  const [agents, setAgents] = useState([]);
  const [teams, setTeams] = useState([]);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [newName, setNewName] = useState('');
  const [selected, setSelected] = useState(null); // workflow row
  const [def, setDef] = useState(null); // editable definition
  const [name, setName] = useState('');
  const [selectedKey, setSelectedKey] = useState(null);
  const [connectFrom, setConnectFrom] = useState(null);
  const [addType, setAddType] = useState('agent');
  const [problems, setProblems] = useState([]);
  const [secretOnce, setSecretOnce] = useState(null);
  const [runInput, setRunInput] = useState('{\n  "name": "Waha",\n  "text": "Hello"\n}');
  const [runs, setRuns] = useState([]);
  const [activeRun, setActiveRun] = useState(null);
  const [comment, setComment] = useState('');
  const dragRef = useRef(null);
  const activeRunId = useRef(null);
  activeRunId.current = activeRun?.id || null;

  const loadList = useCallback(async () => {
    const d = await api('/api/v1/workflows');
    setWorkflows(d.workflows);
    return d.workflows;
  }, []);
  const loadRuns = useCallback(async (workflowId) => {
    const d = await api(`/api/v1/workflows/${workflowId}/runs`);
    setRuns(d.runs);
  }, []);
  const loadRun = useCallback(async (runId) => {
    const d = await api(`/api/v1/workflow-runs/${runId}`);
    setActiveRun(d.run);
    return d.run;
  }, []);

  useEffect(() => {
    loadList().catch((e) => setError(e.message));
    api('/api/v1/agents?limit=50').then((d) => setAgents(d.agents)).catch(() => {});
    api('/api/v1/teams').then((d) => setTeams(d.teams)).catch(() => {});
  }, [loadList]);

  useEffect(() => {
    const socket = io({ withCredentials: true });
    let timer = null;
    socket.on('workflow:updated', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        loadList().catch(() => {});
        if (activeRunId.current) loadRun(activeRunId.current).catch(() => {});
        if (selected) loadRuns(selected.id).catch(() => {});
      }, 250);
    });
    return () => { clearTimeout(timer); socket.disconnect(); };
  }, [loadList, loadRun, loadRuns, selected]);

  useEffect(() => {
    if (!activeRun || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(activeRun.status)) return undefined;
    const id = setInterval(() => { loadRun(activeRun.id).catch(() => {}); }, 2500);
    return () => clearInterval(id);
  }, [activeRun, loadRun]);

  const act = async (fn, okMsg) => {
    setError(''); setMsg(''); setProblems([]);
    try {
      const out = await fn();
      if (okMsg) setMsg(okMsg);
      return out;
    } catch (e) {
      setError(e.message);
      if (e.details) setProblems(e.details.map((d) => d.message || String(d)));
      return null;
    }
  };

  const openWorkflow = async (wf) => {
    const d = await act(() => api(`/api/v1/workflows/${wf.id}`));
    if (!d) return;
    setSelected(d.workflow);
    setName(d.workflow.name);
    setDef(clone(d.workflow.definition));
    setSelectedKey(d.workflow.definition.nodes[0]?.key || null);
    setConnectFrom(null);
    setSecretOnce(null);
    setActiveRun(null);
    setRuns(d.runs || []);
  };

  const createWorkflow = () => act(async () => {
    const d = await api('/api/v1/workflows', {
      method: 'POST',
      body: {
        name: newName.trim() || t.wfNew,
        definition: {
          nodes: [
            { key: 'trigger', type: 'manual_trigger', label: t.wfNode_manual_trigger, config: {}, position: { x: 30, y: 60 } },
            { key: 'hello', type: 'transform', label: 'Hello', config: { operation: 'template', template: 'Hello {{input.name}}' }, position: { x: 300, y: 60 } },
            { key: 'out', type: 'output', label: t.wfNode_output, config: {}, position: { x: 570, y: 60 } },
          ],
          edges: [
            { id: 'e1', from: 'trigger', to: 'hello' },
            { id: 'e2', from: 'hello', to: 'out' },
          ],
        },
      },
    });
    setNewName('');
    await loadList();
    await openWorkflow(d.workflow);
  });

  const save = () => act(async () => {
    const cleaned = clone(def);
    for (const n of cleaned.nodes) {
      if (n.type === 'output' && !n.config.template) delete n.config.template;
      if (n.type === 'transform' && typeof n.config.mapping === 'string') {
        n.config.mapping = JSON.parse(n.config.mapping || '{}');
      }
    }
    const d = await api(`/api/v1/workflows/${selected.id}`, {
      method: 'PATCH', body: { name, definition: cleaned },
    });
    setSelected(d.workflow);
    setDef(clone(d.workflow.definition));
    await loadList();
  }, t.wfSaved);

  const toggleEnable = (wf) => act(async () => {
    const verb = wf.status === 'ACTIVE' ? 'disable' : 'enable';
    const d = await api(`/api/v1/workflows/${wf.id}/${verb}`, { method: 'POST', body: {} });
    if (d.webhookToken) setSecretOnce({ kind: 'token', value: d.webhookToken, url: d.webhookUrl });
    await loadList();
    if (selected?.id === wf.id) setSelected(d.workflow);
  });

  const addNode = () => {
    const base = addType.replace('_trigger', '').replace('_execution', '');
    let i = 1;
    while (def.nodes.some((n) => n.key === `${base}${i}`)) i += 1;
    const key = `${base}${i}`;
    const node = {
      key, type: addType, label: t[`wfNode_${addType}`] || addType,
      config: defaultConfig(addType, agents, teams),
      position: { x: 60 + (def.nodes.length % 4) * 240, y: 220 + Math.floor(def.nodes.length / 4) * 130 },
    };
    setDef({ ...def, nodes: [...def.nodes, node] });
    setSelectedKey(key);
  };

  const nodeClick = (node) => {
    if (connectFrom && connectFrom !== node.key) {
      const source = def.nodes.find((n) => n.key === connectFrom);
      const exists = def.edges.some((e) => e.from === connectFrom && e.to === node.key
        && (source?.type !== 'conditional' || e.branch !== undefined));
      if (!exists) {
        const edge = {
          id: `e-${connectFrom}-${node.key}-${Date.now()}`,
          from: connectFrom, to: node.key,
          ...(source?.type === 'conditional' ? { branch: true } : {}),
        };
        setDef({ ...def, edges: [...def.edges, edge] });
      }
      setConnectFrom(null);
      setSelectedKey(node.key);
      return;
    }
    setSelectedKey(node.key);
  };

  const startDrag = (e, node) => {
    if (connectFrom) return;
    const startX = e.clientX; const startY = e.clientY;
    const orig = { ...node.position };
    dragRef.current = { key: node.key };
    const move = (ev) => {
      setDef((cur) => ({
        ...cur,
        nodes: cur.nodes.map((n) => (n.key === node.key
          ? { ...n, position: { x: Math.max(0, orig.x + ev.clientX - startX), y: Math.max(0, orig.y + ev.clientY - startY) } }
          : n)),
      }));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      dragRef.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const runNow = () => act(async () => {
    let input;
    try { input = JSON.parse(runInput || '{}'); } catch { input = { text: runInput }; }
    const d = await api(`/api/v1/workflows/${selected.id}/run`, {
      method: 'POST', body: { input },
    });
    setActiveRun(d.run);
    await loadRuns(selected.id);
  });

  const runAction = (path, body = {}) => act(async () => {
    await api(path, { method: 'POST', body });
    await loadRun(activeRun.id);
    if (selected) await loadRuns(selected.id);
  });

  const downloadOutput = () => {
    const blob = new Blob([activeRun.finalOutput || ''], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `workflow-output-${activeRun.id}.md`; a.click();
    URL.revokeObjectURL(url);
  };

  const selectedNode = def?.nodes.find((n) => n.key === selectedKey);
  const nodeByKey = Object.fromEntries((def?.nodes || []).map((n) => [n.key, n]));
  const triggerNode = def?.nodes.find((n) => n.type.endsWith('_trigger'));

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold">{t.workflows}</h1>
        <p className="text-slate-500 text-sm mt-1">{t.wfIntro}</p>
      </div>
      {msg && <p className="text-emerald-600 text-sm">{msg}</p>}
      {error && <p className="text-rose-600 text-sm">{error}</p>}
      {problems.length > 0 && (
        <div className="card p-4 border-rose-300">
          <h3 className="font-bold text-rose-600">{t.wfValidation}</h3>
          <ul className="text-sm list-disc ms-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
      {secretOnce && (
        <div className="card p-4 border-amber-300 space-y-2">
          <p className="text-sm font-medium">{secretOnce.kind === 'token' ? t.wfTokenOnce : t.wfSecretOnce}</p>
          <code className="block break-all text-xs bg-slate-100 dark:bg-slate-800 rounded-xl p-3">{secretOnce.value}</code>
          {secretOnce.url && <code className="block break-all text-xs">{window.location.origin}{secretOnce.url}</code>}
          <button className="btn-ghost" onClick={() => navigator.clipboard?.writeText(secretOnce.value)}>{t.copy}</button>
        </div>
      )}

      <div className="card p-5 space-y-3">
        {canWrite && (
          <div className="flex flex-wrap gap-2">
            <input className="input max-w-sm" placeholder={t.wfName} value={newName}
              onChange={(e) => setNewName(e.target.value)} />
            <button className="btn" onClick={createWorkflow}>{t.wfNew}</button>
          </div>
        )}
        {workflows.length === 0 && <p className="text-sm text-slate-500">{t.wfNoWorkflows}</p>}
        <div className="space-y-2">
          {workflows.map((wf) => (
            <div key={wf.id} className="flex flex-wrap items-center gap-3 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
              <div className="min-w-0 flex-1">
                <div className="font-semibold truncate">{wf.name}</div>
                <div className="text-xs text-slate-500">
                  {t.wfTrigger}: {t[`wfNode_${wf.triggerType}`] || wf.triggerType}
                  {' · '}{t.wfLastRun}: {fmtDate(wf.lastRunAt) || t.wfNever}
                  {' · '}{t.wfNextRun}: {fmtDate(wf.nextRunAt) || '—'}
                  {' · v'}{wf.version}
                </div>
              </div>
              {badge(t[`wfStatus_${wf.status}`] || wf.status, wf.status)}
              {wf.lastExecution && badge(t[`wfRun_${wf.lastExecution.status}`] || wf.lastExecution.status, wf.lastExecution.status)}
              <button className="btn-ghost" onClick={() => openWorkflow(wf)}>{t.wfOpen}</button>
              {canWrite && <>
                <button className="btn-ghost" onClick={() => toggleEnable(wf)}>
                  {wf.status === 'ACTIVE' ? t.wfDisable : t.wfEnable}
                </button>
                <button className="btn-ghost" onClick={() => act(async () => {
                  await api(`/api/v1/workflows/${wf.id}/duplicate`, { method: 'POST', body: {} });
                  await loadList();
                })}>{t.duplicate}</button>
                <button className="btn-ghost" onClick={() => act(async () => {
                  await api(`/api/v1/workflows/${wf.id}`, { method: 'DELETE' });
                  if (selected?.id === wf.id) { setSelected(null); setDef(null); }
                  await loadList();
                })}>{t.deleteTeam}</button>
              </>}
            </div>
          ))}
        </div>
      </div>

      {selected && def && (
        <div className="card p-5 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-bold text-lg flex-1">{t.wfEditor}</h2>
            {badge(t[`wfStatus_${selected.status}`] || selected.status, selected.status)}
            <span className="text-xs text-slate-500">v{selected.version}</span>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <div><label className="label">{t.wfName}</label>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} /></div>
            <div><label className="label">{t.wfTrigger}</label>
              <div className="text-sm py-2">
                {triggerNode ? (t[`wfNode_${triggerNode.type}`] || triggerNode.type) : '—'}
                {selected.nextRunAt && <> · {t.wfNextRun}: {fmtDate(selected.nextRunAt)}</>}
              </div></div>
          </div>

          {canWrite && (
            <div className="flex flex-wrap gap-2 items-center">
              <select className="input max-w-[220px]" value={addType}
                onChange={(e) => setAddType(e.target.value)}>
                {NODE_TYPES.map((type) => (
                  <option key={type} value={type}>{t[`wfNode_${type}`] || type}</option>
                ))}
              </select>
              <button className="btn-ghost" onClick={addNode}>{t.wfAddNode}</button>
              <button className={`btn-ghost ${connectFrom ? '!bg-brand-600 text-white' : ''}`}
                onClick={() => setConnectFrom(connectFrom ? null : selectedKey)}>
                {t.wfConnect}
              </button>
              <button className="btn" onClick={save}>{t.wfSave}</button>
              <span className="text-xs text-slate-500">{t.wfConnectHint} {t.wfPhoneNote}</span>
            </div>
          )}

          <div className="overflow-auto border border-slate-200 dark:border-slate-800 rounded-2xl bg-slate-50 dark:bg-slate-950/40">
            <div className="relative" style={{ width: 1120, height: 560 }} dir="ltr">
              <svg className="absolute inset-0" width="1120" height="560">
                {def.edges.map((e) => {
                  const a = nodeByKey[e.from]; const b = nodeByKey[e.to];
                  if (!a || !b) return null;
                  const x1 = a.position.x + 180; const y1 = a.position.y + 30;
                  const x2 = b.position.x; const y2 = b.position.y + 30;
                  return (
                    <g key={e.id}>
                      <path d={`M ${x1} ${y1} C ${x1 + 50} ${y1}, ${x2 - 50} ${y2}, ${x2} ${y2}`}
                        fill="none" stroke="currentColor" strokeWidth="2"
                        className="text-slate-400" />
                      {e.branch !== undefined && (
                        <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} fontSize="11"
                          className="fill-slate-500">{e.branch ? t.wfBranchTrue : t.wfBranchFalse}</text>
                      )}
                    </g>
                  );
                })}
              </svg>
              {def.nodes.map((node) => {
                const runNode = activeRun?.nodeRuns?.find((n) => n.nodeKey === node.key);
                return (
                  <button key={node.key} type="button"
                    onPointerDown={(e) => startDrag(e, node)}
                    onClick={() => nodeClick(node)}
                    className={`absolute w-[180px] text-start rounded-2xl border p-3 shadow-sm bg-white dark:bg-slate-900 ${
                      selectedKey === node.key ? 'border-brand-500 ring-2 ring-brand-500/40' : 'border-slate-300 dark:border-slate-700'
                    } ${connectFrom === node.key ? 'ring-2 ring-amber-400' : ''}`}
                    style={{ left: node.position.x, top: node.position.y, touchAction: 'none' }}>
                    <div className="text-[11px] uppercase tracking-wide text-slate-500">
                      {t[`wfNode_${node.type}`] || node.type}
                    </div>
                    <div className="font-semibold text-sm truncate">{node.label}</div>
                    <div className="text-[11px] text-slate-400">{node.key}</div>
                    {runNode && badge(t[`wfNodeStatus_${runNode.status}`] || runNode.status, runNode.status)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid lg:grid-cols-2 gap-4">
            <div className="border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
              <h3 className="font-bold">{t.wfNodeConfig}</h3>
              {selectedNode ? <>
                <NodeConfig t={t} node={selectedNode} agents={agents} teams={teams}
                  onChange={(updated) => setDef({
                    ...def,
                    nodes: def.nodes.map((n) => (n.key === updated.key ? updated : n)),
                  })} />
                {canWrite && (
                  <button className="btn-ghost" onClick={() => {
                    setDef({
                      ...def,
                      nodes: def.nodes.filter((n) => n.key !== selectedNode.key),
                      edges: def.edges.filter((e) => e.from !== selectedNode.key && e.to !== selectedNode.key),
                    });
                    setSelectedKey(null);
                  }}>{t.wfDeleteNode}</button>
                )}
              </> : <p className="text-sm text-slate-500">—</p>}
              <div className="space-y-2">
                {def.edges.map((e) => (
                  <div key={e.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <span>{nodeByKey[e.from]?.label || e.from} → {nodeByKey[e.to]?.label || e.to}</span>
                    {nodeByKey[e.from]?.type === 'conditional' && (
                      <select className="input max-w-[150px]" value={String(Boolean(e.branch))}
                        onChange={(ev) => setDef({
                          ...def,
                          edges: def.edges.map((x) => (x.id === e.id
                            ? { ...x, branch: ev.target.value === 'true' } : x)),
                        })}>
                        <option value="true">{t.wfBranchTrue}</option>
                        <option value="false">{t.wfBranchFalse}</option>
                      </select>
                    )}
                    {canWrite && (
                      <button className="btn-ghost" onClick={() => setDef({
                        ...def, edges: def.edges.filter((x) => x.id !== e.id),
                      })}>{t.wfDeleteEdge}</button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-4">
              {triggerNode?.type === 'webhook_trigger' && (
                <div className="border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2">
                  <h3 className="font-bold">{t.wfWebhook}</h3>
                  <div className="text-xs break-all">
                    {t.wfWebhookUrl}: {window.location.origin}/api/v1/webhooks/workflows/{selected.id}
                  </div>
                  <div className="text-xs text-slate-500">
                    {selected.webhookConfigured ? `token ${selected.webhookTokenHint || ''}` : '—'}
                    {selected.webhookHmacConfigured && <> · {t.wfHmacOn}</>}
                  </div>
                  {canWrite && (
                    <div className="flex flex-wrap gap-2">
                      <button className="btn-ghost" onClick={() => act(async () => {
                        const d = await api(`/api/v1/workflows/${selected.id}/webhook/rotate-token`,
                          { method: 'POST', body: {} });
                        setSecretOnce({ kind: 'token', value: d.webhookToken, url: d.webhookUrl });
                        setSelected(d.workflow);
                      })}>{t.wfRotateToken}</button>
                      <button className="btn-ghost" onClick={() => act(async () => {
                        const d = await api(`/api/v1/workflows/${selected.id}/webhook/secret`,
                          { method: 'POST', body: { generate: true } });
                        setSecretOnce({ kind: 'secret', value: d.webhookSecret });
                        setSelected(d.workflow);
                      })}>{t.wfGenerateSecret}</button>
                      <button className="btn-ghost" onClick={() => act(async () => {
                        const d = await api(`/api/v1/workflows/${selected.id}/webhook/secret`,
                          { method: 'POST', body: { clear: true } });
                        setSelected(d.workflow);
                      })}>{t.wfClearSecret}</button>
                    </div>
                  )}
                </div>
              )}
              {triggerNode?.type === 'scheduled_trigger' && (
                <div className="border border-slate-200 dark:border-slate-800 rounded-2xl p-4">
                  <h3 className="font-bold">{t.wfSchedule}</h3>
                  <p className="text-sm">{selected.cronExpression} · {selected.timezone}</p>
                  <p className="text-sm text-slate-500">
                    {t.wfNextRun}: {fmtDate(selected.nextRunAt) || '—'} · {t.wfLastRun}: {fmtDate(selected.lastRunAt) || t.wfNever}
                  </p>
                </div>
              )}
              <div className="border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
                <h3 className="font-bold">{t.wfRunNow}</h3>
                <div><label className="label">{t.wfRunInput}</label>
                  <textarea className="input" rows={4} value={runInput}
                    onChange={(e) => setRunInput(e.target.value)} dir="ltr" /></div>
                {canWrite && <button className="btn" onClick={runNow}>{t.wfRunNow}</button>}
                <div className="space-y-1">
                  <h4 className="font-semibold text-sm">{t.wfRuns}</h4>
                  {runs.map((r) => (
                    <button key={r.id} className="flex w-full items-center gap-2 text-sm text-start py-1"
                      onClick={() => loadRun(r.id).catch((e) => setError(e.message))}>
                      {badge(t[`wfRun_${r.status}`] || r.status, r.status)}
                      <span className="text-slate-500">{fmtDate(r.createdAt)} · {r.triggerType}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {activeRun && (
        <div className="card p-5 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-bold text-lg flex-1">{t.wfRunDetail}</h2>
            {badge(t[`wfRun_${activeRun.status}`] || activeRun.status, activeRun.status)}
            <span className="text-xs text-slate-500">{activeRun.triggerType} · {fmtDate(activeRun.createdAt)}</span>
          </div>
          {activeRun.error && <p className="text-sm text-rose-600">{activeRun.error}</p>}
          {canWrite && (
            <div className="flex flex-wrap gap-2">
              {['RUNNING', 'QUEUED'].includes(activeRun.status) && (
                <button className="btn-ghost"
                  onClick={() => runAction(`/api/v1/workflow-runs/${activeRun.id}/pause`)}>{t.wfPause}</button>
              )}
              {activeRun.status === 'PAUSED' && (
                <button className="btn-ghost"
                  onClick={() => runAction(`/api/v1/workflow-runs/${activeRun.id}/resume`)}>{t.wfResume}</button>
              )}
              {!['COMPLETED', 'FAILED', 'CANCELLED'].includes(activeRun.status) && (
                <button className="btn-ghost"
                  onClick={() => runAction(`/api/v1/workflow-runs/${activeRun.id}/cancel`)}>{t.wfCancelRun}</button>
              )}
            </div>
          )}
          <div className="space-y-2">
            {(activeRun.nodeRuns || []).map((nr) => (
              <div key={nr.id} className="border border-slate-200 dark:border-slate-800 rounded-xl p-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-sm flex-1">{nr.label}
                    <span className="text-slate-400 font-normal"> · {t[`wfNode_${nr.type}`] || nr.type}</span>
                  </span>
                  {badge(t[`wfNodeStatus_${nr.status}`] || nr.status, nr.status)}
                  <span className="text-xs text-slate-500">{t.wfAttempts}: {nr.attempts}</span>
                  {canWrite && nr.status === 'FAILED' && (
                    <button className="btn-ghost"
                      onClick={() => runAction(`/api/v1/workflow-runs/${activeRun.id}/nodes/${nr.nodeKey}/retry`)}>
                      {t.wfRetryNode}
                    </button>
                  )}
                </div>
                {nr.error && <p className="text-sm text-rose-600">{nr.error}</p>}
                {nr.status === 'WAITING_APPROVAL' && canWrite && (
                  <div className="flex flex-wrap gap-2">
                    <input className="input max-w-sm" placeholder={t.wfApprovalComment}
                      value={comment} onChange={(e) => setComment(e.target.value)} />
                    <button className="btn" onClick={() => runAction(
                      `/api/v1/workflow-runs/${activeRun.id}/nodes/${nr.nodeKey}/approve`,
                      { approve: true, comment })}>{t.wfApprove}</button>
                    <button className="btn-ghost" onClick={() => runAction(
                      `/api/v1/workflow-runs/${activeRun.id}/nodes/${nr.nodeKey}/approve`,
                      { approve: false, comment })}>{t.wfReject}</button>
                  </div>
                )}
                {nr.output && (
                  <details>
                    <summary className="text-sm cursor-pointer">{t.wfNodeOutput}</summary>
                    <pre className="text-xs whitespace-pre-wrap break-words bg-slate-100 dark:bg-slate-800 rounded-xl p-3 mt-1" dir="auto">
                      {typeof nr.output.text === 'string' ? nr.output.text : JSON.stringify(nr.output, null, 2)}
                    </pre>
                  </details>
                )}
              </div>
            ))}
          </div>
          {activeRun.finalOutput && (
            <div className="space-y-2">
              <h3 className="font-bold">{t.wfFinalOutput}</h3>
              <pre className="text-sm whitespace-pre-wrap break-words bg-slate-100 dark:bg-slate-800 rounded-2xl p-4" dir="auto">
                {activeRun.finalOutput}
              </pre>
              <div className="flex gap-2">
                <button className="btn-ghost"
                  onClick={() => navigator.clipboard?.writeText(activeRun.finalOutput)}>{t.copy}</button>
                <button className="btn-ghost" onClick={downloadOutput}>{t.wfDownload}</button>
              </div>
            </div>
          )}
          {activeRun.usage && (
            <p className="text-sm text-slate-500">
              {t.wfUsage}: {activeRun.usage.calls} {t.calls} · {activeRun.usage.totalTokens} {t.tokens}
              {' · '}{t.cost}: {activeRun.usage.estimatedCost === null
                ? t.unknown : `$${Number(activeRun.usage.estimatedCost).toFixed(6)}`}
            </p>
          )}
          <details>
            <summary className="font-bold cursor-pointer">{t.wfTimeline}</summary>
            <div className="mt-2 space-y-1">
              {(activeRun.events || []).map((e) => (
                <p key={e.id} className="text-sm">
                  <span className="text-slate-400">{fmtDate(e.createdAt)}</span> {e.message}
                </p>
              ))}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
