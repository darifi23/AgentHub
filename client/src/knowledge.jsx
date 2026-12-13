// Phase 6 client: Knowledge Base + Tools & Integrations pages.
// Everything shown comes from the real API; retrieval mode and
// not-connected states are labeled honestly.
import { useEffect, useRef, useState } from 'react';
import { api } from './lib/api.js';

const errText = (e) => e?.message || 'Request failed';

export function SourcesList({ t, sources }) {
  if (!sources?.length) return null;
  return <div className="mt-2 text-xs text-slate-500">
    <span className="font-semibold">{t.sources}:</span>{' '}
    {sources.map((s) => <span key={s.chunkId || s.index} className="me-2">
      [{s.index}] {s.filename}{s.page ? ` p.${s.page}` : ''}{s.sheet ? ` (${s.sheet})` : ''}
    </span>)}
  </div>;
}

export function KnowledgePage({ t }) {
  const [kbs, setKbs] = useState([]);
  const [teams, setTeams] = useState([]);
  const [agents, setAgents] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [documents, setDocuments] = useState([]);
  const [form, setForm] = useState({ name: '', description: '', scope: 'ORGANIZATION', teamId: '', agentId: '' });
  const [query, setQuery] = useState('');
  const [searchResult, setSearchResult] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);

  const loadKbs = async () => {
    const d = await api('/api/v1/knowledge-bases');
    setKbs(d.knowledgeBases);
    return d.knowledgeBases;
  };
  const loadDocs = async (kbId) => {
    if (!kbId) { setDocuments([]); return; }
    const d = await api(`/api/v1/knowledge-bases/${kbId}/documents`);
    setDocuments(d.documents);
  };
  useEffect(() => {
    loadKbs().then((list) => { if (list.length) setSelectedId(list[0].id); })
      .catch((e) => setError(errText(e)));
    api('/api/v1/teams').then((d) => setTeams(d.teams || [])).catch(() => {});
    api('/api/v1/agents?limit=100').then((d) => setAgents(d.agents)).catch(() => {});
  }, []);
  useEffect(() => { loadDocs(selectedId).catch((e) => setError(errText(e))); }, [selectedId]);

  const createKb = async () => {
    setBusy(true); setError(''); setMsg('');
    try {
      const body = { name: form.name, description: form.description, scope: form.scope };
      if (form.scope === 'TEAM') body.teamId = form.teamId;
      if (form.scope === 'AGENT') body.agentId = form.agentId;
      const d = await api('/api/v1/knowledge-bases', { method: 'POST', body });
      await loadKbs();
      setSelectedId(d.knowledgeBase.id);
      setForm({ name: '', description: '', scope: 'ORGANIZATION', teamId: '', agentId: '' });
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const deleteKb = async (id) => {
    try {
      await api(`/api/v1/knowledge-bases/${id}`, { method: 'DELETE' });
      const list = await loadKbs();
      setSelectedId(list[0]?.id || '');
    } catch (e) { setError(errText(e)); }
  };
  const upload = async (file) => {
    if (!file || !selectedId) return;
    setBusy(true); setError(''); setMsg(t.uploading);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`/api/v1/knowledge-bases/${selectedId}/documents`, {
        method: 'POST', credentials: 'include', body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error?.message || `Upload failed (${res.status})`);
      setMsg(data.processingError
        ? `${data.document.filename}: ${data.processingError}`
        : `${data.document.filename} · ${data.document.chunkCount} ${t.chunks}`
          + (data.document.processingNote ? ` · ${data.document.processingNote}` : ''));
      await loadDocs(selectedId);
      await loadKbs();
    } catch (e) { setError(errText(e)); setMsg(''); }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const docAction = async (fn) => {
    setError('');
    try { await fn(); await loadDocs(selectedId); await loadKbs(); }
    catch (e) { setError(errText(e)); }
  };
  const runSearch = async () => {
    setBusy(true); setError('');
    try {
      const d = await api('/api/v1/knowledge/search', {
        method: 'POST',
        body: { query, knowledgeBaseId: selectedId || undefined, limit: 5 },
      });
      setSearchResult(d);
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };

  const selected = kbs.find((k) => k.id === selectedId);
  return <div className="space-y-5">
    <div>
      <h1 className="text-2xl font-bold">{t.knowledge}</h1>
      <p className="text-sm text-slate-500 mt-1">{t.kbNote}</p>
    </div>
    {error && <p className="text-sm text-rose-600">{error}</p>}
    {msg && <p className="text-sm text-emerald-600">{msg}</p>}

    <div className="card p-5 space-y-3">
      <h2 className="font-bold">{t.createKb}</h2>
      <div className="grid sm:grid-cols-2 gap-3">
        <div><label className="label">{t.kbName}</label>
          <input className="input" value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
        <div><label className="label">{t.scope}</label>
          <select className="input" value={form.scope}
            onChange={(e) => setForm({ ...form, scope: e.target.value })}>
            {['ORGANIZATION', 'TEAM', 'AGENT', 'PERSONAL'].map((s) =>
              <option key={s} value={s}>{t[`scope_${s}`]}</option>)}
          </select></div>
        {form.scope === 'TEAM' && <div><label className="label">{t.teams}</label>
          <select className="input" value={form.teamId}
            onChange={(e) => setForm({ ...form, teamId: e.target.value })}>
            <option value="">—</option>
            {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </select></div>}
        {form.scope === 'AGENT' && <div><label className="label">{t.selectAgent}</label>
          <select className="input" value={form.agentId}
            onChange={(e) => setForm({ ...form, agentId: e.target.value })}>
            <option value="">—</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name} — {a.role}</option>)}
          </select></div>}
        <div className="sm:col-span-2"><label className="label">{t.description}</label>
          <input className="input" value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
      </div>
      <button className="btn" disabled={busy || !form.name.trim()} onClick={createKb}>
        {busy ? t.working : t.createKb}</button>
    </div>

    {kbs.length === 0
      ? <p className="text-sm text-slate-500">{t.noKbs}</p>
      : <div className="grid lg:grid-cols-[300px_1fr] gap-4">
        <div className="space-y-2">
          {kbs.map((kb) => <div key={kb.id}
            className={`card p-4 cursor-pointer ${kb.id === selectedId ? 'ring-2 ring-brand-600' : ''}`}
            onClick={() => setSelectedId(kb.id)}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-bold text-sm">{kb.name}</p>
                <p className="text-xs text-slate-500">{t[`scope_${kb.scope}`]}
                  {kb.team ? ` · ${kb.team.name}` : ''}{kb.agent ? ` · ${kb.agent.name}` : ''}
                  {' · '}{kb.documentCount} {t.documents}</p>
                {kb.description && <p className="text-xs text-slate-500 mt-1">{kb.description}</p>}
              </div>
              <button className="text-xs text-rose-600 shrink-0 px-2 py-2" title={t.deleteKb} aria-label={t.deleteKb}
                onClick={(e) => { e.stopPropagation(); deleteKb(kb.id); }}>✕</button>
            </div>
          </div>)}
        </div>

        <div className="space-y-4">
          <div className="card p-5 space-y-3">
            <h2 className="font-bold">{t.documents}{selected ? ` — ${selected.name}` : ''}</h2>
            <div className="flex flex-wrap items-center gap-3">
              <input ref={fileRef} type="file" className="text-sm"
                accept=".pdf,.docx,.txt,.md,.markdown,.csv,.xlsx"
                onChange={(e) => upload(e.target.files?.[0])} disabled={busy || !selectedId} />
              <span className="text-xs text-slate-500">{t.uploadHint}</span>
            </div>
            {documents.length === 0
              ? <p className="text-sm text-slate-500">{t.noResults}</p>
              : documents.map((d) => <div key={d.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 py-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">{d.filename}</p>
                  <p className="text-xs text-slate-500">
                    {t[`docStatus_${d.status}`] || d.status} · {d.chunkCount} {t.chunks}
                    {' · '}{d.extractedChars} {t.chars}
                    {d.embeddingModel ? ` · ${d.embeddingModel}` : ''}
                  </p>
                  {d.error && <p className="text-xs text-rose-600">{d.error}</p>}
                  {d.processingNote && <p className="text-xs text-amber-600">{d.processingNote}</p>}
                </div>
                <div className="flex gap-2">
                  <button className="btn-ghost !py-1 !px-2 text-xs"
                    onClick={() => docAction(() => api(`/api/v1/documents/${d.id}/reprocess`, { method: 'POST' }))}>
                    {t.reprocess}</button>
                  <button className="btn-ghost !py-1 !px-2 text-xs !border-rose-300 text-rose-600"
                    onClick={() => docAction(() => api(`/api/v1/documents/${d.id}`, { method: 'DELETE' }))}>
                    {t.deleteTeam}</button>
                </div>
              </div>)}
          </div>

          <div className="card p-5 space-y-3">
            <h2 className="font-bold">{t.searchTester}</h2>
            <div className="flex gap-2">
              <input className="input flex-1" placeholder={t.searchQuery} value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && query.trim()) runSearch(); }} />
              <button className="btn" disabled={busy || !query.trim()} onClick={runSearch}>{t.search}</button>
            </div>
            {searchResult && <div className="space-y-3">
              <p className="text-xs text-slate-500">{t.mode}: <b>{t[`mode_${searchResult.mode}`] || searchResult.mode}</b>
                {searchResult.note ? ` · ${searchResult.note}` : ''}</p>
              {searchResult.results.length === 0
                ? <p className="text-sm text-slate-500">{t.noResults}</p>
                : searchResult.results.map((r) => <div key={r.chunkId}
                  className="border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                  <p className="text-xs text-slate-500">
                    <b>{r.filename}</b> · {r.knowledgeBaseName} · chunk {r.chunkIndex}
                    {r.page ? ` · p.${r.page}` : ''}{r.sheet ? ` · ${r.sheet}` : ''}
                    {' · '}{t.score} {r.score}</p>
                  <p className="text-sm mt-1 whitespace-pre-wrap">{r.content}</p>
                </div>)}
            </div>}
          </div>
        </div>
      </div>}
  </div>;
}

export function ToolsPage({ t }) {
  const [tools, setTools] = useState([]);
  const [agents, setAgents] = useState([]);
  const [pending, setPending] = useState([]);
  const [calls, setCalls] = useState([]);
  const [mcpServers, setMcpServers] = useState([]);
  const [tester, setTester] = useState({ slug: 'structured_data', agentId: '', input: '{\n  "operation": "describe",\n  "format": "csv",\n  "data": "product,price\\nAbaya,249\\nDress,199"\n}' });
  const [testerResult, setTesterResult] = useState(null);
  const [mcpForm, setMcpForm] = useState({ name: '', url: '', authHeaderName: '', authHeaderValue: '', requireApproval: true });
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [toolsData, pendingData, callsData, mcpData] = await Promise.all([
      api('/api/v1/tools'),
      api('/api/v1/tool-calls?status=PENDING_APPROVAL'),
      api('/api/v1/tool-calls'),
      api('/api/v1/mcp-servers'),
    ]);
    setTools(toolsData.tools); setAgents(toolsData.agents);
    setPending(pendingData.toolCalls); setCalls(callsData.toolCalls);
    setMcpServers(mcpData.mcpServers);
  };
  useEffect(() => { load().catch((e) => setError(errText(e))); }, []);

  const act = async (fn, after) => {
    setBusy(true); setError(''); setMsg('');
    try { const d = await fn(); if (after) after(d); await load(); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const toggleGrant = (tool, agentId, granted) => act(() => api(
    `/api/v1/tools/${encodeURIComponent(tool.slug)}/permissions`,
    { method: 'POST', body: { agentId, granted } }));
  const runTester = () => act(async () => {
    let input;
    try { input = JSON.parse(tester.input || '{}'); }
    catch { throw new Error(`${t.toolInput}: invalid JSON`); }
    const d = await api(`/api/v1/tools/${encodeURIComponent(tester.slug)}/execute`, {
      method: 'POST',
      body: { ...(tester.agentId ? { agentId: tester.agentId } : {}), input },
    });
    setTesterResult(d);
    return d;
  });
  const addMcp = () => act(async () => {
    const body = { name: mcpForm.name, url: mcpForm.url, requireApproval: mcpForm.requireApproval };
    if (mcpForm.authHeaderName && mcpForm.authHeaderValue) {
      body.authHeaderName = mcpForm.authHeaderName;
      body.authHeaderValue = mcpForm.authHeaderValue;
    }
    const d = await api('/api/v1/mcp-servers', { method: 'POST', body });
    setMcpForm({ name: '', url: '', authHeaderName: '', authHeaderValue: '', requireApproval: true });
    return d;
  });
  const discover = (id) => act(
    () => api(`/api/v1/mcp-servers/${id}/discover`, { method: 'POST' }),
    (d) => setMsg(`${d.toolsImported} ${t.toolsImported}`));

  return <div className="space-y-5">
    <div>
      <h1 className="text-2xl font-bold">{t.tools}</h1>
      <p className="text-sm text-slate-500 mt-1">{t.toolsNote}</p>
    </div>
    {error && <p className="text-sm text-rose-600">{error}</p>}
    {msg && <p className="text-sm text-emerald-600">{msg}</p>}

    <div className="card p-5 space-y-3">
      <h2 className="font-bold">{t.pendingApprovals}</h2>
      {pending.length === 0
        ? <p className="text-sm text-slate-500">{t.noPending}</p>
        : pending.map((c) => <div key={c.id}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 py-2">
          <div className="min-w-0">
            <p className="text-sm font-medium">{c.toolName} <span className="text-xs text-slate-500">{c.toolSlug}</span></p>
            <p className="text-xs text-slate-500 truncate">{JSON.stringify(c.input)}</p>
          </div>
          <div className="flex gap-2">
            <button className="btn !py-1 !px-3 text-xs" disabled={busy}
              onClick={() => act(() => api(`/api/v1/tool-calls/${c.id}/approve`, { method: 'POST' }),
                (d) => setTesterResult(d))}>{t.approve}</button>
            <button className="btn-ghost !py-1 !px-3 text-xs !border-rose-300 text-rose-600" disabled={busy}
              onClick={() => act(() => api(`/api/v1/tool-calls/${c.id}/reject`, { method: 'POST' }))}>{t.reject}</button>
          </div>
        </div>)}
    </div>

    <div className="card p-5 space-y-4 overflow-x-auto">
      <h2 className="font-bold">{t.permissionMatrix}</h2>
      <table className="text-sm w-full min-w-[640px]">
        <thead><tr className="text-start text-slate-500">
          <th className="py-2 pe-3 text-start">{t.tools}</th>
          {agents.map((a) => <th key={a.id} className="py-2 px-2 text-center font-medium">{a.name}</th>)}
        </tr></thead>
        <tbody>
          {tools.map((tool) => <tr key={tool.id} className="border-t border-slate-100 dark:border-slate-800">
            <td className="py-2 pe-3">
              <p className="font-medium">{tool.name}
                {!tool.isEnabled && <span className="badge bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300 ms-2">{t.notConnected}</span>}
                {tool.requiresApproval && <span className="badge bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300 ms-2">{t.requiresApproval}</span>}
              </p>
              <p className="text-xs text-slate-500 max-w-md">{tool.description}</p>
              <p className="text-xs text-slate-400">{tool.slug}</p>
            </td>
            {agents.map((a) => {
              const granted = tool.grantedAgentIds?.includes(a.id);
              return <td key={a.id} className="py-2 px-2 text-center">
                <button disabled={busy || !tool.isEnabled} title={granted ? t.granted : t.notGranted} aria-pressed={!!granted} aria-label={`${tool.name} — ${a.name}: ${granted ? t.granted : t.notGranted}`}
                  onClick={() => toggleGrant(tool, a.id, !granted)}
                  className={`w-8 h-8 rounded-lg text-sm font-bold ${granted
                    ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-400'}`}>
                  {granted ? '✓' : '—'}</button>
              </td>;
            })}
          </tr>)}
        </tbody>
      </table>
      <p className="text-xs text-amber-600">{t.webSearchOff}</p>
    </div>

    <div className="grid lg:grid-cols-2 gap-4">
      <div className="card p-5 space-y-3">
        <h2 className="font-bold">{t.toolTester}</h2>
        <div className="grid sm:grid-cols-2 gap-3">
          <div><label className="label">{t.tools}</label>
            <select className="input" value={tester.slug}
              onChange={(e) => setTester({ ...tester, slug: e.target.value })}>
              {tools.filter((tool) => tool.isEnabled).map((tool) =>
                <option key={tool.id} value={tool.slug}>{tool.name}</option>)}
            </select></div>
          <div><label className="label">{t.asAgent}</label>
            <select className="input" value={tester.agentId}
              onChange={(e) => setTester({ ...tester, agentId: e.target.value })}>
              <option value="">{t.directRun}</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        </div>
        <div><label className="label">{t.toolInput}</label>
          <textarea className="input font-mono text-xs" rows={7} value={tester.input}
            onChange={(e) => setTester({ ...tester, input: e.target.value })} /></div>
        <button className="btn" disabled={busy} onClick={runTester}>
          {busy ? t.working : t.runTool}</button>
        {testerResult && <pre className="text-xs bg-slate-50 dark:bg-slate-800/60 rounded-xl p-3 overflow-auto max-h-80 whitespace-pre-wrap">
          {JSON.stringify(testerResult, null, 2)}</pre>}
      </div>

      <div className="space-y-4">
        <div className="card p-5 space-y-3">
          <h2 className="font-bold">{t.mcpServers}</h2>
          {mcpServers.length === 0
            ? <p className="text-sm text-slate-500">{t.noMcp}</p>
            : mcpServers.map((s) => <div key={s.id}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 py-2">
              <div className="min-w-0">
                <p className="text-sm font-medium">{s.name}
                  <span className="badge bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300 ms-2">{s.status}</span></p>
                <p className="text-xs text-slate-500 truncate">{s.url} · {s.toolCount} {t.tools}
                  {s.authHint ? ` · ${s.authHeaderName}: ${s.authHint}` : ''}</p>
                {s.lastError && <p className="text-xs text-rose-600">{s.lastError}</p>}
              </div>
              <div className="flex gap-2">
                <button className="btn-ghost !py-1 !px-2 text-xs" disabled={busy}
                  onClick={() => discover(s.id)}>{t.discover}</button>
                <button className="btn-ghost !py-1 !px-2 text-xs !border-rose-300 text-rose-600" disabled={busy}
                  onClick={() => act(() => api(`/api/v1/mcp-servers/${s.id}`, { method: 'DELETE' }))}>
                  {t.deleteTeam}</button>
              </div>
            </div>)}
          <div className="grid sm:grid-cols-2 gap-3 pt-2">
            <div><label className="label">{t.kbName}</label>
              <input className="input" value={mcpForm.name}
                onChange={(e) => setMcpForm({ ...mcpForm, name: e.target.value })} /></div>
            <div><label className="label">{t.mcpUrl}</label>
              <input className="input" placeholder="https://example.com/mcp" value={mcpForm.url}
                onChange={(e) => setMcpForm({ ...mcpForm, url: e.target.value })} /></div>
            <div><label className="label">{t.authHeader}</label>
              <input className="input" placeholder="Authorization" value={mcpForm.authHeaderName}
                onChange={(e) => setMcpForm({ ...mcpForm, authHeaderName: e.target.value })} /></div>
            <div><label className="label">{t.authValue}</label>
              <input className="input" type="password" value={mcpForm.authHeaderValue}
                onChange={(e) => setMcpForm({ ...mcpForm, authHeaderValue: e.target.value })} /></div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={mcpForm.requireApproval}
              onChange={(e) => setMcpForm({ ...mcpForm, requireApproval: e.target.checked })} />
            {t.requireApproval}</label>
          <button className="btn" disabled={busy || !mcpForm.name.trim() || !mcpForm.url.trim()}
            onClick={addMcp}>{t.addMcp}</button>
        </div>

        <div className="card p-5 space-y-2">
          <h2 className="font-bold">{t.recentToolCalls}</h2>
          {calls.slice(0, 10).map((c) => <p key={c.id} className="text-xs text-slate-500">
            <b className="text-slate-700 dark:text-slate-300">{c.toolName}</b> · {c.status}
            {c.durationMs != null ? ` · ${c.durationMs}ms` : ''}
            {c.error ? ` · ${c.error}` : ''} · {new Date(c.createdAt).toLocaleString()}</p>)}
        </div>
      </div>
    </div>
  </div>;
}
