// Phase 3 client: agent management (list/templates/describe/advanced),
// agent detail (edit/duplicate/archive/versions/playground/chat) and the
// AI Chat page. All model output comes from the Phase 2 gateway; with no
// provider connected the API error is shown, never a fake reply.
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, apiStream } from './lib/api.js';
import { SourcesList } from './knowledge.jsx';

export const CATEGORIES = ['Business', 'Marketing', 'Development', 'Research', 'Content Creation',
  'E-commerce', 'Productivity', 'Data Analysis', 'Customer Support', 'Finance'];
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
const AVATAR_GRADIENTS = {
  violet: 'from-violet-500 to-purple-700', indigo: 'from-indigo-500 to-blue-700',
  sky: 'from-sky-500 to-cyan-700', teal: 'from-teal-500 to-emerald-700',
  emerald: 'from-emerald-500 to-green-700', amber: 'from-amber-500 to-orange-700',
  rose: 'from-rose-500 to-pink-700', slate: 'from-slate-500 to-slate-700',
};
const AVATAR_ICONS = ['◎', '♟', '⌘', '✎', '⬢', '✦', '▦', '♥', '∑', '▶', '⚙', '⌕'];
const initials = (n) => (n || '?').split(' ').map((s) => s[0]).slice(0, 2).join('').toUpperCase();

export function StatusBadge({ status }) {
  return <span className={`badge ${STATUS_COLOR[status] || STATUS_COLOR.OFFLINE}`}>
    <span className="w-2 h-2 rounded-full bg-current opacity-70" />{status}</span>;
}
export function AgentAvatar({ agent, size = 'w-12 h-12 text-base' }) {
  const [color, icon] = (agent?.avatar || '').split(':');
  const gradient = AVATAR_GRADIENTS[color] || 'from-brand-500 to-violet-600';
  return <div className={`${size} rounded-2xl bg-gradient-to-br ${gradient} text-white flex items-center justify-center font-bold shrink-0`}>
    {icon || initials(agent?.name)}</div>;
}

// Safe markdown-ish rendering: builds React elements only, never HTML.
function inline(text, keyPrefix) {
  const parts = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https:\/\/[^)\s]+\))/g;
  let last = 0; let m; let i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) parts.push(<strong key={`${keyPrefix}-${i++}`}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith('`')) parts.push(<code key={`${keyPrefix}-${i++}`} className="px-1 rounded bg-slate-200 dark:bg-slate-700 text-[0.85em]">{tok.slice(1, -1)}</code>);
    else {
      const label = tok.slice(1, tok.indexOf(']'));
      const href = tok.slice(tok.indexOf('(') + 1, -1);
      parts.push(<a key={`${keyPrefix}-${i++}`} href={href} target="_blank" rel="noreferrer" className="text-brand-600 underline">{label}</a>);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
export function Markdown({ text }) {
  const lines = String(text || '').split('\n');
  const out = []; let list = null; let code = null;
  const flushList = () => { if (list) { out.push(<ul key={`ul-${out.length}`} className="list-disc ps-5 space-y-1">{list}</ul>); list = null; } };
  lines.forEach((line, idx) => {
    if (line.trim().startsWith('```')) {
      if (code === null) { flushList(); code = []; }
      else {
        out.push(<pre key={`pre-${idx}`} className="rounded-xl bg-slate-900 text-slate-100 p-3 overflow-auto text-xs">{code.join('\n')}</pre>);
        code = null;
      }
      return;
    }
    if (code !== null) { code.push(line); return; }
    const heading = line.match(/^(#{1,3})\s+(.*)/);
    const bullet = line.match(/^\s*[-*]\s+(.*)/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)/);
    if (heading) {
      flushList();
      const cls = heading[1].length === 1 ? 'text-lg font-bold' : 'font-bold';
      out.push(<p key={idx} className={`${cls} mt-2`}>{inline(heading[2], idx)}</p>);
    } else if (bullet || numbered) {
      list = list || [];
      list.push(<li key={idx}>{inline((bullet || numbered)[1], idx)}</li>);
    } else {
      flushList();
      if (line.trim()) out.push(<p key={idx}>{inline(line, idx)}</p>);
    }
  });
  flushList();
  if (code !== null) out.push(<pre key="pre-end" className="rounded-xl bg-slate-900 text-slate-100 p-3 overflow-auto text-xs">{code.join('\n')}</pre>);
  return <div className="space-y-2 text-sm leading-relaxed break-words">{out}</div>;
}

async function copyText(text, setCopied) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
  }
  setCopied(true); setTimeout(() => setCopied(false), 1500);
}
function CopyButton({ text, t }) {
  const [copied, setCopied] = useState(false);
  return <button className="btn-ghost !px-2 !py-1 text-xs" onClick={() => copyText(text, setCopied)}>
    {copied ? t.copied : t.copy}</button>;
}

const blankAgent = () => ({
  name: '', role: '', category: 'Business', description: '', avatar: 'violet:◎',
  systemPrompt: '', personality: '', providerId: null, modelId: null,
  temperature: 0.7, maxTokens: 4096, maxSteps: 10,
  memoryConfig: { enabled: true, scope: 'conversation', retentionDays: null, notes: '' },
  permissions: { canChat: true, canUseTools: false, requiresApproval: true, allowedToolSlugs: [] },
});

function AgentForm({ t, initial, submitLabel, onSubmit }) {
  const [form, setForm] = useState(() => ({ ...blankAgent(), ...initial }));
  const [providers, setProviders] = useState([]);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { api('/api/v1/providers').then((d) => setProviders(d.providers)).catch(() => {}); }, []);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const setNested = (group, k, v) => setForm((f) => ({ ...f, [group]: { ...f[group], [k]: v } }));
  const [avatarColor, avatarIcon] = (form.avatar || 'violet:◎').split(':');
  const assignment = form.providerId && form.modelId ? `${form.providerId}|${form.modelId}` : '';
  const connected = providers.filter((p) => p.credentialStatus === 'CONNECTED');
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await onSubmit(form); } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return <form onSubmit={submit} className="space-y-4">
    <div className="grid sm:grid-cols-2 gap-4">
      <div><label className="label">{t.agentName}</label>
        <input className="input" required maxLength={80} value={form.name} onChange={(e) => set('name', e.target.value)} /></div>
      <div><label className="label">{t.role}</label>
        <input className="input" required maxLength={120} value={form.role} onChange={(e) => set('role', e.target.value)} /></div>
      <div><label className="label">{t.category}</label>
        <select className="input" value={form.category} onChange={(e) => set('category', e.target.value)}>
          {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></div>
      <div><label className="label">{t.avatar}</label>
        <div className="flex gap-2 items-center">
          <AgentAvatar agent={form} size="w-10 h-10 text-sm" />
          <select className="input" value={avatarColor || 'violet'}
            onChange={(e) => set('avatar', `${e.target.value}:${avatarIcon || '◎'}`)}>
            {Object.keys(AVATAR_GRADIENTS).map((c) => <option key={c} value={c}>{c}</option>)}</select>
          <select className="input" value={avatarIcon || '◎'}
            onChange={(e) => set('avatar', `${avatarColor || 'violet'}:${e.target.value}`)}>
            {AVATAR_ICONS.map((i) => <option key={i} value={i}>{i}</option>)}</select>
        </div></div>
    </div>
    <div><label className="label">{t.description}</label>
      <textarea className="input" rows={2} maxLength={1000} value={form.description}
        onChange={(e) => set('description', e.target.value)} /></div>
    <div><label className="label">{t.systemPrompt}</label>
      <textarea className="input" rows={8} required maxLength={20000} value={form.systemPrompt}
        onChange={(e) => set('systemPrompt', e.target.value)} /></div>
    <div><label className="label">{t.personality}</label>
      <input className="input" maxLength={1000} value={form.personality}
        onChange={(e) => set('personality', e.target.value)} /></div>
    <div><label className="label">{t.provider} / {t.model}</label>
      <select className="input" value={assignment} onChange={(e) => {
        if (!e.target.value) { setForm((f) => ({ ...f, providerId: null, modelId: null })); }
        else {
          const [providerId, modelId] = e.target.value.split('|');
          setForm((f) => ({ ...f, providerId, modelId }));
        }
      }}>
        <option value="">{t.orgDefault}</option>
        {assignment && !connected.some((p) => p.models.some((m) => `${p.id}|${m.id}` === assignment)) &&
          <option value={assignment}>{initial?.provider?.name || t.provider} — {initial?.model?.name || t.model}</option>}
        {connected.map((p) => p.models.map((m) =>
          <option key={p.id + m.id} value={`${p.id}|${m.id}`}>{p.name} — {m.name}</option>))}
      </select>
      {connected.length === 0 && <p className="text-xs text-slate-500 mt-1">{t.noProviderDraft}</p>}</div>
    <div className="grid grid-cols-3 gap-4">
      <div><label className="label">{t.temperature} ({form.temperature})</label>
        <input className="w-full" type="range" min="0" max="2" step="0.1" value={form.temperature}
          onChange={(e) => set('temperature', Number(e.target.value))} /></div>
      <div><label className="label">{t.maxTokens}</label>
        <input className="input" type="number" min="1" max="32000" value={form.maxTokens}
          onChange={(e) => set('maxTokens', Number(e.target.value))} /></div>
      <div><label className="label">{t.maxSteps}</label>
        <input className="input" type="number" min="1" max="100" value={form.maxSteps}
          onChange={(e) => set('maxSteps', Number(e.target.value))} /></div>
    </div>
    <fieldset className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
      <legend className="text-sm font-bold px-1">{t.memory}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.memoryConfig.enabled}
          onChange={(e) => setNested('memoryConfig', 'enabled', e.target.checked)} />{t.memoryEnabled}</label>
      <div className="grid sm:grid-cols-2 gap-4">
        <div><label className="label">{t.memoryScope}</label>
          <select className="input" value={form.memoryConfig.scope}
            onChange={(e) => setNested('memoryConfig', 'scope', e.target.value)}>
            {['none', 'conversation', 'agent', 'organization'].map((s) =>
              <option key={s} value={s}>{s}</option>)}</select></div>
        <div><label className="label">{t.retentionDays}</label>
          <input className="input" type="number" min="1" max="3650"
            value={form.memoryConfig.retentionDays ?? ''}
            onChange={(e) => setNested('memoryConfig', 'retentionDays',
              e.target.value === '' ? null : Number(e.target.value))} /></div>
      </div>
    </fieldset>
    <fieldset className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
      <legend className="text-sm font-bold px-1">{t.permissions}</legend>
      {[['canChat', t.canChat], ['canUseTools', t.canUseTools], ['requiresApproval', t.requiresApproval]]
        .map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.permissions[key]}
              onChange={(e) => setNested('permissions', key, e.target.checked)} />{label}</label>))}
    </fieldset>
    {error && <p className="text-sm text-rose-600">{error}</p>}
    <button className="btn" disabled={busy}>{busy ? t.working : submitLabel}</button>
  </form>;
}

function TemplatesPanel({ t }) {
  const navigate = useNavigate();
  const [templates, setTemplates] = useState(null);
  const [category, setCategory] = useState(''); const [search, setSearch] = useState('');
  const [openSlug, setOpenSlug] = useState(''); const [error, setError] = useState('');
  useEffect(() => {
    const q = new URLSearchParams();
    if (category) q.set('category', category);
    if (search) q.set('search', search);
    api(`/api/v1/agent-templates?${q}`).then((d) => setTemplates(d.templates))
      .catch((e) => setError(e.message));
  }, [category, search]);
  const use = async (slug) => {
    try {
      const d = await api(`/api/v1/agent-templates/${slug}/instantiate`, { method: 'POST', body: {} });
      navigate(`/agents/${d.agent.id}`);
    } catch (e) { setError(e.message); }
  };
  return <div className="space-y-4">
    <div className="flex flex-wrap gap-2">
      <input className="input !w-56" placeholder={t.searchAgents} value={search}
        onChange={(e) => setSearch(e.target.value)} />
      <select className="input !w-52" value={category} onChange={(e) => setCategory(e.target.value)}>
        <option value="">{t.allCategories}</option>
        {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>
    </div>
    {error && <p className="text-sm text-rose-600">{error}</p>}
    {!templates ? <p>{t.loading}</p> : <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
      {templates.map((tpl) => <div key={tpl.slug} className="card p-4 space-y-2">
        <div className="flex items-start gap-3"><AgentAvatar agent={tpl} size="w-10 h-10 text-sm" />
          <div className="min-w-0"><div className="font-bold">{tpl.name}</div>
            <div className="text-xs text-brand-600 font-medium">{tpl.role} · {tpl.category}</div></div></div>
        <p className="text-sm text-slate-500">{tpl.description}</p>
        <button className="text-brand-600 text-sm font-medium"
          onClick={() => setOpenSlug(openSlug === tpl.slug ? '' : tpl.slug)}>{t.previewPrompt}</button>
        {openSlug === tpl.slug &&
          <p className="text-xs text-slate-500 whitespace-pre-wrap max-h-48 overflow-auto">{tpl.systemPrompt}</p>}
        <button className="btn w-full justify-center" onClick={() => use(tpl.slug)}>{t.useTemplate}</button>
      </div>)}
    </div>}
  </div>;
}

function DescribePanel({ t }) {
  const navigate = useNavigate();
  const [description, setDescription] = useState('');
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState(''); const [errorCode, setErrorCode] = useState('');
  const [busy, setBusy] = useState(false);
  const generate = async () => {
    setBusy(true); setError(''); setErrorCode('');
    try {
      const d = await api('/api/v1/agents/draft', { method: 'POST', body: { description } });
      let initial = { ...d.draft };
      if (d.draft.recommendedProviderSlug && d.draft.recommendedModelSlug) {
        const providers = await api('/api/v1/providers').catch(() => ({ providers: [] }));
        const p = providers.providers.find((x) => x.slug === d.draft.recommendedProviderSlug);
        const m = p?.models.find((x) => x.slug === d.draft.recommendedModelSlug);
        if (p && m && p.credentialStatus === 'CONNECTED') {
          initial = { ...initial, providerId: p.id, modelId: m.id };
        }
      }
      delete initial.recommendedProviderSlug; delete initial.recommendedModelSlug;
      setDraft(initial);
    } catch (e) { setError(e.message); setErrorCode(e.code || ''); }
    finally { setBusy(false); }
  };
  if (draft) return <div className="space-y-4">
    <p className="text-sm text-slate-500">{t.draftReview}</p>
    <AgentForm t={t} initial={draft} submitLabel={t.createFromDraft}
      onSubmit={async (form) => {
        const d = await api('/api/v1/agents', { method: 'POST', body: form });
        navigate(`/agents/${d.agent.id}`);
      }} />
  </div>;
  return <div className="space-y-3">
    <textarea className="input" rows={4} maxLength={4000} placeholder={t.describePlaceholder}
      value={description} onChange={(e) => setDescription(e.target.value)} />
    {error && <div className="text-sm text-rose-600 space-y-1"><p>{error}</p>
      {['NO_PROVIDER_SELECTED', 'PROVIDER_NOT_CONNECTED', 'NO_MODEL_SELECTED'].includes(errorCode) &&
        <p>{t.noProviderDraft} <Link className="text-brand-600 font-medium" to="/models">{t.goToModels} →</Link></p>}</div>}
    <button className="btn" disabled={busy || description.trim().length < 10} onClick={generate}>
      {busy ? t.working : t.generateDraft}</button>
  </div>;
}

export function AgentsPage({ t, session }) {
  const navigate = useNavigate();
  const [data, setData] = useState(null); const [error, setError] = useState('');
  const [search, setSearch] = useState(''); const [category, setCategory] = useState('');
  const [status, setStatus] = useState(''); const [page, setPage] = useState(1);
  const [panel, setPanel] = useState('');
  const canWrite = session.role !== 'VIEWER';
  useEffect(() => {
    const q = new URLSearchParams({ page, limit: 24 });
    if (search) q.set('search', search);
    if (category) q.set('category', category);
    if (status) q.set('status', status);
    api(`/api/v1/agents?${q}`).then(setData).catch((e) => setError(e.message));
  }, [search, category, status, page]);
  const tabs = [['templates', t.templates], ['describe', t.describeAgent], ['advanced', t.advanced]];
  return <div className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-bold">{t.agents}</h1>
      {canWrite && <button className="btn" onClick={() => setPanel(panel ? '' : 'templates')}>
        + {t.createAgent}</button>}
    </div>
    {panel && canWrite && <div className="card p-5 space-y-4">
      <div className="flex flex-wrap gap-2">{tabs.map(([key, label]) =>
        <button key={key} onClick={() => setPanel(key)}
          className={panel === key ? 'btn' : 'btn-ghost'}>{label}</button>)}</div>
      {panel === 'templates' && <TemplatesPanel t={t} />}
      {panel === 'describe' && <DescribePanel t={t} />}
      {panel === 'advanced' && <AgentForm t={t} initial={blankAgent()} submitLabel={t.createAgent}
        onSubmit={async (form) => {
          const d = await api('/api/v1/agents', { method: 'POST', body: form });
          navigate(`/agents/${d.agent.id}`);
        }} />}
    </div>}
    <div className="flex flex-wrap gap-2">
      <input className="input !w-56" placeholder={t.searchAgents} value={search}
        onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
      <select className="input !w-52" value={category}
        onChange={(e) => { setCategory(e.target.value); setPage(1); }}>
        <option value="">{t.allCategories}</option>
        {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>
      <select className="input !w-44" value={status}
        onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
        <option value="">{t.allStatuses}</option>
        {['AVAILABLE', 'WORKING', 'THINKING', 'FAILED', 'OFFLINE', 'ARCHIVED'].map((s) =>
          <option key={s} value={s}>{s === 'ARCHIVED' ? t.showArchived : s}</option>)}</select>
    </div>
    {error && <p className="text-rose-600">{error}</p>}
    {!data ? <p>{t.loading}</p> : <>
      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {data.agents.map((a) => <Link key={a.id} to={`/agents/${a.id}`}
          className="card p-5 hover:ring-2 hover:ring-brand-500 transition block">
          <div className="flex items-start justify-between gap-2">
            <AgentAvatar agent={a} />
            {a.isArchived
              ? <span className="badge bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300">{t.archived}</span>
              : <StatusBadge status={a.status} />}</div>
          <div className="mt-3 font-bold">{a.name}</div>
          <div className="text-sm text-brand-600 font-medium">{a.role} · {a.category}</div>
          <p className="text-sm text-slate-500 mt-2 line-clamp-2">{a.description}</p>
          <p className="text-xs text-slate-500 mt-3">{a.model?.name || t.orgDefault}</p>
        </Link>)}
      </div>
      {data.pagination.pages > 1 && <div className="flex items-center gap-3 text-sm">
        <button className="btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t.previous}</button>
        <span>{t.page} {data.pagination.page} {t.of} {data.pagination.pages}</span>
        <button className="btn-ghost" disabled={page >= data.pagination.pages}
          onClick={() => setPage(page + 1)}>{t.next}</button></div>}
    </>}
  </div>;
}

function Playground({ t, agent }) {
  const [turns, setTurns] = useState([]);
  const [prompt, setPrompt] = useState('');
  const [streaming, setStreaming] = useState('');
  const [usage, setUsage] = useState(null);
  const [sources, setSources] = useState([]);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const send = async () => {
    const nextTurns = [...turns, { role: 'user', content: prompt }];
    setTurns(nextTurns); setPrompt(''); setBusy(true);
    setError(''); setStreaming(''); setUsage(null);
    let text = '';
    try {
      await apiStream('/api/v1/agents/playground/stream',
        { agentId: agent.id, messages: nextTurns }, (event, payload) => {
          if (event === 'delta') { text += payload.text; setStreaming(text); }
          else if (event === 'done') { setUsage(payload.usage); setSources(payload.sources || []); }
          else if (event === 'error') setError(payload.error?.message || 'Stream error');
        });
      if (text) setTurns([...nextTurns, { role: 'assistant', content: text }]);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); setStreaming(''); }
  };
  return <div className="space-y-4">
    <p className="text-sm text-slate-500">{t.playgroundNote}</p>
    <div className="space-y-3">
      {turns.map((m, i) => <div key={i}
        className={`rounded-2xl p-4 ${m.role === 'user'
          ? 'bg-brand-600 text-white ms-8' : 'bg-slate-50 dark:bg-slate-800/60 me-8'}`}>
        {m.role === 'user' ? <p className="text-sm whitespace-pre-wrap">{m.content}</p>
          : <><Markdown text={m.content} /><div className="mt-2"><CopyButton text={m.content} t={t} /></div></>}
      </div>)}
      {busy && <div className="rounded-2xl p-4 bg-slate-50 dark:bg-slate-800/60 me-8">
        {streaming ? <Markdown text={streaming} /> : <p className="text-sm text-slate-500">{t.thinking}</p>}</div>}
    </div>
    {error && <p className="text-sm text-rose-600">{error}</p>}
    <SourcesList t={t} sources={sources} />
    {usage && <p className="text-xs text-slate-500">{t.usage}: {usage.inputTokens ?? t.unknown} {t.tokensIn} · {usage.outputTokens ?? t.unknown} {t.tokensOut}
      {' · '}{t.cost}: {usage.estimatedCost === null ? t.unknown : '$' + usage.estimatedCost.toFixed(6)}</p>}
    <div className="flex gap-2">
      <textarea className="input flex-1" rows={2} placeholder={t.testPromptPlaceholder}
        value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      <button className="btn self-end" disabled={busy || !prompt.trim()} onClick={send}>
        {busy ? t.working : t.send}</button>
    </div>
  </div>;
}

export function ChatPanel({ t, agent }) {
  const [conversations, setConversations] = useState([]);
  const [search, setSearch] = useState('');
  const [activeId, setActiveId] = useState('');
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const bottomRef = useRef(null);

  const loadList = async (q = search) => {
    const params = new URLSearchParams({ agentId: agent.id });
    if (q) params.set('search', q);
    const d = await api(`/api/v1/conversations?${params}`);
    setConversations(d.conversations);
    return d.conversations;
  };
  const loadMessages = async (id) => {
    const d = await api(`/api/v1/conversations/${id}`);
    setMessages(d.messages);
  };
  useEffect(() => {
    setActiveId(''); setMessages([]); setError('');
    loadList('').catch((e) => setError(e.message));
  }, [agent.id]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, streaming]);

  const newConversation = async () => {
    try {
      const d = await api('/api/v1/conversations', { method: 'POST', body: { agentId: agent.id } });
      await loadList('');
      setActiveId(d.conversation.id); setMessages([]);
    } catch (e) { setError(e.message); }
  };
  const select = async (id) => {
    setActiveId(id); setError('');
    try { await loadMessages(id); } catch (e) { setError(e.message); }
  };
  const remove = async (id) => {
    try {
      await api(`/api/v1/conversations/${id}`, { method: 'DELETE' });
      if (activeId === id) { setActiveId(''); setMessages([]); }
      await loadList('');
    } catch (e) { setError(e.message); }
  };
  const send = async () => {
    let conversationId = activeId;
    setBusy(true); setError(''); setStreaming('');
    const content = input; setInput('');
    try {
      if (!conversationId) {
        const d = await api('/api/v1/conversations', { method: 'POST', body: { agentId: agent.id } });
        conversationId = d.conversation.id; setActiveId(conversationId);
      }
      setMessages((m) => [...m, { id: `tmp-${Date.now()}`, role: 'user', content }]);
      let text = '';
      await apiStream(`/api/v1/conversations/${conversationId}/messages/stream`, { content },
        (event, payload) => {
          if (event === 'delta') { text += payload.text; setStreaming(text); }
          else if (event === 'error') setError(payload.error?.message || 'Stream error');
        });
      await loadMessages(conversationId);
      await loadList('');
    } catch (e) {
      setError(e.message);
      if (conversationId) await loadMessages(conversationId).catch(() => {});
    } finally { setBusy(false); setStreaming(''); }
  };

  if (agent.permissions?.canChat === false) return <p className="text-sm text-slate-500">{t.chatDisabled}</p>;
  return <div className="grid md:grid-cols-[260px_1fr] gap-4">
    <div className="space-y-3">
      <button className="btn w-full justify-center" onClick={newConversation}>+ {t.newConversation}</button>
      <input className="input" placeholder={t.searchConversations} value={search}
        onChange={(e) => { setSearch(e.target.value); loadList(e.target.value).catch(() => {}); }} />
      <div className="space-y-1 max-h-[50vh] overflow-auto">
        {conversations.length === 0 && <p className="text-sm text-slate-500">{t.noConversations}</p>}
        {conversations.map((c) => <div key={c.id}
          className={`flex items-center gap-1 rounded-xl px-2 py-1 ${activeId === c.id ? 'bg-brand-600 text-white' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
          <button className="flex-1 text-start min-w-0 py-1" onClick={() => select(c.id)}>
            <span className="block truncate text-sm font-medium">{c.title}</span>
            <span className="block truncate text-xs opacity-70">{c.lastMessage?.content || ''}</span>
          </button>
          <button className="text-xs px-2 py-2 opacity-70 hover:opacity-100" title={t.deleteConversation} aria-label={t.deleteConversation}
            onClick={() => remove(c.id)}>✕</button>
        </div>)}
      </div>
    </div>
    <div className="flex flex-col min-h-[50vh]">
      <div className="flex-1 space-y-3 overflow-auto max-h-[60vh] pe-1">
        {!activeId && messages.length === 0 &&
          <p className="text-sm text-slate-500">{t.selectConversation}</p>}
        {messages.map((m) => <div key={m.id}
          className={`rounded-2xl p-4 ${m.role === 'user'
            ? 'bg-brand-600 text-white ms-8'
            : m.metadata?.error
              ? 'bg-rose-50 dark:bg-rose-950/40 me-8'
              : 'bg-slate-50 dark:bg-slate-800/60 me-8'}`}>
          {m.role === 'user'
            ? <p className="text-sm whitespace-pre-wrap">{m.content}</p>
            : <><Markdown text={m.content} />
              <div className="mt-2 flex items-center gap-2">
                <CopyButton text={m.content} t={t} />
                {m.metadata?.modelSlug &&
                  <span className="text-xs text-slate-500">{m.metadata.providerSlug} · {m.metadata.modelSlug}</span>}
              </div>
              <SourcesList t={t} sources={m.metadata?.sources} /></>}
        </div>)}
        {busy && <div className="rounded-2xl p-4 bg-slate-50 dark:bg-slate-800/60 me-8">
          {streaming ? <Markdown text={streaming} /> : <p className="text-sm text-slate-500">{t.thinking}</p>}</div>}
        <div ref={bottomRef} />
      </div>
      {error && <p className="text-sm text-rose-600 mt-2">{error}</p>}
      <div className="flex gap-2 mt-3">
        <textarea className="input flex-1" rows={2} placeholder={t.messagePlaceholder}
          value={input} onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!busy && input.trim()) send(); } }} />
        <button className="btn self-end" disabled={busy || !input.trim()} onClick={send}>
          {busy ? t.working : t.send}</button>
      </div>
    </div>
  </div>;
}

function AccessSummary({ t, agentId }) {
  const [access, setAccess] = useState(null);
  useEffect(() => {
    api(`/api/v1/agents/${agentId}/access`).then(setAccess).catch(() => {});
  }, [agentId]);
  if (!access) return null;
  const granted = access.tools.filter((tool) => tool.granted);
  return <div className="space-y-2">
    <h2 className="font-bold">{t.accessSummary}</h2>
    <p className="text-sm"><span className="text-slate-500">{t.accessibleKbs}: </span>
      {access.knowledgeBases.length
        ? access.knowledgeBases.map((kb) => `${kb.name} (${t[`scope_${kb.scope}`]})`).join(', ')
        : t.noneYet}</p>
    <p className="text-sm"><span className="text-slate-500">{t.grantedTools}: </span>
      {granted.length ? granted.map((tool) => tool.name).join(', ') : t.noneYet}</p>
  </div>;
}

export function AgentDetailPage({ t, session, id }) {
  const navigate = useNavigate();
  const [agent, setAgent] = useState(null);
  const [error, setError] = useState(''); const [msg, setMsg] = useState('');
  const [tab, setTab] = useState('overview');
  const [versions, setVersions] = useState(null);
  const canWrite = session.role !== 'VIEWER';
  const load = async () => {
    const d = await api(`/api/v1/agents/${id}`);
    setAgent(d.agent);
  };
  useEffect(() => { load().catch((e) => setError(e.message)); }, [id]);
  useEffect(() => {
    if (tab === 'versions') {
      api(`/api/v1/agents/${id}/versions`).then((d) => setVersions(d.versions))
        .catch((e) => setError(e.message));
    }
  }, [tab, id]);
  if (error && !agent) return <p className="text-rose-600">{error}</p>;
  if (!agent) return <p>{t.loading}</p>;
  const act = async (fn, after) => {
    setError(''); setMsg('');
    try { const d = await fn(); if (d?.warning) setMsg(d.warning); await load(); if (after) after(d); }
    catch (e) { setError(e.message); }
  };
  const tabs = [['overview', t.description], ['edit', t.edit], ['playground', t.playground],
    ['chat', t.chatWith], ['versions', t.versions]];
  return <div className="space-y-5">
    <Link className="text-brand-600 text-sm font-medium" to="/agents">← {t.back}</Link>
    <div className="card p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex gap-4"><AgentAvatar agent={agent} size="w-16 h-16 text-xl" />
          <div><h1 className="text-2xl font-bold">{agent.name}</h1>
            <p className="text-brand-600 font-medium">{agent.role} · {agent.category}</p></div></div>
        {agent.isArchived
          ? <span className="badge bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300">{t.archived}</span>
          : <StatusBadge status={agent.status} />}
      </div>
      {msg && <p className="text-sm text-emerald-600">{msg}</p>}
      {error && <p className="text-sm text-rose-600">{error}</p>}
      {canWrite && <div className="flex flex-wrap gap-2">
        <button className="btn-ghost" onClick={() => act(
          () => api(`/api/v1/agents/${id}/duplicate`, { method: 'POST', body: {} }),
          (d) => navigate(`/agents/${d.agent.id}`))}>{t.duplicate}</button>
        {agent.isArchived
          ? <button className="btn-ghost" onClick={() => act(
            () => api(`/api/v1/agents/${id}/restore`, { method: 'POST' }))}>{t.restore}</button>
          : <button className="btn-ghost !border-rose-300 text-rose-600" onClick={() => act(
            () => api(`/api/v1/agents/${id}/archive`, { method: 'POST' }))}>{t.archive}</button>}
      </div>}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        {tabs.filter(([key]) => canWrite || !['edit'].includes(key)).map(([key, label]) =>
          <button key={key} onClick={() => setTab(key)} className={tab === key ? 'btn' : 'btn-ghost'}>{label}</button>)}
      </div>
      {tab === 'overview' && <div className="space-y-4">
        <p className="text-sm">{agent.description}</p>
        <dl className="grid sm:grid-cols-2 gap-3 text-sm">
          <div><dt className="text-slate-500">{t.provider}</dt>
            <dd className="font-medium">{agent.provider?.name || t.orgDefault}</dd></div>
          <div><dt className="text-slate-500">{t.model}</dt>
            <dd className="font-medium">{agent.model?.name || t.orgDefault}</dd></div>
          <div><dt className="text-slate-500">{t.teams}</dt>
            <dd className="font-medium">{agent.teamMemberships?.map((m) => m.team.name).join(', ') || '—'}</dd></div>
          <div><dt className="text-slate-500">{t.temperature} / {t.maxTokens} / {t.maxSteps}</dt>
            <dd className="font-medium">{agent.temperature} / {agent.maxTokens} / {agent.maxSteps}</dd></div>
          <div><dt className="text-slate-500">{t.personality}</dt>
            <dd className="font-medium">{agent.personality || '—'}</dd></div>
          <div><dt className="text-slate-500">{t.memory} / {t.permissions}</dt>
            <dd className="font-medium">
              {agent.memoryConfig?.enabled ? agent.memoryConfig.scope : 'off'} · chat {agent.permissions?.canChat ? '✓' : '✕'}
              {' · '}tools {agent.permissions?.canUseTools ? '✓' : '✕'}</dd></div>
        </dl>
        <AccessSummary t={t} agentId={agent.id} />
        <div><h2 className="font-bold mb-1">{t.systemPrompt}</h2>
          <p className="text-sm text-slate-500 whitespace-pre-wrap">{agent.systemPrompt}</p></div>
        <div><h2 className="font-bold mb-1">{t.recentExec}</h2>
          {!agent.executions?.length ? <p className="text-sm text-slate-500">{t.noExec}</p>
            : agent.executions.map((e) =>
              <p key={e.id} className="text-sm">{e.status} · {new Date(e.createdAt).toLocaleString()}</p>)}</div>
      </div>}
      {tab === 'edit' && canWrite && <AgentForm key={agent.updatedAt} t={t} initial={agent}
        submitLabel={t.save}
        onSubmit={async (form) => {
          const { id: _id, organizationId, createdById, status, isTemplate, isArchived,
            currentTaskId, provider, model, teamMemberships, tasks, executions, _count,
            createdAt, updatedAt, ...patch } = form;
          await api(`/api/v1/agents/${id}`, { method: 'PATCH', body: patch });
          setMsg(t.savedAgent); await load();
        }} />}
      {tab === 'playground' && <Playground t={t} agent={agent} />}
      {tab === 'chat' && <ChatPanel t={t} agent={agent} />}
      {tab === 'versions' && <div className="space-y-3">
        {!versions ? <p>{t.loading}</p> : versions.map((v, i) =>
          <div key={v.id} className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-bold text-sm">{t.version} {v.version}
                {i === 0 && <span className="badge bg-brand-600 text-white ms-2">{t.current}</span>}</span>
              <span className="text-xs text-slate-500">{new Date(v.createdAt).toLocaleString()}</span></div>
            <p className="text-sm">{v.snapshot.name} · {v.snapshot.role} · {v.snapshot.category}</p>
            <p className="text-xs text-slate-500 whitespace-pre-wrap line-clamp-3">{v.snapshot.systemPrompt}</p>
            {canWrite && i !== 0 && <button className="btn-ghost" onClick={() => act(
              () => api(`/api/v1/agents/${id}/versions/${v.version}/restore`, { method: 'POST' }),
              () => api(`/api/v1/agents/${id}/versions`).then((d) => setVersions(d.versions)))}>
              {t.restoreVersion}</button>}
          </div>)}
      </div>}
    </div>
  </div>;
}

export function ChatPage({ t, initialAgentId }) {
  const [agents, setAgents] = useState([]);
  const [agentId, setAgentId] = useState(initialAgentId || '');
  const [error, setError] = useState('');
  useEffect(() => {
    api('/api/v1/agents?limit=100').then((d) => {
      setAgents(d.agents);
      if (!agentId && d.agents.length) setAgentId(d.agents[0].id);
    }).catch((e) => setError(e.message));
  }, []);
  const agent = agents.find((a) => a.id === agentId);
  return <div className="space-y-5">
    <h1 className="text-2xl font-bold">{t.chat}</h1>
    {error && <p className="text-rose-600">{error}</p>}
    <div className="max-w-md"><label className="label">{t.selectAgent}</label>
      <select className="input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
        {agents.map((a) => <option key={a.id} value={a.id}>{a.name} — {a.role}</option>)}
      </select></div>
    {agent
      ? <div className="card p-5"><ChatPanel key={agent.id} t={t} agent={agent} /></div>
      : <p>{t.loading}</p>}
  </div>;
}
