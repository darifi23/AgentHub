import { useEffect, useState, createContext, useContext, lazy, Suspense } from 'react';
import { Routes, Route, NavLink, Navigate, Link, useNavigate, useParams } from 'react-router-dom';
import { api, apiStream } from './lib/api.js';
import { STRINGS } from './lib/i18n.js';
// Phase 9 QA: route-level code-splitting — page modules (and
// socket.io-client via office/tasks/workflows) load on first visit
// instead of shipping in the login bundle.
const AgentsPage = lazy(()=>import('./agents.jsx').then(m=>({default:m.AgentsPage})));
const AgentDetailPage = lazy(()=>import('./agents.jsx').then(m=>({default:m.AgentDetailPage})));
const ChatPage = lazy(()=>import('./agents.jsx').then(m=>({default:m.ChatPage})));
const OfficePage = lazy(()=>import('./office.jsx').then(m=>({default:m.OfficePage})));
const TasksPage = lazy(()=>import('./tasks.jsx').then(m=>({default:m.TasksPage})));
const KnowledgePage = lazy(()=>import('./knowledge.jsx').then(m=>({default:m.KnowledgePage})));
const ToolsPage = lazy(()=>import('./knowledge.jsx').then(m=>({default:m.ToolsPage})));
const WorkflowsPage = lazy(()=>import('./workflows.jsx').then(m=>({default:m.WorkflowsPage})));
import { AnalyticsPage, SaasSettings, InvitePage, NotificationsBell, OrgSwitcher } from './saas.jsx';

const Ctx = createContext(null);
const useApp = () => useContext(Ctx);
function useFetch(path){
  const [data,setData]=useState(null); const [error,setError]=useState('');
  useEffect(()=>{ let on=true; api(path).then(d=>on&&setData(d)).catch(e=>on&&setError(e.message)); return ()=>{on=false}; },[path]);
  return {data,error};
}
function AuthPage({mode}){
  const {setSession,t}=useApp(); const navigate=useNavigate();
  const [form,setForm]=useState({name:'',email:'',password:'',organizationName:''});
  const [error,setError]=useState(''); const [busy,setBusy]=useState(false);
  const submit=async e=>{ e.preventDefault(); setBusy(true); setError('');
    try{ const body=mode==='register'?form:{email:form.email,password:form.password};
      const d=await api(`/api/v1/auth/${mode}`,{method:'POST',body}); setSession(d); navigate('/');
    }catch(err){ setError(err.message); } finally{ setBusy(false); } };
  const set=k=>e=>setForm({...form,[k]:e.target.value});
  return <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-slate-950 via-indigo-950 to-slate-900">
    <div className="w-full max-w-md">
      <div className="text-center mb-6"><div className="text-3xl font-extrabold text-white">Agent<span className="text-brand-500">Hub</span></div>
      <p className="text-slate-300 mt-2 text-sm">{t.tagline}</p></div>
      <form onSubmit={submit} className="card p-6 space-y-4">
        {mode==='register'&&<><div><label className="label">{t.name}</label><input className="input" required value={form.name} onChange={set('name')}/></div>
        <div><label className="label">{t.orgName}</label><input className="input" value={form.organizationName} onChange={set('organizationName')}/></div></>}
        <div><label className="label">{t.email}</label><input className="input" type="email" required value={form.email} onChange={set('email')}/></div>
        <div><label className="label">{t.password}</label><input className="input" type="password" required minLength={8} value={form.password} onChange={set('password')}/></div>
        {error&&<p className="text-sm text-rose-600">{error}</p>}
        <button className="btn w-full justify-center" disabled={busy}>{mode==='register'?t.register:t.login}</button>
        <p className="text-sm text-center text-slate-500">{mode==='register'?t.haveAccount:t.noAccount}{' '}
          <Link className="text-brand-600 font-medium" to={mode==='register'?'/login':'/register'}>{mode==='register'?t.login:t.register}</Link></p>
      </form></div></div>;
}

function Shell({children}){
  const {session,setSession,t,logout,lang,setLang,theme,setTheme}=useApp();
  const [open,setOpen]=useState(false);
  const nav=[['/',t.dashboard,'▦'],['/team-room',t.teamRoom,'◫'],['/agents',t.agents,'◎'],['/chat',t.chat,'✉'],['/tasks',t.tasks,'☑'],['/workflows',t.workflows,'⛓'],['/knowledge',t.knowledge,'▤'],['/tools',t.tools,'⚒'],['/models',t.models,'⬡'],['/analytics',t.analytics,'▥'],['/settings',t.settings,'⚙']];
  return <div className="min-h-screen flex">
    <aside className={`${open?'block':'hidden'} md:block w-64 shrink-0 bg-slate-950 text-slate-200 p-4 fixed md:static inset-y-0 z-20`}>
      <div className="text-2xl font-extrabold text-white px-2">Agent<span className="text-brand-500">Hub</span></div>
      <div className="px-2 mt-3"><OrgSwitcher t={t} session={session} setSession={setSession}/></div>
      <nav className="mt-6 space-y-1">{nav.map(([to,label,icon])=>
        <NavLink key={to} to={to} end={to==='/'} onClick={()=>setOpen(false)}
          className={({isActive})=>`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium ${isActive?'bg-brand-600 text-white':'hover:bg-slate-800'}`}>
          <span aria-hidden>{icon}</span>{label}</NavLink>)}</nav>
      <div className="mt-8 px-2 space-y-3 text-sm">
        <div className="flex gap-1">{['en','fr','ar'].map(l=>
          <button key={l} onClick={()=>setLang(l)} className={`px-2.5 py-1 rounded-lg uppercase text-xs font-bold ${lang===l?'bg-brand-600 text-white':'bg-slate-800'}`}>{l}</button>)}</div>
        <button className="btn-ghost w-full justify-center !border-slate-700" onClick={()=>setTheme(theme==='dark'?'light':'dark')}>
          {theme==='dark'?'☀ '+t.light:'☾ '+t.dark}</button>
        <div className="flex items-center justify-between gap-2">
          <div className="text-slate-400 truncate">{session.user.name}<br/><span className="text-xs">{session.user.email} · {session.role}</span></div>
          <NotificationsBell t={t}/></div>
        <button className="btn-ghost w-full justify-center !border-slate-700" onClick={logout}>{t.logout}</button>
      </div>
    </aside>
    <div className="flex-1 min-w-0">
      <header className="md:hidden flex items-center gap-3 p-4 border-b border-slate-200 dark:border-slate-800">
        <button className="btn-ghost" onClick={()=>setOpen(!open)} aria-label="Menu">☰</button>
        <span className="font-extrabold">Agent<span className="text-brand-500">Hub</span></span></header>
      <main className="p-4 sm:p-6 max-w-7xl mx-auto">{children}</main>
    </div></div>;
}

function Dashboard(){
  const {t,session}=useApp(); const {data,error}=useFetch('/api/v1/dashboard');
  if(error) return <p className="text-rose-600">{error}</p>;
  if(!data) return <p>{t.loading}</p>;
  const s=data.stats;
  const cards=[[t.totalAgents,s.totalAgents],[t.available,s.availableAgents],[t.active,s.activeAgents],
    [t.running,s.runningTasks],[t.completed,s.completedTasks],[t.failed,s.failedTasks],[t.teams,s.teams],
    [t.providers,s.providersConnected],[t.tokens,s.inputTokens+s.outputTokens],
    [t.cost,s.estimatedCost===null?t.unknown:'$'+s.estimatedCost.toFixed(4)]];
  return <div className="space-y-6">
    <div><h1 className="text-2xl font-bold">{t.welcome}, {session.user.name}</h1>
    <p className="text-slate-500 text-sm mt-1">{session.organization.name}</p></div>
    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">{cards.map(([label,v])=>
      <div key={label} className="card p-4"><div className="text-2xl font-extrabold">{v}</div>
      <div className="text-xs text-slate-500 mt-1">{label}</div></div>)}</div>
    <div className="card p-5"><h2 className="font-bold mb-3">{t.quick}</h2>
      <div className="flex flex-wrap gap-2">
        <Link className="btn" to="/team-room">{t.openTeamRoom}</Link>
        <Link className="btn-ghost" to="/agents">{t.viewAgents}</Link>
        <Link className="btn-ghost" to="/chat">{t.chat}</Link>
        <Link className="btn-ghost" to="/tasks">{t.newObjective}</Link>
        <Link className="btn-ghost" to="/models">{t.viewModels}</Link></div></div>
    <div className="grid md:grid-cols-2 gap-4">
      <div className="card p-5"><h2 className="font-bold mb-2">{t.recentExec}</h2>
        {data.recentExecutions.length===0?<p className="text-sm text-slate-500">{t.noExec}</p>:
        data.recentExecutions.map(e=><p key={e.id} className="text-sm py-1">{e.title||e.agent?.name||'—'} · {e.mode||''} · {e.status}</p>)}</div>
      <div className="card p-5"><h2 className="font-bold mb-2">{t.recentConv}</h2>
        {data.recentConversations.length===0?<p className="text-sm text-slate-500">{t.noConv}</p>:
        data.recentConversations.map(c=><p key={c.id} className="text-sm py-1">{c.title}</p>)}</div>
    </div></div>;
}

function TeamRoom(){ const {t,session}=useApp(); return <OfficePage t={t} session={session}/>; }
const KEY_LINKS={openrouter:'https://openrouter.ai/keys','google-gemini':'https://aistudio.google.com/apikey',
  openai:'https://platform.openai.com/api-keys',anthropic:'https://console.anthropic.com/settings/keys'};
function ProviderCard({p,reload}){
  const {t,session}=useApp();
  const [apiKey,setApiKey]=useState(''); const [busy,setBusy]=useState('');
  const [msg,setMsg]=useState(''); const [error,setError]=useState('');
  const [search,setSearch]=useState('');
  const [defaultModel,setDefaultModel]=useState(p.defaultModelSlug||p.models[0]?.slug||'');
  const canManage=['OWNER','ADMIN'].includes(session.role);
  const connected=p.credentialStatus==='CONNECTED';
  const act=async(kind,fn)=>{ setBusy(kind); setError(''); setMsg('');
    try{ const d=await fn(); setMsg(d.warning||t.saved); await reload(); }
    catch(e){ setError(e.message); } finally{ setBusy(''); } };
  const connect=()=>act('connect',async()=>{
    const d=await api(`/api/v1/providers/${p.slug}/connect`,{method:'POST',body:{apiKey}});
    setApiKey(''); return d; });
  const badge=connected
    ? <span className="badge bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200">{t.connected}</span>
    : p.credentialStatus==='INVALID'
    ? <span className="badge bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-200">{t.invalidKey}</span>
    : <span className="badge bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300">{t.notConnected}</span>;
  const shown=p.models.filter(m=>!search||(m.name+' '+m.slug).toLowerCase().includes(search.toLowerCase()));
  return <div className="card p-5 space-y-4">
    <div className="flex items-start justify-between gap-2"><div>
      <div className="font-bold flex items-center gap-2">{p.name}
        {p.isDefaultProvider&&<span className="badge bg-brand-600 text-white">{t.defaultBadge}</span>}</div>
      <div className="text-xs text-slate-500">{p.baseUrl}</div></div>{badge}</div>
    {p.keyHint&&<p className="text-xs text-slate-500">{t.keyHint}: <code>{p.keyHint}</code>
      {p.lastValidatedAt&&<> · {t.lastValidated}: {new Date(p.lastValidatedAt).toLocaleString()}</>}</p>}
    {msg&&<p className="text-sm text-emerald-600">{msg}</p>}
    {error&&<p className="text-sm text-rose-600">{error}</p>}
    {canManage&&!connected&&<div className="space-y-2">
      <label className="label">{t.apiKey}</label>
      <input className="input" type="password" autoComplete="off" value={apiKey}
        placeholder={t.apiKeyPlaceholder} onChange={e=>setApiKey(e.target.value)}/>
      <div className="flex flex-wrap gap-2">
        <button className="btn" disabled={!apiKey||busy} onClick={connect}>
          {busy==='connect'?t.working:t.connect}</button>
        {KEY_LINKS[p.slug]&&<a className="btn-ghost" href={KEY_LINKS[p.slug]} target="_blank" rel="noreferrer">{t.getKey} ↗</a>}
      </div></div>}
    {canManage&&connected&&<div className="flex flex-wrap gap-2">
      <button className="btn-ghost" disabled={busy} onClick={()=>act('validate',
        ()=>api(`/api/v1/providers/${p.slug}/validate`,{method:'POST'}))}>
        {busy==='validate'?t.working:t.validate}</button>
      <button className="btn-ghost" disabled={busy} onClick={()=>act('refresh',
        ()=>api(`/api/v1/providers/${p.slug}/refresh-models`,{method:'POST'}))}>
        {busy==='refresh'?t.working:t.refreshModels}</button>
      <button className="btn-ghost !border-rose-300 text-rose-600" disabled={busy} onClick={()=>act('disconnect',
        ()=>api(`/api/v1/providers/${p.slug}/disconnect`,{method:'POST'}))}>
        {busy==='disconnect'?t.working:t.disconnect}</button>
    </div>}
    {canManage&&connected&&p.models.length>0&&<div className="flex flex-wrap items-end gap-2">
      <div className="flex-1 min-w-[180px]"><label className="label">{t.model}</label>
        <select className="input" value={defaultModel} onChange={e=>setDefaultModel(e.target.value)}>
          {p.models.map(m=><option key={m.id} value={m.slug}>{m.name}</option>)}</select></div>
      <button className="btn-ghost" disabled={busy||!defaultModel} onClick={()=>act('default',
        ()=>api('/api/v1/providers/default',{method:'PATCH',body:{providerSlug:p.slug,modelSlug:defaultModel}}))}>
        {t.setDefault}</button></div>}
    <div>
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="text-sm font-bold">{p.models.length} {t.modelsCount}</span>
        {p.models.length>6&&<input className="input !w-44" placeholder={t.searchModels}
          value={search} onChange={e=>setSearch(e.target.value)}/>}</div>
      <ul className="space-y-2 text-sm max-h-64 overflow-auto pe-1">
        {shown.length===0&&<li className="text-slate-500">{t.noModelsMatch}</li>}
        {shown.map(m=><li key={m.id} className="border-b border-slate-100 dark:border-slate-800 pb-2">
          <div className="flex justify-between gap-2"><span className="font-medium">{m.name}</span>
            <code className="text-xs text-slate-500 break-all text-end">{m.slug}</code></div>
          <div className="text-xs text-slate-500 mt-0.5">
            {t.context}: {m.contextWindow?m.contextWindow.toLocaleString():t.unknown}
            {' · '}{t.priceIn}: {m.inputPricePer1M===null||m.inputPricePer1M===undefined?t.unknown:'$'+m.inputPricePer1M}
            {' · '}{t.priceOut}: {m.outputPricePer1M===null||m.outputPricePer1M===undefined?t.unknown:'$'+m.outputPricePer1M}
          </div></li>)}</ul>
    </div>
    {p.docsUrl&&<a className="text-brand-600 text-sm font-medium inline-block" href={p.docsUrl} target="_blank" rel="noreferrer">Docs ↗</a>}
  </div>;
}
function TestGenerate({providers}){
  const {t}=useApp();
  const connected=providers.filter(p=>p.credentialStatus==='CONNECTED'&&p.models.length>0);
  const [sel,setSel]=useState('');
  const [prompt,setPrompt]=useState(''); const [output,setOutput]=useState('');
  const [usage,setUsage]=useState(null); const [error,setError]=useState(''); const [busy,setBusy]=useState(false);
  useEffect(()=>{ if(!sel&&connected.length){
    const def=connected.find(p=>p.isDefaultProvider);
    const p=def||connected[0];
    setSel(`${p.slug}|${p.defaultModelSlug||p.models[0].slug}`); } },[providers]);
  if(connected.length===0) return <div className="card p-5 text-sm space-y-2">
    <h2 className="font-bold">{t.testGenerate}</h2><p className="text-slate-500">{t.freeKeyHint}</p></div>;
  const send=async()=>{ const [providerSlug,modelSlug]=sel.split('|');
    setBusy(true); setError(''); setOutput(''); setUsage(null);
    try{
      await apiStream('/api/v1/gateway/stream',{providerSlug,modelSlug,prompt},(event,payload)=>{
        if(event==='delta') setOutput(o=>o+payload.text);
        else if(event==='done') setUsage(payload.usage);
        else if(event==='error') setError(payload.error?.message||'Stream error');
      });
    }catch(e){ setError(e.message); } finally{ setBusy(false); } };
  return <div className="card p-5 space-y-3">
    <h2 className="font-bold">{t.testGenerate}</h2>
    <div><label className="label">{t.chooseModel}</label>
      <select className="input" value={sel} onChange={e=>setSel(e.target.value)}>
        {connected.map(p=>p.models.map(m=>
          <option key={p.slug+m.slug} value={`${p.slug}|${m.slug}`}>{p.name} — {m.name}</option>))}
      </select></div>
    <div><label className="label">{t.testPrompt}</label>
      <textarea className="input" rows={3} value={prompt} onChange={e=>setPrompt(e.target.value)}/></div>
    <button className="btn" disabled={busy||!prompt.trim()||!sel} onClick={send}>{busy?t.working:t.send}</button>
    {error&&<p className="text-sm text-rose-600">{error}</p>}
    {output&&<div><div className="label">{t.response}</div>
      <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-4 text-sm whitespace-pre-wrap">{output}</div></div>}
    {usage&&<p className="text-xs text-slate-500">{t.usage}: {usage.inputTokens??t.unknown} {t.tokensIn} · {usage.outputTokens??t.unknown} {t.tokensOut}
      {' · '}{t.cost}: {usage.estimatedCost===null?t.unknown:'$'+usage.estimatedCost.toFixed(6)}</p>}
  </div>;
}
function Models(){
  const {t}=useApp();
  const [data,setData]=useState(null); const [error,setError]=useState('');
  const reload=async()=>{ try{ setData(await api('/api/v1/providers')); }catch(e){ setError(e.message); } };
  useEffect(()=>{ reload(); },[]);
  if(error) return <p className="text-rose-600">{error}</p>; if(!data) return <p>{t.loading}</p>;
  return <div className="space-y-5"><h1 className="text-2xl font-bold">{t.models}</h1>
    <div className="card p-4 text-sm">{t.connectIntro}</div>
    <TestGenerate providers={data.providers}/>
    <div className="grid lg:grid-cols-2 gap-4">{data.providers.map(p=>
      <ProviderCard key={p.id} p={p} reload={reload}/>)}</div></div>;
}
function AgentsRoute(){ const {t,session}=useApp(); return <AgentsPage t={t} session={session}/>; }
function AgentDetailRoute(){ const {t,session}=useApp(); const {id}=useParams();
  return <AgentDetailPage t={t} session={session} id={id}/>; }
function ChatRoute(){ const {t}=useApp(); const {agentId}=useParams();
  return <ChatPage t={t} initialAgentId={agentId}/>; }
function TasksRoute(){ const {t}=useApp(); return <TasksPage t={t}/>; }
function WorkflowsRoute(){ const {t,session}=useApp(); return <WorkflowsPage t={t} session={session}/>; }
function KnowledgeRoute(){ const {t}=useApp(); return <KnowledgePage t={t}/>; }
function AnalyticsRoute(){ const {t}=useApp(); return <AnalyticsPage t={t}/>; }
function InviteRoute(){ const {t,session,setSession}=useApp(); return <InvitePage t={t} session={session} setSession={setSession}/>; }
function ToolsRoute(){ const {t}=useApp(); return <ToolsPage t={t}/>; }
function Settings(){
  const {t,session,setSession,lang,setLang,theme,setTheme}=useApp();
  const [tab,setTab]=useState(()=>new URLSearchParams(window.location.search).get('tab')||'profile');
  useEffect(()=>{ const q=new URLSearchParams(window.location.search).get('tab');
    if(q) setTab(q); },[window.location.search]);
  const [name,setName]=useState(session.user.name); const [orgName,setOrgName]=useState(session.organization.name);
  const [msg,setMsg]=useState(''); const [error,setError]=useState('');
  const saveProfile=async()=>{ setError(''); try{
      const d=await api('/api/v1/me',{method:'PATCH',body:{name,locale:lang,theme}});
      setSession({...session,user:d.user}); setMsg(t.saved);
    }catch(e){ setError(e.message); } };
  const saveOrg=async()=>{ setError(''); try{
      const d=await api('/api/v1/organization',{method:'PATCH',body:{name:orgName}});
      setSession({...session,organization:d.organization}); setMsg(t.saved);
    }catch(e){ setError(e.message); } };
  const tabs=[['profile',t.profileTab],['organization',t.organization],['members',t.members],
    ['plan',t.planUsage],['audit',t.auditLog]];
  return <div className="space-y-5"><h1 className="text-2xl font-bold">{t.settings}</h1>
    <div className="flex flex-wrap gap-2">{tabs.map(([id,label])=>
      <button key={id} onClick={()=>setTab(id)}
        className={tab===id?'btn':'btn-ghost'}>{label}</button>)}</div>
    {tab!=='profile'&&<SaasSettings t={t} session={session} setSession={setSession} tab={tab}/>}
    {tab==='profile'&&<div className="space-y-5 max-w-2xl">
    {msg&&<p className="text-emerald-600 text-sm">{msg}</p>}{error&&<p className="text-rose-600 text-sm">{error}</p>}
    <div className="card p-6 space-y-4"><h2 className="font-bold">{t.profile}</h2>
      <div><label className="label">{t.name}</label><input className="input" value={name} onChange={e=>setName(e.target.value)}/></div>
      <div><label className="label">{t.email}</label><input className="input" value={session.user.email} disabled/></div>
      <div><label className="label">{t.language}</label>
        <select className="input" value={lang} onChange={e=>setLang(e.target.value)}>
          <option value="en">English</option><option value="fr">Français</option><option value="ar">العربية</option></select></div>
      <div><label className="label">{t.theme}</label>
        <select className="input" value={theme} onChange={e=>setTheme(e.target.value)}>
          <option value="dark">{t.dark}</option><option value="light">{t.light}</option></select></div>
      <button className="btn" onClick={saveProfile}>{t.save}</button></div>
    <div className="card p-6 space-y-4"><h2 className="font-bold">{t.organization}</h2>
      <div><label className="label">{t.name}</label><input className="input" value={orgName} onChange={e=>setOrgName(e.target.value)}
        disabled={!['OWNER','ADMIN'].includes(session.role)}/></div>
      <p className="text-sm text-slate-500">{session.organization.slug} · {session.role}</p>
      {['OWNER','ADMIN'].includes(session.role)&&<button className="btn" onClick={saveOrg}>{t.save}</button>}</div>
    </div>}
  </div>;
}

export default function App(){
  const [session,setSession]=useState(null); const [ready,setReady]=useState(false);
  const [lang,setLangState]=useState(localStorage.getItem('agenthub-lang')||'en');
  const [theme,setThemeState]=useState(localStorage.getItem('agenthub-theme')||'dark');
  useEffect(()=>{ api('/api/v1/auth/me').then(d=>{ setSession(d);
      if(d.user.locale) setLangState(d.user.locale); if(d.user.theme) setThemeState(d.user.theme);
    }).catch(()=>{}).finally(()=>setReady(true)); },[]);
  useEffect(()=>{ document.documentElement.classList.toggle('dark',theme==='dark');
    document.documentElement.lang=lang; document.documentElement.dir=lang==='ar'?'rtl':'ltr';
    localStorage.setItem('agenthub-lang',lang); localStorage.setItem('agenthub-theme',theme); },[lang,theme]);
  const persistPrefs=(locale,th)=>{ if(session) api('/api/v1/me',{method:'PATCH',body:{locale,theme:th}}).catch(()=>{}); };
  const setLang=l=>{ setLangState(l); persistPrefs(l,theme); };
  const setTheme=th=>{ setThemeState(th); persistPrefs(lang,th); };
  const logout=async()=>{ await api('/api/v1/auth/logout',{method:'POST'}).catch(()=>{}); setSession(null); };
  const ctx={session,setSession,lang,setLang,theme,setTheme,logout,t:STRINGS[lang]||STRINGS.en};
  if(!ready) return <div className="min-h-screen flex items-center justify-center">AgentHub…</div>;
  return <Ctx.Provider value={ctx}><Suspense fallback={<div className="min-h-screen flex items-center justify-center">{ctx.t.loading}</div>}><Routes>
    <Route path="/login" element={session?<Navigate to="/"/>:<AuthPage mode="login"/>}/>
    <Route path="/register" element={session?<Navigate to="/"/>:<AuthPage mode="register"/>}/>
    <Route path="/invite/:token" element={<InviteRoute/>}/>
    <Route path="/*" element={session?<Shell><Routes>
      <Route path="/" element={<Dashboard/>}/>
      <Route path="/team-room" element={<TeamRoom/>}/>
      <Route path="/agents" element={<AgentsRoute/>}/>
      <Route path="/agents/:id" element={<AgentDetailRoute/>}/>
      <Route path="/chat" element={<ChatRoute/>}/>
      <Route path="/chat/:agentId" element={<ChatRoute/>}/>
      <Route path="/tasks" element={<TasksRoute/>}/>
      <Route path="/workflows" element={<WorkflowsRoute/>}/>
      <Route path="/knowledge" element={<KnowledgeRoute/>}/>
      <Route path="/tools" element={<ToolsRoute/>}/>
      <Route path="/models" element={<Models/>}/>
      <Route path="/analytics" element={<AnalyticsRoute/>}/>
      <Route path="/settings" element={<Settings/>}/>
      <Route path="*" element={<Navigate to="/"/>}/>
    </Routes></Shell>:<Navigate to="/login"/>}/>
  </Routes></Suspense></Ctx.Provider>;
}
