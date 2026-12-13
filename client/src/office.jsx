// Phase 4 — Virtual Office. Every status/activity shown comes from the
// DB snapshot (GET /office) and real agent:status socket events. There
// is no invented progress, task, or activity: currentActivity renders
// only while an agent is actually THINKING/WORKING.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { io } from 'socket.io-client';
import { api, apiStream } from './lib/api.js';
import { AgentAvatar, Markdown } from './agents.jsx';

export const OFFICE_STATUSES = ['AVAILABLE', 'THINKING', 'WORKING', 'WAITING',
  'REVIEWING', 'COMPLETED', 'FAILED', 'OFFLINE'];
const STATUS_COLOR = {
  AVAILABLE: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  WORKING: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200',
  THINKING: 'bg-violet-100 text-violet-800 dark:bg-violet-900 dark:text-violet-200',
  WAITING: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  REVIEWING: 'bg-sky-100 text-sky-800 dark:bg-sky-900 dark:text-sky-200',
  COMPLETED: 'bg-teal-100 text-teal-800 dark:bg-teal-900 dark:text-teal-200',
  FAILED: 'bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-200',
  OFFLINE: 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
};
const isWorking = (a) => ['THINKING', 'WORKING'].includes(a.status);

function statusLabel(t, status) {
  return t[`status_${status}`] || status;
}
function activityLabel(t, activity) {
  if (!activity) return null;
  return t[`activity_${activity}`] || activity;
}
export function OfficeStatusBadge({ t, status }) {
  const working = ['THINKING', 'WORKING'].includes(status);
  return <span className={`badge ${STATUS_COLOR[status] || STATUS_COLOR.OFFLINE}`}>
    <span className={`w-2 h-2 rounded-full bg-current ${working ? 'animate-pulse' : 'opacity-70'}`} />
    {statusLabel(t, status)}</span>;
}
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString() : null);
const fmtCost = (t, v) => (v === null || v === undefined ? t.unknown : `$${Number(v).toFixed(6)}`);

function DeskCard({ t, agent, onClick }) {
  const working = isWorking(agent);
  return <button onClick={() => onClick(agent.id)}
    className="card p-4 text-start hover:ring-2 hover:ring-brand-500 transition w-full">
    <div className="flex items-start justify-between gap-2">
      <div className={`rounded-3xl ${working ? 'ring-4 ring-indigo-300 dark:ring-indigo-700 animate-pulse' : ''}`}>
        <AgentAvatar agent={agent} size="w-14 h-14 text-lg" />
      </div>
      <OfficeStatusBadge t={t} status={agent.status} />
    </div>
    {/* the desk */}
    <div className="mt-3">
      <div className="h-2.5 rounded-full bg-amber-700/70 dark:bg-amber-800" />
      <div className="flex justify-between px-3"><span className="w-1.5 h-4 bg-amber-900/60" /><span className="w-1.5 h-4 bg-amber-900/60" /></div>
    </div>
    <div className="font-bold truncate">{agent.name}</div>
    <div className="text-sm text-brand-600 font-medium truncate">{agent.role}</div>
    <div className="text-xs text-slate-500 mt-1 truncate">
      {agent.teams.length ? agent.teams.map((x) => x.name).join(' · ') : t.noTeam}
    </div>
    {working && agent.currentActivity
      ? <div className="text-xs mt-2 font-medium text-indigo-600 dark:text-indigo-300">
          {activityLabel(t, agent.currentActivity)}…</div>
      : <div className="text-xs mt-2 text-slate-400">
          {agent.lastActivityAt ? `${t.lastActivity}: ${fmtDate(agent.lastActivityAt)}` : t.noActivityYet}
        </div>}
  </button>;
}

function GridCard({ t, agent, onClick }) {
  return <button onClick={() => onClick(agent.id)}
    className="card p-5 text-start hover:ring-2 hover:ring-brand-500 transition w-full">
    <div className="flex items-start justify-between gap-2">
      <AgentAvatar agent={agent} /><OfficeStatusBadge t={t} status={agent.status} />
    </div>
    <div className="mt-3 font-bold">{agent.name}</div>
    <div className="text-sm text-brand-600 font-medium">{agent.role}</div>
    <p className="text-sm text-slate-500 mt-2 line-clamp-2">{agent.description}</p>
    <div className="text-xs text-slate-500 mt-3">
      {agent.teams.length ? agent.teams.map((x) => x.name).join(' · ') : t.noTeam}
      {isWorking(agent) && agent.currentActivity
        ? ` · ${activityLabel(t, agent.currentActivity)}…` : ''}
    </div>
  </button>;
}

function QuickChat({ t, agent }) {
  const [conversationId, setConversationId] = useState('');
  const [turns, setTurns] = useState([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const content = input.trim();
    if (!content || busy) return;
    setBusy(true); setError(''); setStreaming(''); setInput('');
    setTurns((x) => [...x, { role: 'user', content }]);
    try {
      let id = conversationId;
      if (!id) {
        const d = await api('/api/v1/conversations', { method: 'POST', body: { agentId: agent.id } });
        id = d.conversation.id; setConversationId(id);
      }
      let text = '';
      let streamError = '';
      await apiStream(`/api/v1/conversations/${id}/messages/stream`, { content },
        (event, payload) => {
          if (event === 'delta') { text += payload.text; setStreaming(text); }
          else if (event === 'error') streamError = payload.error?.message || 'Stream error';
        });
      if (streamError) setError(streamError);
      if (text) setTurns((x) => [...x, { role: 'assistant', content: text }]);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); setStreaming(''); }
  };
  return <div className="space-y-3">
    <div className="space-y-2 max-h-64 overflow-auto pe-1">
      {turns.length === 0 && !busy && <p className="text-sm text-slate-500">{t.quickChatNote}</p>}
      {turns.map((m, i) => <div key={i}
        className={`rounded-2xl p-3 ${m.role === 'user'
          ? 'bg-brand-600 text-white ms-8' : 'bg-slate-50 dark:bg-slate-800/60 me-8'}`}>
        {m.role === 'user'
          ? <p className="text-sm whitespace-pre-wrap">{m.content}</p>
          : <Markdown text={m.content} />}
      </div>)}
      {busy && <div className="rounded-2xl p-3 bg-slate-50 dark:bg-slate-800/60 me-8">
        {streaming ? <Markdown text={streaming} /> : <p className="text-sm text-slate-500">{t.thinking}</p>}
      </div>}
    </div>
    {error && <p className="text-sm text-rose-600">{error}</p>}
    <div className="flex gap-2">
      <textarea className="input flex-1" rows={2} placeholder={t.messagePlaceholder}
        value={input} onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
        }} />
      <button className="btn self-end" disabled={busy || !input.trim()} onClick={send}>
        {busy ? t.working : t.send}</button>
    </div>
  </div>;
}

function AgentPanel({ t, agent, onClose }) {
  if (!agent) return null;
  const u = agent.usage;
  return <div className="fixed inset-0 z-30 bg-black/50 flex items-end sm:items-center justify-center p-3"
    onClick={onClose}>
    <div className="card w-full max-w-xl p-6 max-h-[92vh] overflow-auto" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex gap-3 min-w-0">
          <AgentAvatar agent={agent} size="w-14 h-14 text-lg" />
          <div className="min-w-0">
            <div className="font-bold text-lg truncate">{agent.name}</div>
            <div className="text-brand-600 text-sm font-medium truncate">{agent.role}</div>
            <div className="text-xs text-slate-500">{agent.category}</div>
          </div>
        </div>
        <button className="btn-ghost" onClick={onClose} aria-label={t.close}>✕</button>
      </div>
      <dl className="mt-5 space-y-2 text-sm">
        <div className="flex justify-between gap-3"><dt className="text-slate-500">{t.status}</dt>
          <dd><OfficeStatusBadge t={t} status={agent.status} /></dd></div>
        {isWorking(agent) && agent.currentActivity && <div className="flex justify-between gap-3">
          <dt className="text-slate-500">{t.currentActivity}</dt>
          <dd className="font-medium">{activityLabel(t, agent.currentActivity)}</dd></div>}
        <div className="flex justify-between gap-3"><dt className="text-slate-500">{t.provider}</dt>
          <dd className="text-end">{agent.provider
            ? `${agent.provider.name}${agent.provider.source === 'organization-default' ? ` (${t.orgDefault})` : ''}`
            : t.noneAssigned}</dd></div>
        <div className="flex justify-between gap-3"><dt className="text-slate-500">{t.model}</dt>
          <dd className="text-end">{agent.model
            ? `${agent.model.name}${agent.model.source === 'organization-default' ? ` (${t.orgDefault})` : ''}`
            : t.noneAssigned}</dd></div>
        <div className="flex justify-between gap-3"><dt className="text-slate-500">{t.teams}</dt>
          <dd className="text-end">{agent.teams.length
            ? agent.teams.map((x) => x.isLeader ? `${x.name} ★` : x.name).join(', ') : t.noTeam}</dd></div>
        <div className="flex justify-between gap-3"><dt className="text-slate-500">{t.lastActivity}</dt>
          <dd className="text-end">{agent.lastActivityAt ? fmtDate(agent.lastActivityAt) : t.noActivityYet}</dd></div>
      </dl>
      {agent.description && <p className="text-sm mt-4">{agent.description}</p>}
      <h3 className="font-bold text-sm mt-5 mb-2">{t.performance}</h3>
      {u.calls === 0
        ? <p className="text-sm text-slate-500">{t.noUsageYet}</p>
        : <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
            {[[t.calls, u.calls],
              [t.successRate, u.successRate === null ? t.unknown : `${Math.round(u.successRate * 100)}%`],
              [t.tokens, u.inputTokens + u.outputTokens],
              [t.cost, fmtCost(t, u.estimatedCost)]].map(([label, v]) => (
              <div key={label} className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
                <div className="font-extrabold">{v}</div>
                <div className="text-xs text-slate-500">{label}</div>
              </div>))}
          </div>}
      <h3 className="font-bold text-sm mt-5 mb-2">{t.quickChat}</h3>
      <QuickChat key={agent.id} t={t} agent={agent} />
      <div className="flex flex-wrap gap-2 mt-5">
        <Link className="btn" to={`/agents/${agent.id}`}>{t.openAgent} →</Link>
        <Link className="btn-ghost" to={`/chat/${agent.id}`}>{t.chatWith}</Link>
      </div>
    </div>
  </div>;
}

function TeamsManager({ t, session, teams, agents, reload }) {
  const canWrite = ['OWNER', 'ADMIN', 'MEMBER'].includes(session.role);
  const [form, setForm] = useState({ name: '', description: '', instructions: '', leaderAgentId: '' });
  const [memberIds, setMemberIds] = useState([]);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const activeAgents = agents.filter((a) => !a.isArchived);
  const act = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); await reload(); } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  const toggleMember = (id) => setMemberIds((ids) => {
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
    if (form.leaderAgentId && !next.includes(form.leaderAgentId)) {
      setForm((f) => ({ ...f, leaderAgentId: '' }));
    }
    return next;
  });
  const startEdit = (team) => {
    setEditing(team.id);
    setForm({
      name: team.name, description: team.description,
      instructions: team.instructions, leaderAgentId: team.leaderAgentId || '',
    });
    setMemberIds(team.members.map((m) => m.agentId));
  };
  const reset = () => {
    setEditing(null); setMemberIds([]);
    setForm({ name: '', description: '', instructions: '', leaderAgentId: '' });
  };
  const submit = () => act(async () => {
    if (editing) {
      const team = teams.find((x) => x.id === editing);
      await api(`/api/v1/teams/${editing}`, {
        method: 'PATCH',
        body: {
          name: form.name, description: form.description,
          instructions: form.instructions,
          leaderAgentId: form.leaderAgentId || null,
        },
      }).catch(async (e) => {
        // Leader may be a newly-checked member: add members first, retry.
        if (e.code !== 'LEADER_NOT_MEMBER') throw e;
        for (const id of memberIds.filter((x) => !team.members.some((m) => m.agentId === x))) {
          await api(`/api/v1/teams/${editing}/members`, { method: 'POST', body: { agentId: id } });
        }
        await api(`/api/v1/teams/${editing}`, {
          method: 'PATCH',
          body: {
            name: form.name, description: form.description,
            instructions: form.instructions, leaderAgentId: form.leaderAgentId || null,
          },
        });
      });
      for (const id of memberIds.filter((x) => !team.members.some((m) => m.agentId === x))) {
        await api(`/api/v1/teams/${editing}/members`, { method: 'POST', body: { agentId: id } })
          .catch((e) => { if (e.code !== 'ALREADY_MEMBER') throw e; });
      }
      for (const m of team.members.filter((m) => !memberIds.includes(m.agentId))) {
        await api(`/api/v1/teams/${editing}/members/${m.agentId}`, { method: 'DELETE' });
      }
    } else {
      await api('/api/v1/teams', {
        method: 'POST',
        body: {
          name: form.name, description: form.description,
          instructions: form.instructions, memberAgentIds: memberIds,
          leaderAgentId: form.leaderAgentId || null,
        },
      });
    }
    reset();
  });

  return <div className="space-y-4">
    {error && <p className="text-sm text-rose-600">{error}</p>}
    <div className="grid lg:grid-cols-2 gap-4">
      {teams.map((team) => <div key={team.id} className="card p-5 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="font-bold">{team.name}</div>
            {team.description && <p className="text-sm text-slate-500">{team.description}</p>}
            <div className="text-xs text-slate-500 mt-1">
              {team.memberCount} {t.members}
              {team.leader ? ` · ★ ${team.leader.name}` : ` · ${t.noLeader}`}
            </div>
          </div>
          {canWrite && <div className="flex gap-1 shrink-0">
            <button className="btn-ghost !px-2 !py-1 text-xs" onClick={() => startEdit(team)}>{t.edit}</button>
            <button className="btn-ghost !px-2 !py-1 text-xs !border-rose-300 text-rose-600"
              disabled={busy}
              onClick={() => act(() => api(`/api/v1/teams/${team.id}`, { method: 'DELETE' }))}>
              {t.deleteTeam}</button>
          </div>}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {OFFICE_STATUSES.filter((s) => team.statusSummary[s] > 0).map((s) => (
            <span key={s} className={`badge ${STATUS_COLOR[s]}`}>
              {statusLabel(t, s)} · {team.statusSummary[s]}</span>))}
          {team.memberCount === 0 && <span className="text-sm text-slate-500">{t.noMembers}</span>}
        </div>
        <ul className="space-y-1.5">
          {team.members.map((m) => <li key={m.agentId} className="flex items-center gap-2 text-sm">
            <AgentAvatar agent={m.agent} size="w-8 h-8 text-xs" />
            <span className="font-medium truncate">{m.agent.name}</span>
            {m.isLeader && <span title={t.leader}>★</span>}
            <span className="text-slate-500 truncate">{m.agent.role}</span>
            <span className="ms-auto"><OfficeStatusBadge t={t} status={m.agent.status} /></span>
          </li>)}
        </ul>
        {team.instructions && <p className="text-xs text-slate-500 whitespace-pre-wrap">{team.instructions}</p>}
      </div>)}
      {teams.length === 0 && <p className="text-sm text-slate-500">{t.noTeams}</p>}
    </div>
    {canWrite && <div className="card p-5 space-y-3">
      <h2 className="font-bold">{editing ? t.editTeam : t.createTeam}</h2>
      <div className="grid sm:grid-cols-2 gap-3">
        <div><label className="label">{t.teamName}</label>
          <input className="input" value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
        <div><label className="label">{t.leader}</label>
          <select className="input" value={form.leaderAgentId}
            onChange={(e) => setForm({ ...form, leaderAgentId: e.target.value })}>
            <option value="">{t.noLeader}</option>
            {activeAgents.filter((a) => memberIds.includes(a.id)).map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>))}
          </select></div>
      </div>
      <div><label className="label">{t.description}</label>
        <input className="input" value={form.description}
          onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
      <div><label className="label">{t.teamInstructions}</label>
        <textarea className="input" rows={2} value={form.instructions}
          onChange={(e) => setForm({ ...form, instructions: e.target.value })} /></div>
      <div>
        <span className="label">{t.members}</span>
        <div className="flex flex-wrap gap-2">
          {activeAgents.map((a) => <label key={a.id}
            className={`badge cursor-pointer border ${memberIds.includes(a.id)
              ? 'bg-brand-600 text-white border-brand-600'
              : 'border-slate-300 dark:border-slate-700'}`}>
            <input type="checkbox" className="hidden" checked={memberIds.includes(a.id)}
              onChange={() => toggleMember(a.id)} />{a.name}</label>)}
        </div>
      </div>
      <div className="flex gap-2">
        <button className="btn" disabled={busy || !form.name.trim()} onClick={submit}>
          {busy ? t.working : editing ? t.save : t.createTeam}</button>
        {editing && <button className="btn-ghost" onClick={reset}>{t.cancel}</button>}
      </div>
    </div>}
  </div>;
}

export function OfficePage({ t, session }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [view, setView] = useState('office');
  const [search, setSearch] = useState('');
  const [teamFilter, setTeamFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [showTeams, setShowTeams] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const includeArchivedRef = useRef(false);
  includeArchivedRef.current = includeArchived;

  const reload = useCallback(async () => {
    const q = includeArchivedRef.current ? '?includeArchived=true' : '';
    const d = await api(`/api/v1/office${q}`);
    setData(d);
    return d;
  }, []);

  useEffect(() => { reload().catch((e) => setError(e.message)); }, [reload, includeArchived]);

  useEffect(() => {
    const socket = io({ withCredentials: true });
    socket.on('connect', () => setLive(true));
    socket.on('disconnect', () => setLive(false));
    socket.on('connect_error', () => setLive(false));
    socket.on('office:snapshot', (snapshot) => {
      if (includeArchivedRef.current) reload().catch(() => {});
      else setData(snapshot);
    });
    socket.on('agent:status', (event) => {
      setData((prev) => {
        if (!prev) return prev;
        const known = prev.agents.some((a) => a.id === event.agentId);
        if (!known) { reload().catch(() => {}); return prev; }
        if (event.isArchived && !includeArchivedRef.current) {
          return { ...prev, agents: prev.agents.filter((a) => a.id !== event.agentId) };
        }
        return {
          ...prev,
          agents: prev.agents.map((a) => (a.id === event.agentId
            ? {
              ...a, status: event.status, isArchived: event.isArchived,
              currentActivity: event.currentActivity,
              lastActivityAt: ['chat', 'playground'].includes(event.activity)
                ? event.timestamp : a.lastActivityAt,
            } : a)),
        };
      });
    });
    socket.on('team:updated', () => { reload().catch(() => {}); });
    return () => socket.disconnect();
  }, [reload]);

  const agents = useMemo(() => {
    if (!data) return [];
    const needle = search.trim().toLowerCase();
    return data.agents.filter((a) => {
      if (teamFilter && !a.teams.some((x) => x.id === teamFilter)) return false;
      if (statusFilter && a.status !== statusFilter) return false;
      if (needle && ![a.name, a.role, a.category, a.description]
        .join(' ').toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [data, search, teamFilter, statusFilter]);

  if (error && !data) return <p className="text-rose-600">{error}</p>;
  if (!data) return <p>{t.loading}</p>;
  const selected = data.agents.find((a) => a.id === selectedId) || null;
  const views = [['office', t.viewOffice], ['grid', t.viewGrid], ['list', t.viewList], ['board', t.viewBoard]];

  return <div className="space-y-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold">{t.teamRoom}</h1>
        <p className="text-sm text-slate-500 mt-1">{t.officeNote}</p>
      </div>
      <div className="flex items-center gap-2">
        <span className={`badge ${live
          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200'
          : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400'}`}>
          <span className={`w-2 h-2 rounded-full bg-current ${live ? 'animate-pulse' : ''}`} />
          {live ? t.live : t.offlineConn}</span>
        <button className="btn-ghost" onClick={() => setShowTeams(!showTeams)}>
          {showTeams ? t.hideTeams : t.manageTeams}</button>
      </div>
    </div>

    <div className="flex flex-wrap gap-2 text-sm">
      <span className="badge bg-slate-200 dark:bg-slate-800">{data.summary.totalAgents} {t.agentsCount}</span>
      <span className="badge bg-slate-200 dark:bg-slate-800">{data.summary.totalTeams} {t.teams}</span>
      {OFFICE_STATUSES.filter((s) => data.summary.byStatus[s] > 0).map((s) => (
        <span key={s} className={`badge ${STATUS_COLOR[s]}`}>
          {statusLabel(t, s)} · {data.summary.byStatus[s]}</span>))}
    </div>

    {showTeams && <TeamsManager t={t} session={session} teams={data.teams}
      agents={data.agents} reload={reload} />}

    <div className="flex flex-wrap items-center gap-2">
      <div className="flex rounded-xl border border-slate-300 dark:border-slate-700 overflow-hidden">
        {views.map(([key, label]) => <button key={key} onClick={() => setView(key)}
          className={`px-3 py-2 text-sm font-medium ${view === key
            ? 'bg-brand-600 text-white' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
          {label}</button>)}
      </div>
      <input className="input !w-52" placeholder={t.searchAgents} value={search}
        onChange={(e) => setSearch(e.target.value)} />
      <select className="input !w-48" value={teamFilter} onChange={(e) => setTeamFilter(e.target.value)}>
        <option value="">{t.allTeams}</option>
        {data.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
      </select>
      <select className="input !w-44" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
        <option value="">{t.allStatuses}</option>
        {OFFICE_STATUSES.map((s) => <option key={s} value={s}>{statusLabel(t, s)}</option>)}
      </select>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={includeArchived}
          onChange={(e) => setIncludeArchived(e.target.checked)} />{t.showArchived}
      </label>
    </div>

    {agents.length === 0 && <p className="text-sm text-slate-500">{t.noAgentsMatch}</p>}

    {view === 'office' && agents.length > 0 && <div
      className="rounded-3xl border border-slate-200 dark:border-slate-800 p-4 sm:p-6 bg-gradient-to-b from-sky-50 to-amber-50 dark:from-slate-900 dark:to-slate-900/60">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {agents.map((a) => <DeskCard key={a.id} t={t} agent={a} onClick={setSelectedId} />)}
      </div>
    </div>}

    {view === 'grid' && <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
      {agents.map((a) => <GridCard key={a.id} t={t} agent={a} onClick={setSelectedId} />)}
    </div>}

    {view === 'list' && agents.length > 0 && <div className="card overflow-x-auto">
      <table className="w-full text-sm min-w-[720px]">
        <thead><tr className="text-start text-slate-500 border-b border-slate-200 dark:border-slate-800">
          <th className="p-3 font-medium">{t.agentName}</th>
          <th className="p-3 font-medium">{t.role}</th>
          <th className="p-3 font-medium">{t.teams}</th>
          <th className="p-3 font-medium">{t.model}</th>
          <th className="p-3 font-medium">{t.status}</th>
          <th className="p-3 font-medium">{t.lastActivity}</th>
        </tr></thead>
        <tbody>{agents.map((a) => <tr key={a.id}
          className="border-b border-slate-100 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer"
          onClick={() => setSelectedId(a.id)}>
          <td className="p-3"><span className="flex items-center gap-2 font-medium">
            <AgentAvatar agent={a} size="w-8 h-8 text-xs" />{a.name}</span></td>
          <td className="p-3">{a.role}</td>
          <td className="p-3">{a.teams.length ? a.teams.map((x) => x.name).join(', ') : t.noTeam}</td>
          <td className="p-3">{a.model?.name || t.noneAssigned}</td>
          <td className="p-3"><OfficeStatusBadge t={t} status={a.status} />
            {isWorking(a) && a.currentActivity
              && <span className="block text-xs mt-1">{activityLabel(t, a.currentActivity)}…</span>}</td>
          <td className="p-3 text-slate-500">{a.lastActivityAt ? fmtDate(a.lastActivityAt) : t.noActivityYet}</td>
        </tr>)}</tbody>
      </table>
    </div>}

    {view === 'board' && <div className="flex gap-3 overflow-x-auto pb-2">
      {OFFICE_STATUSES.map((status) => {
        const column = agents.filter((a) => a.status === status);
        return <div key={status} className="w-64 shrink-0">
          <div className={`badge ${STATUS_COLOR[status]} mb-2`}>
            {statusLabel(t, status)} · {column.length}</div>
          <div className="space-y-2">
            {column.map((a) => <button key={a.id} onClick={() => setSelectedId(a.id)}
              className="card p-3 w-full text-start hover:ring-2 hover:ring-brand-500 transition">
              <span className="flex items-center gap-2">
                <AgentAvatar agent={a} size="w-9 h-9 text-xs" />
                <span className="min-w-0">
                  <span className="block font-bold truncate">{a.name}</span>
                  <span className="block text-xs text-brand-600 truncate">{a.role}</span>
                </span>
              </span>
              {isWorking(a) && a.currentActivity
                && <span className="block text-xs mt-2">{activityLabel(t, a.currentActivity)}…</span>}
            </button>)}
            {column.length === 0 && <p className="text-xs text-slate-400 px-1">{t.emptyColumn}</p>}
          </div>
        </div>;
      })}
    </div>}

    <AgentPanel t={t} agent={selected} onClose={() => setSelectedId(null)} />
  </div>;
}
