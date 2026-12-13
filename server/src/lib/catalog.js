// Starter registry metadata ONLY. No provider is connected in Phase 1 and no
// price is asserted (null = unknown). Phase 2 refreshes this from each
// provider's live model catalog after BYOK credential validation.
export const PROVIDERS = [
  { slug:'openrouter', name:'OpenRouter', baseUrl:'https://openrouter.ai/api/v1', docsUrl:'https://openrouter.ai/docs',
    models:[{slug:'openai/gpt-4o-mini',name:'GPT-4o mini (via OpenRouter)'},{slug:'anthropic/claude-sonnet-4.5',name:'Claude Sonnet 4.5 (via OpenRouter)'}]},
  { slug:'openai', name:'OpenAI', baseUrl:'https://api.openai.com/v1', docsUrl:'https://platform.openai.com/docs',
    models:[{slug:'gpt-4o-mini',name:'GPT-4o mini'},{slug:'gpt-4o',name:'GPT-4o'}]},
  { slug:'anthropic', name:'Anthropic Claude', baseUrl:'https://api.anthropic.com/v1', docsUrl:'https://docs.anthropic.com',
    models:[{slug:'claude-sonnet-4-5',name:'Claude Sonnet 4.5'},{slug:'claude-haiku-4-5',name:'Claude Haiku 4.5'}]},
  { slug:'google-gemini', name:'Google Gemini', baseUrl:'https://generativelanguage.googleapis.com/v1beta', docsUrl:'https://ai.google.dev/docs',
    models:[{slug:'gemini-2.5-flash',name:'Gemini 2.5 Flash'},{slug:'gemini-2.5-pro',name:'Gemini 2.5 Pro'}]},
];
// Waha's existing Team Room specialists, seeded per organization on register.
// Status AVAILABLE means idle and assignable later; nothing is running.
export const STARTER_AGENTS = [
  ['Yassine','Developer','Development','Builds and reviews JavaScript/React/Node features.'],
  ['Salma','Designer','Content Creation','UI/UX design, layout, colour and visual polish.'],
  ['Omar','Marketer','Marketing','Campaigns, positioning and growth experiments.'],
  ['Nadia','SEO Specialist','Marketing','Keyword research, on-page SEO and content structure.'],
  ['Karim','Copywriter','Content Creation','Ad copy, landing pages and product descriptions.'],
  ['Sara','Business Advisor','Business','Strategy, pricing and business-model advice.'],
  ['Mehdi','Data Analyst','Data Analysis','Metrics, dashboards and data interpretation.'],
  ['Lina','QA Tester','Development','Test plans, bug reports and quality checks.'],
].map(([name,role,category,description])=>({name,role,category,description,
  systemPrompt:`You are ${name}, the ${role} on this team. ${description} Be concrete, honest about uncertainty, and produce work the team leader can review and approve.`}));

// Phase 9 QA: this used to run 12 sequential write upserts on hot
// paths (GET /providers, GET /models, before every AI call). Seed
// once per process (5-minute re-check so a wiped catalog self-heals).
let catalogSeededAt=0; let catalogSeeding=null;
export async function ensureCatalog(prisma){
  if(Date.now()-catalogSeededAt<5*60*1000) return;
  if(catalogSeeding) return catalogSeeding;
  catalogSeeding=(async()=>{
    const [providers,models]=await Promise.all([
      prisma.aIProvider.count(), prisma.aIModel.count()]);
    if(providers>=PROVIDERS.length && models>=PROVIDERS.length*2){
      catalogSeededAt=Date.now(); return;
    }
    await seedCatalog(prisma);
    catalogSeededAt=Date.now();
  })().finally(()=>{catalogSeeding=null;});
  return catalogSeeding;
}
async function seedCatalog(prisma){
  for(const p of PROVIDERS){
    const provider = await prisma.aIProvider.upsert({where:{slug:p.slug},
      update:{name:p.name,baseUrl:p.baseUrl,docsUrl:p.docsUrl},
      create:{slug:p.slug,name:p.name,baseUrl:p.baseUrl,docsUrl:p.docsUrl}});
    for(const m of p.models){
      await prisma.aIModel.upsert({where:{providerId_slug:{providerId:provider.id,slug:m.slug}},
        update:{name:m.name}, create:{providerId:provider.id,slug:m.slug,name:m.name,
        capabilities:{text:true,streaming:true,toolCalling:false,imageInput:false,note:'starter registry — verified on provider connect in Phase 2'}}});
    }
  }
}
