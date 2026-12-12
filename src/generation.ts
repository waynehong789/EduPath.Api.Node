import {Router,type Request,type Response,type RequestHandler} from 'express';
import {z} from 'zod';
import type {Prisma} from '@prisma/client';
import {providerSettings} from './providers.js';
import {db} from './db.js';
import {generationInput,type Config} from './ai-provider.js';

export const generationRoutes=Router();
export const route=(fn:(req:Request,res:Response)=>Promise<unknown>):RequestHandler=>(req,res,next)=>{
 res.set('Cache-Control','no-store');
 if(req.actor?.role!=='TEACHER')return res.status(403).json({error:'Teachers only.'});
 fn(req,res).catch(next);
};
const selection=providerSettings();
const active=['QUEUED','PROCESSING','VALIDATING'] as const;
export const jobFields={jobType:true,id:true,paperId:true,status:true,progress:true,requestedCount:true,generatedCount:true,
 retryCount:true,errorCode:true,paperRevision:true} as const;
export async function capacity(tx:Prisma.TransactionClient,teacherId:string){
 await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'ai:'+teacherId},0))`;
 const count=await tx.generationJob.count({where:{teacherId,status:{in:[...active]}}});
 if(count>=2)throw Object.assign(Error('Two generation jobs are already active.'),{httpStatus:429});
}
function enqueue(tx:Prisma.TransactionClient,teacherId:string,paperId:string,paperRevision:number,config:Config){
 return tx.generationJob.create({data:{teacherId,paperId,paperRevision,jobType:'AI',
  requestConfig:{...config,provider:selection.provider},requestedCount:config.questionCount,model:selection.model},select:jobFields});
}
export function accepted(res:Response,job:{id:string;paperId:string;status:string}){
 return res.status(202).json({jobId:job.id,paperId:job.paperId,status:job.status});
}
generationRoutes.post('/papers/generate',route(async(req,res)=>{
 const parsed=generationInput.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({error:'Choose a subject, 1–50 questions and valid settings.'});
 const teacherId=req.actor!.id,c=parsed.data;
 const job=await db.$transaction(async tx=>{
  await capacity(tx,teacherId);
  const paper=await tx.teacherPaper.create({data:{teacherId,sourceType:'AI',status:'PROCESSING',
   subject:c.subject,yearLevel:c.yearLevel,topic:c.topics,difficulty:c.difficulty,instructions:c.instructions,
   title:c.title||({math:'Maths',reading:'Reading',thinking:'Thinking Skills'}[c.subject]+' practice · '+c.questionCount+' questions')}});
  return enqueue(tx,teacherId,paper.id,paper.revision,c);
 });
 return accepted(res,job);
}));
generationRoutes.post('/papers/:id/questions/:qid/regenerate',route(async(req,res)=>{
 const revision=z.strictObject({revision:z.number().int().positive()}).safeParse(req.body);
 if(!revision.success)return res.status(400).json({error:'Provide the current version.'});
 const teacherId=req.actor!.id;
 const job=await db.$transaction(async tx=>{
  await capacity(tx,teacherId);
  const p=await tx.teacherPaper.findFirst({where:{id:req.params.id,teacherId,sourceType:'AI',
   items:{some:{questionId:req.params.qid}}},include:{jobs:{orderBy:{createdAt:'desc'},take:1}}});
  if(!p||!p.jobs[0])return null;
  const changed=await tx.teacherPaper.updateMany({where:{id:p.id,revision:revision.data.revision,
   status:{in:['DRAFT','IN_REVIEW','READY']}},data:{status:'PROCESSING',approvedAt:null,revision:{increment:1}}});
  if(!changed.count)return null;
  const config=generationInput.parse({...generationInput.strip().parse(p.jobs[0].requestConfig),
   subject:p.subject,yearLevel:p.yearLevel,questionCount:1});
  return enqueue(tx,teacherId,p.id,p.revision+1,{...config,targetId:req.params.qid});
 });
 return job?accepted(res,job):res.status(409).json({error:'Reload this draft before regenerating.'});
}));

generationRoutes.get('/jobs/:id',route(async(req,res)=>{
 const job=await db.generationJob.findFirst({where:{id:req.params.id,teacherId:req.actor!.id},select:jobFields});
 return job?res.json(job):res.status(404).json({error:'Job not found.'});
}));
generationRoutes.post('/jobs/:id/:action',route(async(req,res)=>{
 const teacherId=req.actor!.id,retry=req.params.action==='retry';
 if(!retry&&req.params.action!=='cancel')return res.sendStatus(404);
 const result=await db.$transaction(async tx=>{
  if(retry)await capacity(tx,teacherId);
  const id=req.params.id;
  await tx.$queryRaw`SELECT id FROM "GenerationJob" WHERE id=${id} AND "teacherId"=${teacherId} FOR UPDATE`;
  const j=await tx.generationJob.findFirst({where:{id,teacherId}});
  if(!j)return null;
  const allowed:readonly string[]=retry?['PARTIALLY_COMPLETED','CANCELLED','FAILED']:active;
  if(!allowed.includes(j.status))return false;
  const changed=await tx.teacherPaper.updateMany({where:{id:j.paperId,teacherId,revision:j.paperRevision,
   status:retry?'DRAFT':'PROCESSING'},data:{revision:{increment:1},status:retry?'PROCESSING':'DRAFT'}});
  if(!changed.count)return false;
  return tx.generationJob.update({where:{id},select:jobFields,data:{paperRevision:{increment:1},
   status:retry?'QUEUED':'CANCELLED',leaseUntil:null,completedAt:retry?null:new Date(),
   retryCount:retry?0:j.retryCount,errorCode:null}});
 });
 if(!result)return res.status(result===null?404:409).json({error:'Job unavailable or draft changed.'});
 return res.json(result);
}));
