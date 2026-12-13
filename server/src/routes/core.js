import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ensureCatalog } from '../lib/catalog.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
const router=Router();
router.use(requireAuth);
const orgId=req=>req.organization.id;

router.get('/dashboard',async(req,res,next)=>{
  try{
    const oid=orgId(req);
    const [totalAgents,activeAgents,availableAgents,runningTasks,completedTasks,failedTasks,usage,recentExecutions,recentConversations,teams,providersConnected,unknownCostRecords]=await Promise.all([
      prisma.agent.count({where:{organizationId:oid,isArchived:false}}),
      prisma.agent.count({where:{organizationId:oid,isArchived:false,status:{in:['WORKING','THINKING','REVIEWING']}}}),
      prisma.agent.count({where:{organizationId:oid,isArchived:false,status:'AVAILABLE'}}),
      prisma.task.count({where:{organizationId:oid,status:'RUNNING'}}),
      prisma.task.count({where:{organizationId:oid,status:'COMPLETED'}}),
      prisma.task.count({where:{organizationId:oid,status:'FAILED'}}),
      prisma.usageRecord.aggregate({where:{organizationId:oid},_sum:{inputTokens:true,outputTokens:true,estimatedCost:true},_count:true}),
      prisma.execution.findMany({where:{organizationId:oid},orderBy:{createdAt:'desc'},take:5,include:{agent:{select:{name:true}},task:{select:{title:true}}}}),
      prisma.conversation.findMany({where:{organizationId:oid},orderBy:{updatedAt:'desc'},take:5}),
      prisma.team.count({where:{organizationId:oid}}),
      prisma.providerCredential.count({where:{organizationId:oid,status:'CONNECTED'}}),
      prisma.usageRecord.count({where:{organizationId:oid,estimatedCost:null}}),
    ]);
    res.json({stats:{totalAgents,activeAgents,availableAgents,runningTasks,completedTasks,failedTasks,teams,providersConnected,
      usageRecords:usage._count,inputTokens:usage._sum.inputTokens??0,outputTokens:usage._sum.outputTokens??0,
      // Null when any record's cost is unknown: a partial sum would lie.
      estimatedCost:(usage._count===0||unknownCostRecords>0||usage._sum.estimatedCost===null)?null:Number(usage._sum.estimatedCost),
      knownCost:usage._sum.estimatedCost===null?null:Number(usage._sum.estimatedCost),
      unknownCostRecords},
      recentExecutions,recentConversations});
  }catch(e){next(e);}
});
router.get('/providers',async(req,res,next)=>{
  try{
    await ensureCatalog(prisma);
    const providers=await prisma.aIProvider.findMany({where:{isEnabled:true},include:{models:{where:{isEnabled:true},orderBy:{name:'asc'}}},orderBy:{name:'asc'}});
    const creds=await prisma.providerCredential.findMany({where:{organizationId:orgId(req)}});
    const byProvider=Object.fromEntries(creds.map(c=>[c.providerId,c]));
    const org=await prisma.organization.findUnique({where:{id:orgId(req)},
      include:{defaultProvider:{select:{slug:true}},defaultModel:{select:{slug:true}}}});
    res.json({providers:providers.map(p=>({...p,
      models:p.models.map(m=>({...m,
        inputPricePer1M:m.inputPricePer1M===null?null:Number(m.inputPricePer1M),
        outputPricePer1M:m.outputPricePer1M===null?null:Number(m.outputPricePer1M)})),
      credentialStatus:byProvider[p.id]?.status??'NOT_CONNECTED',
      keyHint:byProvider[p.id]?.keyHint??null,
      lastValidatedAt:byProvider[p.id]?.lastValidatedAt??null,
      isDefaultProvider:org.defaultProviderId===p.id,
      defaultModelSlug:org.defaultProviderId===p.id?(org.defaultModel?.slug??null):null})),
      defaultProviderSlug:org.defaultProvider?.slug??null,
      defaultModelSlug:org.defaultModel?.slug??null});
  }catch(e){next(e);}
});
router.get('/models',async(req,res,next)=>{
  try{await ensureCatalog(prisma);
    res.json({models:await prisma.aIModel.findMany({where:{isEnabled:true},include:{provider:{select:{slug:true,name:true}}},orderBy:{name:'asc'}})});}
  catch(e){next(e);}
});
const profileSchema=z.object({name:z.string().min(1).max(120).optional(),
  locale:z.enum(['en','fr','ar']).optional(),theme:z.enum(['dark','light']).optional()}).strict();
router.patch('/me',async(req,res,next)=>{
  try{const data=profileSchema.parse(req.body);
    const user=await prisma.user.update({where:{id:req.user.id},data});
    res.json({user:{id:user.id,email:user.email,name:user.name,locale:user.locale,theme:user.theme}});}
  catch(e){next(e);}
});
export default router;
