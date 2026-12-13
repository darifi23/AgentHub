import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import { prisma } from '../lib/prisma.js';
import { ensureCatalog, STARTER_AGENTS } from '../lib/catalog.js';
import { COOKIE, signToken, requireAuth, cookieOptions } from '../middleware/auth.js';

const router=Router();
const limiter=rateLimit({windowMs:15*60*1000,limit:50,standardHeaders:true,legacyHeaders:false,handler:rateLimitHandler});
const creds=z.object({email:z.string().email(),password:z.string().min(8).max(200)});
const registerSchema=creds.extend({name:z.string().min(1).max(120),organizationName:z.string().min(1).max(120).optional()});
const slugify=s=>s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'org';
function setCookie(res,token){res.cookie(COOKIE,token,cookieOptions());}
const publicUser=u=>({id:u.id,email:u.email,name:u.name,locale:u.locale,theme:u.theme});

router.post('/register',limiter,async(req,res,next)=>{
  try{
    const data=registerSchema.parse(req.body);
    const email=data.email.toLowerCase();
    if(await prisma.user.findUnique({where:{email}}))
      return res.status(409).json({error:{code:'EMAIL_TAKEN',message:'Email already registered'}});
    await ensureCatalog(prisma);
    const orgName=data.organizationName||`${data.name}'s Workspace`;
    const result=await prisma.$transaction(async(tx)=>{
      const user=await tx.user.create({data:{email,name:data.name,passwordHash:await bcrypt.hash(data.password,12)}});
      const org=await tx.organization.create({data:{name:orgName,slug:`${slugify(orgName)}-${user.id.slice(0,8)}`}});
      await tx.membership.create({data:{userId:user.id,organizationId:org.id,role:'OWNER'}});
      await tx.subscription.create({data:{organizationId:org.id,plan:'FREE'}});
      const agents=[];
      for(const a of STARTER_AGENTS) agents.push(await tx.agent.create({data:{...a,organizationId:org.id,createdById:user.id,status:'AVAILABLE'}}));
      const team=await tx.team.create({data:{organizationId:org.id,name:'Team Room',description:'Your starter AI workforce',leaderAgentId:agents[0].id}});
      for(const a of agents) await tx.teamMember.create({data:{teamId:team.id,agentId:a.id}});
      await tx.auditLog.create({data:{organizationId:org.id,userId:user.id,action:'organization.created',entity:'Organization',entityId:org.id}});
      return {user,org};
    });
    setCookie(res,signToken(result.user,result.org.id));
    res.status(201).json({user:publicUser(result.user),organization:result.org,role:'OWNER'});
  }catch(e){next(e);}
});
router.post('/login',limiter,async(req,res,next)=>{
  try{
    const data=creds.parse(req.body);
    const user=await prisma.user.findUnique({where:{email:data.email.toLowerCase()},
      include:{memberships:{include:{organization:true},orderBy:{createdAt:'asc'}}}});
    // Always run bcrypt (dummy hash when user is absent) so response
    // timing does not reveal whether the email is registered.
    const passwordOk=await bcrypt.compare(data.password,
      user?user.passwordHash:'$2b$12$x0QfS.r.Y7H/HUgKLY8ir.hFWXvu/FpScldNWc5M9JFh2Pdst42B2');
    if(!user || !passwordOk)
      return res.status(401).json({error:{code:'BAD_CREDENTIALS',message:'Invalid email or password'}});
    const m=user.memberships[0];
    if(!m) return res.status(403).json({error:{code:'NO_MEMBERSHIP',message:'No organization membership'}});
    setCookie(res,signToken(user,m.organizationId));
    res.json({user:publicUser(user),organization:m.organization,role:m.role});
  }catch(e){next(e);}
});
router.post('/logout',(req,res)=>{res.clearCookie(COOKIE,{path:'/'});res.json({ok:true});});
router.get('/me',requireAuth,async(req,res,next)=>{
  try{
    const memberships=await prisma.membership.findMany({where:{userId:req.user.id},
      include:{organization:true},orderBy:{createdAt:'asc'}});
    res.json({user:publicUser(req.user),organization:req.organization,role:req.membership.role,
      organizations:memberships.map(m=>({...m.organization,role:m.role,isActive:m.organizationId===req.organization.id}))});
  }catch(e){next(e);}
});
export default router;
