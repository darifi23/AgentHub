// Phase 8 — SaaS readiness UI: analytics, organization/members/plan/
// audit settings, notifications bell, org switcher, invite accept.
// Billing is preparation only: upgrade buttons are disabled with an
// honest "billing not connected" note — never a fake checkout.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from './lib/api.js';

const fmtBytes = (n) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB`
  : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB`
  : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
const fmtNum = (n) => (n ?? 0).toLocaleString();
const fmtCost = (v, t) => v === null || v === undefined ? t.unknown : `$${Number(v).toFixed(4)}`;

export function OrgSwitcher({ t, session, setSession }) {
  const [orgs, setOrgs] = useState(session.organizations || []);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/api/v1/organizations').then((d) => setOrgs(d.organizations)).catch(() => {});
  }, [session.organization.id]);
  const switchOrg = async (id) => {
    if (id === session.organization.id) return;
    setBusy(true);
    try {
      const d = await api(`/api/v1/organizations/${id}/switch`, { method: 'POST' });
      setSession({ ...session, organization: d.organization, role: d.role });
      window.location.assign('/');
    } catch { setBusy(false); }
  };
  const createOrg = async () => {
    const name = window.prompt(t.newOrganization);
    if (!name?.trim()) return;
    setBusy(true);
    try {
      const d = await api('/api/v1/organizations', { method: 'POST', body: { name: name.trim() } });
      setSession({ ...session, organization: d.organization, role: d.role });
      window.location.assign('/');
    } catch (e) { window.alert(e.message); setBusy(false); }
  };
  return <div className="space-y-2">
    <label className="text-xs text-slate-400">{t.organization}</label>
    <select className="input !bg-slate-900 !border-slate-700 text-slate-100" value={session.organization.id}
      disabled={busy} onChange={(e) => switchOrg(e.target.value)} aria-label={t.switchOrganization}>
      {orgs.map((o) => <option key={o.id} value={o.id}>{o.name} · {o.role}</option>)}
    </select>
    <button className="btn-ghost w-full justify-center !border-slate-700" disabled={busy} onClick={createOrg}>
      + {t.newOrganization}</button>
  </div>;
}

export function NotificationsBell({ t }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const load = () => api('/api/v1/notifications?limit=30')
    .then((d) => { setItems(d.notifications); setUnread(d.unreadCount); }).catch(() => {});
  useEffect(() => { load(); const id = setInterval(load, 60000); return () => clearInterval(id); }, []);
  const markAll = async () => { await api('/api/v1/notifications/read-all', { method: 'POST' }).catch(() => {}); load(); };
  const markOne = async (n) => {
    if (!n.isRead) await api(`/api/v1/notifications/${n.id}/read`, { method: 'PATCH' }).catch(() => {});
    load();
  };
  return <div className="relative">
    <button className="btn-ghost !border-slate-700 relative" onClick={() => { setOpen(!open); load(); }}
      aria-label={t.notifications}>
      🔔{unread > 0 && <span className="badge bg-rose-600 text-white ms-1">{unread}</span>}
    </button>
    {open && <div className="absolute end-0 mt-2 w-80 max-w-[85vw] card p-3 z-30 text-slate-900 dark:text-slate-100">
      <div className="flex items-center justify-between mb-2">
        <span className="font-bold text-sm">{t.notifications}</span>
        <button className="text-xs text-brand-600 font-medium" onClick={markAll}>{t.markAllRead}</button>
      </div>
      {items.length === 0 && <p className="text-sm text-slate-500">{t.noNotifications}</p>}
      <ul className="space-y-2 max-h-80 overflow-auto">
        {items.map((n) => <li key={n.id}
          className={`text-sm rounded-xl p-2 ${n.isRead ? 'opacity-60' : 'bg-brand-50 dark:bg-slate-800'}`}>
          <button className="text-start w-full" onClick={() => markOne(n)}>
            <span className="font-medium block">{n.title}</span>
            {n.body && <span className="text-xs text-slate-500 block">{n.body}</span>}
            <span className="text-xs text-slate-400">{new Date(n.createdAt).toLocaleString()}</span>
          </button>
          {n.data?.link && <Link className="text-xs text-brand-600 font-medium" to={n.data.link}
            onClick={() => setOpen(false)}>{t.open} →</Link>}
        </li>)}
      </ul>
    </div>}
  </div>;
}

export function InvitePage({ t, session, setSession }) {
  const { token } = useParams();
  const navigate = useNavigate();
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ name: '', password: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api(`/api/v1/invites/${token}`).then((d) => setInvite(d.invite)).catch((e) => setError(e.message));
  }, [token]);
  const accept = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const body = session ? {} : form;
      const d = await api(`/api/v1/invites/${token}/accept`, { method: 'POST', body });
      setSession(d); navigate('/');
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-slate-950 via-indigo-950 to-slate-900">
    <div className="w-full max-w-md card p-6 space-y-4">
      <div className="text-2xl font-extrabold">Agent<span className="text-brand-500">Hub</span></div>
      <h1 className="font-bold">{t.inviteTitle}</h1>
      {error && <p className="text-sm text-rose-600">{error}</p>}
      {!invite && !error && <p>{t.loading}</p>}
      {invite && <>
        <p className="text-sm">{t.inviteBody} <strong>{invite.organization.name}</strong>
          {' · '}{invite.email} · {invite.role} · {invite.status}</p>
        <p className="text-xs text-slate-500">{t.expires}: {new Date(invite.expiresAt).toLocaleString()}</p>
        {invite.status !== 'PENDING'
          ? <p className="text-sm text-rose-600">{t.inviteNotPending}</p>
          : <form onSubmit={accept} className="space-y-3">
            {!session && <>
              <div><label className="label">{t.name}</label>
                <input className="input" required value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
              <div><label className="label">{t.password}</label>
                <input className="input" type="password" required minLength={8} value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })} /></div>
              <p className="text-xs text-slate-500">{t.inviteExistingHint}</p>
            </>}
            {session && <p className="text-sm text-slate-500">{session.user.email}</p>}
            <button className="btn w-full justify-center" disabled={busy}>{t.acceptInvite}</button>
          </form>}
        <Link className="text-brand-600 text-sm font-medium" to="/login">{t.login}</Link>
      </>}
    </div></div>;
}

function BarChart({ data, valueKey, label }) {
  const max = Math.max(1, ...data.map((d) => d[valueKey] || 0));
  if (!data.length) return null;
  return <div>
    <div className="text-xs text-slate-500 mb-1">{label}</div>
    <svg viewBox={`0 0 ${Math.max(data.length * 28, 120)} 110`} className="w-full h-28" role="img" aria-label={label}>
      {data.map((d, i) => {
        const h = Math.max(2, ((d[valueKey] || 0) / max) * 84);
        return <g key={d.bucket}>
          <rect x={i * 28 + 4} y={92 - h} width={18} height={h} rx={3} className="fill-brand-600" />
          <text x={i * 28 + 13} y={104} textAnchor="middle" fontSize="7" className="fill-slate-500">
            {d.bucket.slice(5)}
          </text>
          <title>{`${d.bucket}: ${d[valueKey]}`}</title>
        </g>;
      })}
    </svg>
  </div>;
}

function AggTable({ t, title, rows }) {
  return <div className="card p-5 overflow-x-auto">
    <h2 className="font-bold mb-3">{title}</h2>
    {rows.length === 0 ? <p className="text-sm text-slate-500">{t.noData}</p> : (
      <table className="w-full text-sm">
        <thead><tr className="text-start text-xs text-slate-500">
          <th className="py-1 pe-2 text-start">{t.name}</th><th className="pe-2 text-start">{t.calls}</th>
          <th className="pe-2 text-start">{t.tokens}</th><th className="pe-2 text-start">{t.cost}</th>
          <th className="text-start">{t.successRate}</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key} className="border-t border-slate-100 dark:border-slate-800">
          <td className="py-1.5 pe-2 font-medium">{r.label}</td>
          <td className="pe-2">{fmtNum(r.calls)}</td>
          <td className="pe-2">{fmtNum(r.totalTokens)}</td>
          <td className="pe-2">{fmtCost(r.estimatedCost, t)}
            {r.unknownCostRecords > 0 && <span className="text-xs text-slate-500">
              {' '}({t.known}: {fmtCost(r.knownCost, t)}, {r.unknownCostRecords} {t.unknownRecords})</span>}</td>
          <td>{r.successRate === null ? '—' : `${Math.round(r.successRate * 100)}%`}</td>
        </tr>)}</tbody>
      </table>)}
  </div>;
}

export function AnalyticsPage({ t }) {
  const [days, setDays] = useState(30);
  const [granularity, setGranularity] = useState('day');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const to = new Date(); const from = new Date(to.getTime() - days * 24 * 3600 * 1000);
    api(`/api/v1/analytics?from=${from.toISOString()}&to=${to.toISOString()}&granularity=${granularity}`)
      .then(setData).catch((e) => setError(e.message));
  }, [days, granularity]);
  if (error) return <p className="text-rose-600">{error}</p>;
  if (!data) return <p>{t.loading}</p>;
  const tot = data.totals;
  const cards = [
    [t.calls, fmtNum(tot.calls)], [t.tokens, fmtNum(tot.totalTokens)],
    [t.cost, fmtCost(tot.estimatedCost, t)],
    [t.successRate, tot.successRate === null ? '—' : `${Math.round(tot.successRate * 100)}%`],
    [t.failedExecutions, fmtNum(data.executions.failed + data.workflowRuns.failed)],
    [t.avgDuration, tot.avgDurationMs === null ? '—' : `${fmtNum(tot.avgDurationMs)} ms`],
  ];
  return <div className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-bold">{t.analytics}</h1>
      <div className="flex gap-2">
        <select className="input !w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>7 {t.days}</option><option value={30}>30 {t.days}</option>
          <option value={90}>90 {t.days}</option><option value={365}>365 {t.days}</option>
        </select>
        <select className="input !w-auto" value={granularity} onChange={(e) => setGranularity(e.target.value)}>
          <option value="day">{t.daily}</option><option value="month">{t.monthly}</option>
        </select>
      </div>
    </div>
    <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">{cards.map(([label, v]) => (
      <div key={label} className="card p-4"><div className="text-xl font-extrabold">{v}</div>
        <div className="text-xs text-slate-500 mt-1">{label}</div></div>))}
    </div>
    {tot.unknownCostRecords > 0 && <p className="text-sm text-amber-600">
      {t.unknownCostNote} {fmtCost(tot.knownCost, t)} · {tot.unknownCostRecords} {t.unknownRecords}</p>}
    <div className="card p-5 space-y-4">
      <BarChart data={data.series} valueKey="calls" label={t.calls} />
      <BarChart data={data.series} valueKey="totalTokens" label={t.tokens} />
      {data.series.length === 0 && <p className="text-sm text-slate-500">{t.noData}</p>}
    </div>
    <div className="grid lg:grid-cols-2 gap-4">
      <AggTable t={t} title={t.byProvider} rows={data.byProvider} />
      <AggTable t={t} title={t.byModel} rows={data.byModel} />
      <AggTable t={t} title={t.byAgent} rows={data.byAgent} />
      <AggTable t={t} title={t.byTeam} rows={data.byTeam} />
    </div>
    <p className="text-xs text-slate-500">{data.teamAttributionNote}</p>
    <div className="card p-5 text-sm space-y-1">
      <h2 className="font-bold">{t.executions}</h2>
      <p>{t.tasks}: {data.executions.total} · {t.completed} {data.executions.completed}
        {' · '}{t.failed} {data.executions.failed}</p>
      <p>{t.workflows}: {data.workflowRuns.total} · {t.completed} {data.workflowRuns.completed}
        {' · '}{t.failed} {data.workflowRuns.failed}</p>
    </div>
  </div>;
}

function UsageBars({ t, plan }) {
  const label = {
    members: t.members, agents: t.agents, teams: t.teams, workflows: t.workflows,
    documents: t.documents, storageBytes: t.storage, monthlyAiCalls: t.monthlyAiCalls,
    monthlyTokens: t.monthlyTokens, monthlyExecutions: t.monthlyExecutions,
  };
  return <div className="space-y-3">{plan.limits.map((l) => {
    const pct = Math.min(100, Math.round(l.ratio * 100));
    const shown = l.key === 'storageBytes'
      ? `${fmtBytes(l.current)} / ${fmtBytes(l.max)}` : `${fmtNum(l.current)} / ${fmtNum(l.max)}`;
    return <div key={l.key}>
      <div className="flex justify-between text-sm">
        <span>{label[l.key] || l.key}</span>
        <span className={l.exceeded ? 'text-rose-600 font-bold' : l.warning ? 'text-amber-600 font-bold' : ''}>
          {shown} ({pct}%){l.warning && ` · ${t.limitWarning}`}</span>
      </div>
      <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
        <div className={`h-full ${l.exceeded ? 'bg-rose-600' : l.warning ? 'bg-amber-500' : 'bg-brand-600'}`}
          style={{ width: `${pct}%` }} />
      </div>
    </div>;
  })}</div>;
}

export function SaasSettings({ t, session, setSession, tab }) {
  const [msg, setMsg] = useState(''); const [error, setError] = useState('');
  const [orgName, setOrgName] = useState(session.organization.name);
  const [slug, setSlug] = useState(session.organization.slug);
  const [members, setMembers] = useState([]);
  const [invites, setInvites] = useState([]);
  const [inviteForm, setInviteForm] = useState({ email: '', role: 'MEMBER' });
  const [inviteLink, setInviteLink] = useState('');
  const [plan, setPlan] = useState(null);
  const [audit, setAudit] = useState(null);
  const [auditFilter, setAuditFilter] = useState('');
  const isAdmin = ['OWNER', 'ADMIN'].includes(session.role);
  const isOwner = session.role === 'OWNER';
  const loadMembers = () => api('/api/v1/members').then((d) => setMembers(d.members)).catch((e) => setError(e.message));
  const loadInvites = () => isAdmin
    && api('/api/v1/organization/invites').then((d) => setInvites(d.invites)).catch(() => {});
  const loadPlan = () => api('/api/v1/plan').then(setPlan).catch((e) => setError(e.message));
  const loadAudit = (page = 1) => isAdmin && api(
    `/api/v1/audit-logs?page=${page}&limit=30${auditFilter ? `&action=${encodeURIComponent(auditFilter)}` : ''}`)
    .then(setAudit).catch((e) => setError(e.message));
  useEffect(() => { loadMembers(); loadInvites(); loadPlan(); loadAudit(); }, [session.organization.id]);
  const act = async (fn, okMsg = t.saved) => {
    setError(''); setMsg('');
    try { const d = await fn(); setMsg(okMsg); return d; }
    catch (e) { setError(e.message); return null; }
  };
  const saveOrg = () => act(async () => {
    const d = await api('/api/v1/organization', { method: 'PATCH', body: { name: orgName, slug } });
    setSession({ ...session, organization: d.organization });
  });
  const sendInvite = () => act(async () => {
    const d = await api('/api/v1/organization/invites', { method: 'POST', body: inviteForm });
    setInviteLink(`${window.location.origin}${d.invitePath}`);
    setInviteForm({ email: '', role: 'MEMBER' }); loadInvites();
  }, t.inviteCreated);
  const resend = (inv) => act(async () => {
    const d = await api(`/api/v1/organization/invites/${inv.id}/resend`, { method: 'POST' });
    setInviteLink(`${window.location.origin}${d.invitePath}`); loadInvites();
  }, t.inviteCreated);
  const changeRole = (m, role) => act(async () => {
    await api(`/api/v1/members/${m.id}/role`, { method: 'PATCH', body: { role } });
    if (m.isSelf) setSession({ ...session, role });
    loadMembers();
  });
  const removeMember = (m) => window.confirm(`${t.removeMember}: ${m.email}?`)
    && act(async () => { await api(`/api/v1/members/${m.id}`, { method: 'DELETE' }); loadMembers(); });
  const leave = () => window.confirm(t.leaveConfirm) && act(async () => {
    const d = await api('/api/v1/organization/leave', { method: 'POST' });
    if (d.organization) { setSession({ ...session, organization: d.organization, role: d.role }); window.location.assign('/'); }
    else window.location.assign('/login');
  });
  const transfer = (m) => window.confirm(`${t.transferOwnership}: ${m.email}?`)
    && act(async () => {
      await api('/api/v1/organization/transfer-ownership', { method: 'POST', body: { membershipId: m.id } });
      setSession({ ...session, role: 'ADMIN' }); loadMembers();
    });
  const changePlan = (target) => act(async () => {
    const d = await api('/api/v1/plan', { method: 'PATCH', body: { plan: target, planSource: 'manual' } });
    setPlan(d);
  }, t.planChanged);

  return <div className="space-y-5">
    {msg && <p className="text-emerald-600 text-sm">{msg}</p>}
    {error && <p className="text-rose-600 text-sm">{error}</p>}

    {tab === 'organization' && <div className="card p-6 space-y-4 max-w-2xl">
      <h2 className="font-bold">{t.organization}</h2>
      <div><label className="label">{t.name}</label>
        <input className="input" value={orgName} disabled={!isAdmin}
          onChange={(e) => setOrgName(e.target.value)} /></div>
      <div><label className="label">{t.slug}</label>
        <input className="input" value={slug} disabled={!isAdmin}
          onChange={(e) => setSlug(e.target.value)} /></div>
      <p className="text-sm text-slate-500">{session.role}</p>
      {isAdmin && <button className="btn" onClick={saveOrg}>{t.save}</button>}
      <div className="border-t border-slate-200 dark:border-slate-800 pt-4">
        <button className="btn-ghost !border-rose-300 text-rose-600" onClick={leave}>{t.leaveOrganization}</button>
      </div>
    </div>}

    {tab === 'members' && <div className="space-y-5 max-w-3xl">
      <div className="card p-6 space-y-3">
        <h2 className="font-bold">{t.members}</h2>
        {members.map((m) => <div key={m.id}
          className="flex flex-wrap items-center gap-2 border-b border-slate-100 dark:border-slate-800 py-2">
          <div className="flex-1 min-w-[180px]">
            <div className="font-medium text-sm">{m.name}{m.isSelf && ` (${t.you})`}</div>
            <div className="text-xs text-slate-500">{m.email}</div>
          </div>
          {isAdmin
            ? <select className="input !w-36" value={m.role}
              onChange={(e) => changeRole(m, e.target.value)}>
              {['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            : <span className="badge bg-slate-200 dark:bg-slate-800">{m.role}</span>}
          {isOwner && !m.isSelf && <button className="btn-ghost" onClick={() => transfer(m)}>{t.transferOwnership}</button>}
          {isAdmin && !m.isSelf && <button className="btn-ghost !border-rose-300 text-rose-600"
            onClick={() => removeMember(m)}>{t.removeMember}</button>}
        </div>)}
      </div>
      {isAdmin && <div className="card p-6 space-y-3">
        <h2 className="font-bold">{t.inviteMember}</h2>
        <p className="text-sm text-slate-500">{t.inviteNoEmail}</p>
        <div className="flex flex-wrap gap-2">
          <input className="input flex-1 min-w-[200px]" type="email" placeholder={t.email}
            value={inviteForm.email} onChange={(e) => setInviteForm({ ...inviteForm, email: e.target.value })} />
          <select className="input !w-36" value={inviteForm.role}
            onChange={(e) => setInviteForm({ ...inviteForm, role: e.target.value })}>
            {(isOwner ? ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] : ['ADMIN', 'MEMBER', 'VIEWER'])
              .map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <button className="btn" disabled={!inviteForm.email} onClick={sendInvite}>{t.createInvite}</button>
        </div>
        {inviteLink && <div className="text-sm break-all rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
          <span className="font-medium">{t.inviteLinkOnce}: </span><code>{inviteLink}</code>
          <button className="btn-ghost ms-2" onClick={() => navigator.clipboard?.writeText(inviteLink)}>{t.copy}</button>
        </div>}
        {invites.length > 0 && <ul className="space-y-2 text-sm">{invites.map((inv) => (
          <li key={inv.id} className="flex flex-wrap items-center gap-2 border-t border-slate-100 dark:border-slate-800 pt-2">
            <span className="flex-1">{inv.email} · {inv.role} · {inv.status}
              <span className="text-xs text-slate-500"> · {t.expires} {new Date(inv.expiresAt).toLocaleDateString()}</span></span>
            {inv.status !== 'ACCEPTED' && <>
              <button className="btn-ghost" onClick={() => resend(inv)}>{t.resend}</button>
              {inv.status === 'PENDING' && <button className="btn-ghost !border-rose-300 text-rose-600"
                onClick={() => act(async () => {
                  await api(`/api/v1/organization/invites/${inv.id}/revoke`, { method: 'POST' }); loadInvites();
                })}>{t.revoke}</button>}
            </>}
          </li>))}</ul>}
      </div>}
    </div>}

    {tab === 'plan' && (plan ? <div className="space-y-5 max-w-3xl">
      <div className="card p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-bold">{t.planUsage}</h2>
          <span className="badge bg-brand-600 text-white">{plan.planName}</span>
        </div>
        <p className="text-sm text-slate-500">{t.period}: {plan.period} (UTC) · {plan.subscription.status}
          {' · '}{plan.subscription.planSource}</p>
        <UsageBars t={t} plan={plan} />
        <p className="text-sm text-amber-600">{t.billingNotConnected}</p>
      </div>
      <div className="grid md:grid-cols-3 gap-4">{plan.catalog.map((c) => (
        <div key={c.plan} className="card p-5 space-y-2">
          <div className="font-bold">{c.name}</div>
          <div className="text-2xl font-extrabold">${c.priceMonthlyUsd}<span className="text-sm text-slate-500">/{t.month}</span></div>
          <p className="text-xs text-slate-500">{t.plannedPrice}</p>
          <ul className="text-sm space-y-1">
            <li>{c.limits.members} {t.members}</li><li>{c.limits.agents} {t.agents}</li>
            <li>{fmtNum(c.limits.monthlyAiCalls)} {t.monthlyAiCalls}</li>
            <li>{fmtNum(c.limits.monthlyTokens)} {t.monthlyTokens}</li>
          </ul>
          {c.plan === plan.plan
            ? <span className="badge bg-emerald-100 text-emerald-800">{t.currentPlan}</span>
            : <>
              <button className="btn w-full justify-center" disabled title={t.billingNotConnected}>
                {t.upgrade}</button>
              {isOwner && <button className="btn-ghost w-full justify-center"
                onClick={() => changePlan(c.plan)}>{t.manualPlanChange}</button>}
            </>}
        </div>))}
      </div>
      {isOwner && <p className="text-xs text-slate-500">{t.manualPlanNote}</p>}
    </div> : <p>{t.loading}</p>)}

    {tab === 'audit' && (isAdmin ? <div className="card p-6 space-y-3 max-w-4xl">
      <h2 className="font-bold">{t.auditLog}</h2>
      <div className="flex gap-2">
        <input className="input flex-1" placeholder={t.filterAction} value={auditFilter}
          onChange={(e) => setAuditFilter(e.target.value)} />
        <button className="btn" onClick={() => loadAudit(1)}>{t.search}</button>
      </div>
      {!audit ? <p>{t.loading}</p> : <>
        <ul className="space-y-2 text-sm">{audit.logs.map((log) => (
          <li key={log.id} className="border-b border-slate-100 dark:border-slate-800 pb-2">
            <span className="font-medium">{log.action}</span>
            <span className="text-slate-500"> · {log.user?.email || 'system'} · {new Date(log.createdAt).toLocaleString()}</span>
            <span className="block text-xs text-slate-500 break-all">
              {log.entity} {log.entityId || ''} {JSON.stringify(log.metadata)}</span>
          </li>))}</ul>
        <div className="flex items-center gap-2 text-sm">
          <button className="btn-ghost" disabled={audit.page <= 1}
            aria-label={t.previousPage} onClick={() => loadAudit(audit.page - 1)}>←</button>
          <span>{audit.page} / {audit.pages} · {audit.total}</span>
          <button className="btn-ghost" disabled={audit.page >= audit.pages}
            aria-label={t.nextPage} onClick={() => loadAudit(audit.page + 1)}>→</button>
        </div>
      </>}
    </div> : <p className="text-sm text-slate-500">{t.adminOnly}</p>)}
  </div>;
}
