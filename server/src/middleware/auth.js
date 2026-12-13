import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma.js';
export const COOKIE='agenthub_token';
// Phase 9 QA: never sign/verify production sessions with the public
// dev fallback — anyone could forge an OWNER token. Production must
// set a long random JWT_SECRET (see docs/DEPLOYMENT.md).
let warnedDevSecret=false;
export function jwtSecret(){
  const secret=process.env.JWT_SECRET;
  if(process.env.NODE_ENV==='production'){
    if(!secret || secret.length<32 || secret==='dev-only-change-me')
      throw new Error('JWT_SECRET must be set to a random value of at least 32 characters in production (generate: openssl rand -base64 48). Refusing to use the dev fallback.');
    return secret;
  }
  if(!secret && !warnedDevSecret){ warnedDevSecret=true;
    console.warn('WARNING: JWT_SECRET is not set; using the dev-only fallback. Set JWT_SECRET in server/.env before deploying.'); }
  return secret || 'dev-only-change-me';
}
// Session cookie options. Default SameSite=Lax (same-origin client).
// Split-origin hosting (client and API on different sites) needs
// COOKIE_SAMESITE=none, which browsers only accept with Secure.
export function cookieOptions(){
  const sameSite=['lax','strict','none'].includes(process.env.COOKIE_SAMESITE)
    ? process.env.COOKIE_SAMESITE : 'lax';
  return { httpOnly:true, sameSite,
    secure: process.env.COOKIE_SECURE==='true' || sameSite==='none' || process.env.NODE_ENV==='production',
    maxAge:7*24*3600*1000, path:'/' };
}
export function assertJwtConfigured(){ if(process.env.NODE_ENV==='production') jwtSecret(); }
export function verifyToken(token){ return jwt.verify(token, jwtSecret()); }
export function signToken(user, organizationId){
  return jwt.sign({sub:user.id, org:organizationId}, jwtSecret(), {expiresIn:'7d'});
}
export async function requireAuth(req,res,next){
  try{
    const token = req.cookies?.[COOKIE] || (req.headers.authorization||'').replace('Bearer ','');
    if(!token) return res.status(401).json({error:{code:'UNAUTHENTICATED',message:'Authentication required'}});
    const payload = verifyToken(token);
    const membership = await prisma.membership.findUnique({
      where:{userId_organizationId:{userId:payload.sub, organizationId:payload.org}},
      include:{user:true, organization:true}});
    if(!membership) return res.status(403).json({error:{code:'NO_MEMBERSHIP',message:'No membership in this organization'}});
    req.user=membership.user; req.organization=membership.organization; req.membership=membership;
    next();
  }catch{ return res.status(401).json({error:{code:'INVALID_TOKEN',message:'Invalid or expired session'}}); }
}
export function requireRole(...roles){
  return (req,res,next)=> roles.includes(req.membership.role) ? next()
    : res.status(403).json({error:{code:'FORBIDDEN',message:'Insufficient role'}});
}
