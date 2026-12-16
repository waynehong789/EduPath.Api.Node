import {importPdf} from './pdf.js';
import {randomUUID} from 'node:crypto';
import {createProvider} from './providers.js';
import {db} from './db.js';
import {fingerprint,hash} from './papers.js';
import {generateBatch,GenerationError,type Config,type Provider,type Usage} from './ai-provider.js';

async function claim(){
 return db.$transaction(async tx=>{
  const [row]=await tx.$queryRaw<{id:string;expired:boolean}[]>`
   SELECT id,status='PROCESSING' AS expired FROM "GenerationJob"
   WHERE "jobType" IN ('AI','PDF') AND (status='QUEUED' OR
    (status='PROCESSING' AND "leaseUntil"<=NOW()))
   ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1`;
  if(!row)return null;
  return tx.generationJob.update({where:{id:row.id},data:{
   status:'PROCESSING',leaseUntil:new Date(Date.now()+240000),
   retryCount:{increment:row.expired?1:0}
  },include:{paper:{include:{items:{orderBy:{ordinal:'asc'},include:{question:{include:{readingGroup:true}}}}}}}});
 });
}

// One lease covers one batch. No transaction or row lock is held during inference.
export async function workOnce(provider?:Provider){
 const job=await claim();
 if(!job)return false;
 if(job.jobType==='PDF')return importPdf(job,provider);
 const {paper,teacherId,paperRevision,leaseUntil}=job;
 const config=job.requestConfig as unknown as Config & {provider?:string};
 const target=paper.items.find(i=>i.questionId===config.targetId);
 const material=(target??paper.items[0])?.question.readingGroup;
 const passage=(material?.passages as {text:string}[]|undefined)?.map(part=>part.text).join('\n\n')??'';
 const count=Math.min(10,config.questionCount-job.generatedCount);
 const usage:Usage={calls:0,tokens:0,elapsedMs:0,...job.usage as object};
 const started=Date.now();
 let batch:Awaited<ReturnType<typeof generateBatch>>=[];
 let errorCode:string|null=null;
 try{
  if(job.retryCount>2)throw new GenerationError('LEASE_EXPIRED');
  if(paper.revision!==paperRevision||paper.status!=='PROCESSING'||(config.targetId&&!target))
   throw new GenerationError('STALE_DRAFT');
  const send=provider??createProvider(config.provider,job.model);
  const guarded:Provider=async(step,data,metrics)=>{
   // Cancellation and lease takeover also stop the next paid call in this batch.
   if(!leaseUntil||leaseUntil<=new Date()||!await db.generationJob.findFirst({
    where:{id:job.id,leaseUntil,status:'PROCESSING',paperRevision},select:{id:true}
   }))throw new GenerationError('LEASE_EXPIRED');
   return send(step,data,metrics);
  };
  batch=await generateBatch(config,count,paper.items.map(i=>i.question.text),passage,guarded,usage);
  if(batch.length<count)errorCode='QUALITY_CHECK';
 }catch(e){
  errorCode=e instanceof GenerationError?e.message:e instanceof Error&&e.name==='TimeoutError'?'TIMEOUT':'INVALID_RESPONSE';
 }
 usage.elapsedMs+=Date.now()-started;
 await db.$transaction(async tx=>{
  const held=await tx.generationJob.updateMany({where:{id:job.id,status:'PROCESSING',leaseUntil,
   paperRevision},data:{leaseUntil:null}});
  if(!held.count)return;
  const generatedCount=job.generatedCount+batch.length;
  const complete=generatedCount===config.questionCount;
  const failure=errorCode!==null;
  const stop=failure&&(job.retryCount>=2||['NOT_CONFIGURED','INVALID_PROVIDER','QUOTA_EXHAUSTED','HTTP_401','HTTP_403','STALE_DRAFT'].includes(errorCode!));
  const done=complete||stop;
  const updated=await tx.teacherPaper.updateMany({where:{id:paper.id,teacherId,revision:paperRevision,status:'PROCESSING'},
   data:{revision:{increment:1},status:done?'DRAFT':'PROCESSING'}});
  if(!updated.count){
   await tx.generationJob.update({where:{id:job.id},data:{status:'CANCELLED',completedAt:new Date(),
    errorCode:'STALE_DRAFT',usage:{...usage}}});
   return;
  }
  let readingGroupId=material?.id;
  if(batch.length&&config.subject==='reading'&&!readingGroupId){
   const text=batch[0].passage;
   readingGroupId=randomUUID();
   await tx.readingGroup.create({data:{id:readingGroupId,ownerId:teacherId,title:'Reading passage',
    kind:'ai',passages:[{label:'',text}],contentHash:hash(text)}});
  }
  for(const [index,q] of batch.entries()){
   const created=await tx.question.create({data:{
    legacyId:'ai:'+randomUUID(),ownerId:teacherId,visibility:'PRIVATE',sourceType:'AI',
    subject:config.subject,yearLevel:config.yearLevel,difficulty:q.difficulty,skill:q.skill,
    text:q.text,options:q.options,correctIndex:q.correctIndex,explanation:q.explanation,
    readingGroupId,answerSource:'AI_GENERATED',reviewState:'PENDING_REVIEW',
    revision:(target?.question.revision??0)+1,contentHash:fingerprint(config.subject,q.passage,q),
    validationResult:{...q.validationResult,provider:config.provider??'openai',model:job.model}
   }});
   if(target){
    await tx.teacherPaperItem.update({where:{id:target.id},data:{questionId:created.id}});
   }else{
    await tx.teacherPaperItem.create({data:{paperId:paper.id,teacherId,questionId:created.id,ordinal:paper.items.length+index}});
   }
  }
  await tx.generationJob.update({where:{id:job.id},data:{
   paperRevision:{increment:1},generatedCount,progress:Math.floor(100*generatedCount/config.questionCount),
   status:complete?'COMPLETED':stop?(generatedCount?'PARTIALLY_COMPLETED':'FAILED'):'QUEUED',
   completedAt:done?new Date():null,errorCode,usage:{...usage},
   retryCount:failure&&!stop?job.retryCount+1:job.retryCount
  }});
 });
 return true;
}
