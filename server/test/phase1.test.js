// Phase 1 integration tests against a real PostgreSQL.
// If DATABASE_URL is unset, an embedded PostgreSQL is started in a temp dir
// (requires running as a non-root user; PostgreSQL refuses root).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { embeddedPgInitdbFlags } from '../scripts/pg-locale.mjs';

let pg=null, app, prisma;
const PORT=55433;
before(async()=>{
  if(!process.env.DATABASE_URL){
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agenthub-pg-'));
    pg=new EmbeddedPostgres({databaseDir:dir,user:'agenthub',password:'agenthub',port:PORT,persistent:false,initdbFlags:embeddedPgInitdbFlags()});
    await pg.initialise(); await pg.start(); await pg.createDatabase('agenthub_test');
    process.env.DATABASE_URL=`postgresql://agenthub:agenthub@localhost:${PORT}/agenthub_test`;
  }
  process.env.JWT_SECRET='test-secret';
  execFileSync('npx',['prisma','db','push','--skip-generate'],{cwd:new URL('..',import.meta.url).pathname,env:process.env,stdio:'pipe'});
  ({ createApp:app } = await import('../src/app.js').then(m=>({createApp:m.createApp()})));
  ({ prisma } = await import('../src/lib/prisma.js'));
});
after(async()=>{ await prisma?.$disconnect(); await pg?.stop(); });

async function register(email,name='Waha'){
  const res=await request(app).post('/api/v1/auth/register').send({email,password:'password123',name});
  assert.equal(res.status,201,JSON.stringify(res.body));
  return {res, cookie:res.headers['set-cookie'][0].split(';')[0]};
}
test('health reports database connected',async()=>{
  const res=await request(app).get('/health');
  assert.equal(res.status,200); assert.equal(res.body.database,'connected');
});
test('register creates org, owner membership, 8 seeded agents, 1 team',async()=>{
  const {cookie,res}=await register('a@test.dev');
  assert.equal(res.body.role,'OWNER');
  const agents=await request(app).get('/api/v1/agents').set('Cookie',cookie);
  assert.equal(agents.body.agents.length,8);
  assert.deepEqual(agents.body.agents.map(a=>a.name),
    ['Yassine','Salma','Omar','Nadia','Karim','Sara','Mehdi','Lina']);
  assert.ok(agents.body.agents.every(a=>a.status==='AVAILABLE'));
  const teams=await request(app).get('/api/v1/teams').set('Cookie',cookie);
  assert.equal(teams.body.teams.length,1);
  assert.equal(teams.body.teams[0].members.length,8);
});
test('login + me + wrong password rejected',async()=>{
  const bad=await request(app).post('/api/v1/auth/login').send({email:'a@test.dev',password:'wrong-password'});
  assert.equal(bad.status,401);
  const ok=await request(app).post('/api/v1/auth/login').send({email:'a@test.dev',password:'password123'});
  assert.equal(ok.status,200);
  const cookie=ok.headers['set-cookie'][0].split(';')[0];
  const me=await request(app).get('/api/v1/auth/me').set('Cookie',cookie);
  assert.equal(me.body.user.email,'a@test.dev');
  const anon=await request(app).get('/api/v1/auth/me');
  assert.equal(anon.status,401);
});
test('dashboard counts come from the database',async()=>{
  const {cookie}=await register('dash@test.dev','Dash');
  const res=await request(app).get('/api/v1/dashboard').set('Cookie',cookie);
  assert.equal(res.body.stats.totalAgents,8);
  assert.equal(res.body.stats.availableAgents,8);
  assert.equal(res.body.stats.activeAgents,0);
  assert.equal(res.body.stats.runningTasks,0);
  assert.equal(res.body.stats.providersConnected,0);
  assert.equal(res.body.stats.estimatedCost,null);
});
test('org isolation: user B cannot see user A agent by id',async()=>{
  const a=await register('iso-a@test.dev','A');
  const b=await register('iso-b@test.dev','B');
  const agentsA=await request(app).get('/api/v1/agents').set('Cookie',a.cookie);
  const id=agentsA.body.agents[0].id;
  const asB=await request(app).get(`/api/v1/agents/${id}`).set('Cookie',b.cookie);
  assert.equal(asB.status,404);
  const dashB=await request(app).get('/api/v1/dashboard').set('Cookie',b.cookie);
  assert.equal(dashB.body.stats.totalAgents,8); // B's own seeded team only
});
test('providers registry is honest: not connected, no key stored',async()=>{
  const {cookie}=await register('prov@test.dev','Prov');
  const res=await request(app).get('/api/v1/providers').set('Cookie',cookie);
  assert.equal(res.body.providers.length,4);
  assert.ok(res.body.providers.every(p=>p.credentialStatus==='NOT_CONNECTED'&&p.keyHint===null));
  assert.ok(res.body.providers.every(p=>p.models.length>=2));
});
test('settings persist: profile locale/theme and org rename',async()=>{
  const {cookie}=await register('set@test.dev','Set');
  const patch=await request(app).patch('/api/v1/me').set('Cookie',cookie).send({locale:'ar',theme:'light'});
  assert.equal(patch.body.user.locale,'ar'); assert.equal(patch.body.user.theme,'light');
  const org=await request(app).patch('/api/v1/organization').set('Cookie',cookie).send({name:'Darifi AI'});
  assert.equal(org.body.organization.name,'Darifi AI');
  const me=await request(app).get('/api/v1/auth/me').set('Cookie',cookie);
  assert.equal(me.body.organization.name,'Darifi AI');
});
test('validation errors are consistent',async()=>{
  const res=await request(app).post('/api/v1/auth/register').send({email:'not-an-email',password:'short',name:''});
  assert.equal(res.status,400); assert.equal(res.body.error.code,'VALIDATION');
});
