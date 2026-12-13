import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { ZodError } from 'zod';
import authRoutes from './routes/auth.js';
import coreRoutes from './routes/core.js';
import gatewayRoutes from './routes/gateway.js';
import agentRoutes from './routes/agents.js';
import officeRoutes from './routes/office.js';
import orchestrationRoutes from './routes/orchestration.js';
import knowledgeRoutes from './routes/knowledge.js';
import workflowRoutes from './routes/workflows.js';
import saasRoutes from './routes/saas.js';
import { prisma } from './lib/prisma.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// fetchImpl is injectable for tests (mocked provider HTTP); production
// uses the global fetch and real provider APIs.
export function createApp({ fetchImpl, toolFetchImpl, dnsLookup } = {}){
  const app=express();
  if(fetchImpl) app.locals.fetchImpl=fetchImpl;
  if(toolFetchImpl) app.locals.toolFetchImpl=toolFetchImpl;
  if(dnsLookup) app.locals.dnsLookup=dnsLookup;
  app.disable('x-powered-by');
  // Behind a hosting proxy (Railway/Render/…) set TRUST_PROXY=1 so
  // rate limiting keys on the real client IP, not the proxy's.
  if(process.env.TRUST_PROXY) app.set('trust proxy',
    process.env.TRUST_PROXY==='true' ? true : Number(process.env.TRUST_PROXY)||false);
  const allowedOrigins=(process.env.CLIENT_ORIGIN||'http://localhost:5173').split(',').map(o=>o.trim());
  // Phase 9 QA: security headers on every response (API is JSON-only,
  // so a deny-all CSP is safe here; the client host sets its own).
  app.use((req,res,next)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    // API/health are JSON-only (deny-all CSP). When SERVE_CLIENT also
    // serves the built SPA same-origin, pages need a self CSP.
    const isApi=req.path.startsWith('/api/')||req.path==='/health';
    res.setHeader('Content-Security-Policy', isApi
      ? "default-src 'none'; frame-ancestors 'none'"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' ws: wss:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    res.setHeader('Cross-Origin-Resource-Policy','same-site');
    if(process.env.COOKIE_SECURE==='true' || req.headers['x-forwarded-proto']==='https')
      res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
    next();
  });
  app.use(cors({origin:allowedOrigins,credentials:true}));
  // Phase 9 QA CSRF defense-in-depth: cookie-authenticated mutations
  // must come from an allowed Origin when the browser sends one.
  // Server-to-server webhook paths (token/HMAC auth, no cookie) exempt.
  app.use((req,res,next)=>{
    if(['GET','HEAD','OPTIONS'].includes(req.method)) return next();
    if(req.path.startsWith('/api/v1/webhooks/') || req.path==='/api/v1/billing/webhook') return next();
    const origin=req.headers.origin;
    if(origin && !allowedOrigins.includes(origin))
      return res.status(403).json({error:{code:'CSRF_ORIGIN',message:'Origin not allowed'}});
    next();
  });
  app.use(express.json({limit:'1mb',verify:(req,res,buf)=>{req.rawBody=buf;}}));
  app.use(cookieParser());
  app.get('/health',async(req,res)=>{
    try{await prisma.$queryRaw`SELECT 1`;res.json({status:'ok',database:'connected',phase:9});}
    catch{res.status(503).json({status:'degraded',database:'unavailable',phase:9});}
  });
  app.use('/api/v1/auth',authRoutes);
  app.use('/api/v1',workflowRoutes);
  app.use('/api/v1',saasRoutes);
  app.use('/api/v1',coreRoutes);
  app.use('/api/v1',gatewayRoutes);
  app.use('/api/v1',agentRoutes);
  app.use('/api/v1',officeRoutes);
  app.use('/api/v1',orchestrationRoutes);
  app.use('/api/v1',knowledgeRoutes);
  // Phase 9 deployment readiness: optionally serve the built client
  // same-origin (SERVE_CLIENT=true) so one small host can run the
  // whole product — the client calls relative /api + socket.io.
  if(process.env.SERVE_CLIENT==='true'){
    const dist=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','..','client','dist');
    if(fs.existsSync(path.join(dist,'index.html'))){
      app.use(express.static(dist,{index:false,maxAge:'1h'}));
      app.get('*',(req,res,next)=>{
        if(req.path.startsWith('/api/')||req.path==='/health') return next();
        res.sendFile(path.join(dist,'index.html'));
      });
    }
  }
  app.use((req,res)=>res.status(404).json({error:{code:'NOT_FOUND',message:'Route not found'}}));
  app.use((err,req,res,next)=>{
    if(err instanceof ZodError) return res.status(400).json({error:{code:'VALIDATION',message:'Invalid input',details:err.issues.map(i=>({path:i.path.join('.'),message:i.message}))}});
    if(err.type==='entity.parse.failed') return res.status(400).json({error:{code:'INVALID_JSON',message:'Request body is not valid JSON'}});
    if(err.type==='entity.too.large') return res.status(413).json({error:{code:'PAYLOAD_TOO_LARGE',message:'Request body too large'}});
    if(err.code&&err.httpStatus) return res.status(err.httpStatus).json({error:{code:err.code,message:err.message,details:err.details}});
    // Unique-constraint races (register/invite/slug) are conflicts, not 500s.
    if(err.code==='P2002') return res.status(409).json({error:{code:'CONFLICT',message:'A record with this unique value already exists'}});
    console.error(err);
    res.status(500).json({error:{code:'INTERNAL',message:'Internal server error'}});
  });
  return app;
}
