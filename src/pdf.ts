import express from 'express';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {db} from './db.js';
import {route,capacity,accepted} from './generation.js';
import {fingerprint,hash} from './papers.js';
import {format,type Provider} from './ai-provider.js';
import {createProvider,providerSettings} from './providers.js';
import type {GenerationJob,TeacherPaper} from '@prisma/client';

const root=resolve(process.env.PDF_STORE||'.private-pdf');
const path=(key:string)=>resolve(root,z.string().uuid().parse(key)+'.pdf');
async function decode(key:string,...args:string[]){
 const {stdout}=await promisify(execFile)(process.env.PDF_PYTHON||'python',
  ['-I','scripts/pdf_import.py',path(key),...args],
  {encoding:'buffer',timeout:args[0]==='extract'?155000:20000,maxBuffer:8*1024*1024,windowsHide:true});
 return stdout;
}
const live=(teacherId:string,id:string)=>({teacherId,id,status:'ACTIVE',expiresAt:{gt:new Date()}});
export const pdfRoutes=express.Router();
const raw=express.raw({type:'application/pdf',limit:'25mb'});
pdfRoutes.post('/documents',route(async(req,res)=>{
 try{await new Promise<void>((ok,no)=>raw(req,res,e=>e?no(e):ok()))}
 catch{return res.status(413).json({error:'Upload a PDF up to 25 MB.'})}
 const data=req.body;
 if(!Buffer.isBuffer(data)||data.subarray(0,5).toString()!=='%PDF-')
  return res.status(400).json({error:'Choose a PDF file.'});
 const storageKey=randomUUID();
 await mkdir(root,{recursive:true,mode:0o700});
 await writeFile(path(storageKey),data,{flag:'wx',mode:0o600});
 let saved=false;
 try{
  const pageCount=Number(await decode(storageKey,'check').catch(()=>0));
  if(!pageCount)return res.status(422).json({error:'Cannot decode PDF. Check encryption, active content, size and the 50-page limit.'});
  const doc=await db.uploadedDocument.create({data:{teacherId:req.actor!.id,storageKey,pageCount,
   originalFileName:'upload.pdf',mimeType:'application/pdf',fileSize:data.length,status:'ACTIVE',
   fileHash:createHash('sha256').update(data).digest('hex'),expiresAt:new Date(Date.now()+30*86400000)},
   select:{id:true,pageCount:true,expiresAt:true}});
  saved=true;
  return res.status(201).json(doc);
 }finally{if(!saved)await rm(path(storageKey),{force:true})}
}));
pdfRoutes.get('/documents/:id/preview',route(async(req,res)=>{
 const page=Number(req.query.page);
 const doc=await db.uploadedDocument.findFirst({where:live(req.actor!.id,String(req.params.id))});
 if(!doc||!Number.isInteger(page)||page<1||page>doc.pageCount!)return res.status(404).json({error:'Page unavailable.'});
 const png=await decode(doc.storageKey,'preview',String(page)).catch(()=>null);
 return png?res.type('png').send(png):res.status(422).json({error:'Page unavailable.'});
}));
export async function purgePdf(id?:string,teacherId?:string){
 const docs=await db.uploadedDocument.findMany({where:{status:'ACTIVE',...(id?{id,teacherId}:{expiresAt:{lte:new Date()}})},take:10});
 for(const d of docs){
  await rm(path(d.storageKey),{force:true});
  await rm(path(d.storageKey)+'.pages',{force:true});
  await db.uploadedDocument.update({where:{id:d.id},data:{status:'DELETED',deletedAt:new Date()}});
 }
 return docs.length;
}
pdfRoutes.delete('/documents/:id',route(async(req,res)=>{
 const count=await purgePdf(String(req.params.id),req.actor!.id);
 return count?res.json({deleted:true}):res.status(404).json({error:'Document unavailable.'});
}));
const settings=z.strictObject({title:z.string().trim().min(1).max(100),subject:z.enum(['math','thinking','reading']),
 yearLevel:z.number().int().min(1).max(12).nullish(),durationMinutes:z.number().int().min(1).max(600).nullish(),
 documentId:z.string().min(1),start:z.number().int().positive().default(1),end:z.number().int().positive().optional(),
 useAI:z.boolean().default(false),answers:z.enum(['auto','yes','none']).default('auto')});
pdfRoutes.post('/papers/from-pdf',route(async(req,res)=>{
 const input=settings.safeParse(req.body);
 if(!input.success)return res.status(400).json({error:'Check title, subject and page range.'});
 const teacherId=req.actor!.id;
 const {documentId,start,end,answers,useAI,...meta}=input.data;
 const job=await db.$transaction(async tx=>{
  await capacity(tx,teacherId);
  const d=await tx.uploadedDocument.findFirst({where:live(teacherId,documentId)});
  if(!d||start>(end??d.pageCount!)||(end??0)>d.pageCount!)return null;
  const p=await tx.teacherPaper.create({data:{...meta,teacherId,status:'PROCESSING',sourceType:'PDF'}});
  const ai=useAI?providerSettings():null;
  return tx.generationJob.create({data:{paperId:p.id,paperRevision:p.revision,teacherId,documentId,jobType:'PDF',
   model:ai?.model,requestConfig:{...(ai?{provider:ai.provider}:{}),useAI,start,end:end??d.pageCount!,answers}}});
 });
 return job?accepted(res,job):res.status(400).json({error:'Document or page range unavailable.'});
}));

type Row={passageIndex:number;text:string;options:string[];page:number;number:number;section:string;boxes:number[][];keys:number[][]};
export async function importPdf(job:GenerationJob & {paper:TeacherPaper},provider?:Provider){
 const {teacherId,paper,documentId,paperRevision}=job;
 if(paper.revision!==paperRevision||paper.status!=='PROCESSING'||job.retryCount>2){
  await db.$transaction(async tx=>{
   const stale=await tx.generationJob.updateMany({where:{id:job.id,leaseUntil:job.leaseUntil,status:'PROCESSING'},
    data:{status:'FAILED',leaseUntil:null,completedAt:new Date(),errorCode:'STALE_OR_EXPIRED',paperRevision:{increment:1}}});
   if(stale.count)await tx.teacherPaper.updateMany({where:{id:paper.id,teacherId,revision:paperRevision,status:'PROCESSING'},
    data:{status:'DRAFT',revision:{increment:1}}});
  });
  return true;
 }
 const config=job.requestConfig as {useAI?:boolean;provider?:string;start:number;end:number;answers:string};
 const usage={calls:0,tokens:0,elapsedMs:0};
 const started=Date.now();
 let groups:{label:string;text:string}[][]=[];
 let rows:Row[]=[],issues:string[]=[];
 const solutions=new Map<Row,{index:number;solution:string}>();
 try{
  const d=await db.uploadedDocument.findFirstOrThrow({where:live(teacherId,documentId!)});
  const result=JSON.parse((await decode(d.storageKey,'extract',String(config.start),String(config.end),config.answers,paper.subject)).toString());
  rows=result.questions;
  if(paper.subject==='reading')groups=result.groups??[result.passages??[]];
  issues=result.issues;
  if(rows.length>150)throw Error();
 }catch{
  rows=[];
  issues=['Pages '+config.start+'–'+config.end+' unavailable. Check the original, decoder and range.'];
 }
 const hasMaterial=groups.some(parts=>parts.length);
 if(hasMaterial)issues.push('Check each passage and its linked questions. Remove instructions, annotations and answers.');
 // Only question stems and choices are covered by the existing solver consent.
 if(hasMaterial&&config.useAI)issues.push('Check reading answers manually. Shared source pages are excluded from AI requests.');
 const useAI=config.useAI===true&&!hasMaterial; // Absent consent also disables AI on older queued jobs.
 for(let i=0;useAI&&i<rows.length&&Date.now()-started<165000;i+=10){
  const batch=rows.slice(i,i+10);
  if(!await db.generationJob.count({where:{id:job.id,status:'PROCESSING',leaseUntil:job.leaseUntil}}))return true;
  try{
   const ask=provider??createProvider(config.provider,job.model);
   const {answers}=format.solve.parse(await ask('solve',{subject:paper.subject,passage:'',
    questions:batch.map(({text,options})=>({text,options}))},usage));
   if(answers.length===batch.length)answers.forEach((a,j)=>{
    if(a.appropriate&&a.solution.trim()&&a.matches.length===batch[j].options.length&&a.matches.filter(Boolean).length===1)
     solutions.set(batch[j],{index:a.matches.indexOf(true),solution:a.solution});
   });
  }catch{
   issues.push('AI assistance unavailable. Check answers and add any missing explanations manually.');
   break;
  }
 }
 await db.$transaction(async tx=>{
  const locked=await tx.generationJob.updateMany({where:{id:job.id,status:'PROCESSING',paperRevision,
   leaseUntil:{equals:job.leaseUntil,gt:new Date()}},data:{leaseUntil:null}});
  if(!locked.count)return;
  await tx.teacherPaper.update({where:{id:paper.id,teacherId,revision:paperRevision,status:'PROCESSING'},
   data:{status:'DRAFT',revision:{increment:1}}});
  if(rows.length<job.generatedCount){
   await tx.generationJob.update({where:{id:job.id},data:{paperRevision:{increment:1},status:'PARTIALLY_COMPLETED',
    errorCode:'RETRY_INCOMPLETE',completedAt:new Date(),usage:{...usage,issues,checked:false}}});
   return;
  }
  // Retry is possible only on the untouched draft. Replace its links in one transaction.
  await tx.teacherPaperItem.deleteMany({where:{paperId:paper.id,teacherId}});
  // No question can have been reviewed, edited or assigned at this revision.
  const prefix='pdf:'+job.id+':';
  await tx.question.deleteMany({where:{ownerId:teacherId,sourceDocumentId:documentId,legacyId:{startsWith:prefix},reviewState:'PENDING_REVIEW'}});
  const materials=new Map<number,{id:string;text:string;count:number}>();
  for(const [index,passages] of groups.entries()){
   if(!passages.length||!rows.some(row=>row.passageIndex===index))continue;
   const text=passages.map(part=>part.text).join('\n\n');
   const id=randomUUID();
   await tx.readingGroup.create({data:{id,ownerId:teacherId,title:'Reading passage',
    kind:'pdf',passages,contentHash:hash(text)}});
   materials.set(index,{id,text,count:0});
  }
  for(const [ordinal,row] of rows.entries()){
   const {number,section,page,keys,boxes,text,options}=row;
   const material=materials.get(row.passageIndex);
   const passage=material?.text??'';
   const ai=solutions.get(row);
   const key=keys[0]?.[1];
   const conflict=keys.length>1||key!==undefined&&(key>=options.length||ai&&ai.index!==key);
   if(conflict||(useAI&&!ai))issues.push('p.'+page+' '+section+' Q'+number+(conflict?' conflicting answers':' needs independent verification'));
   const correctIndex=conflict?null:key??ai?.index??null;
   const explanation=ai?.solution??'';
   const q=await tx.question.create({data:{legacyId:prefix+ordinal,ownerId:teacherId,visibility:'PRIVATE',
    sourceType:'PDF',sourceDocumentId:documentId,subject:paper.subject,skill:paper.subject,text,options,
    correctIndex:correctIndex??-1,explanation,reviewState:'PENDING_REVIEW',
    answerSource:correctIndex===null?null:key!==undefined?'PDF_EXTRACTED':'AI_GENERATED',
    validationResult:{page,section,number,keys,boxes,suggestion:ai?.index??null},
    readingGroupId:material?.id,readingOrdinal:material?material.count++:null,
    contentHash:fingerprint(paper.subject,passage,{text,options,correctIndex,explanation})}});
   await tx.teacherPaperItem.create({data:{teacherId,paperId:paper.id,ordinal,questionId:q.id,
    sourcePage:page,sourceQuestionNumber:String(number)}});
  }
  usage.elapsedMs=Date.now()-started;
  await tx.generationJob.update({where:{id:job.id},data:{paperRevision:{increment:1},generatedCount:rows.length,
   progress:100,completedAt:new Date(),usage:{...usage,issues,checked:false},
   status:!rows.length?'FAILED':issues.length?'PARTIALLY_COMPLETED':'COMPLETED'}});
 },{timeout:30000});
 return true;
}
