import {publicReading,snapshotOf} from './attempt-review.js';
import {figures,checkFiles} from './figures.js';
import {Router,type RequestHandler,type Request,type Response} from 'express';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PaperStatus,PaperSource,type Prisma} from '@prisma/client';
import {db} from './db.js';

const subject=z.enum(['math','thinking','reading']);
const meta=z.strictObject({
 title:z.string().trim().min(1).max(100),subject,
 durationMinutes:z.number().int().min(1).max(600).nullable(),
 yearLevel:z.number().int().min(1).max(12).nullable()
});
const version=z.strictObject({revision:z.number().int().positive()});
const draftQuestion=z.strictObject({
 passageIndex:z.number().int().nonnegative().optional(),
 id:z.string().min(1).optional(),text:z.string().trim(),
 options:z.array(z.string().trim()),
 correctIndex:z.number().int().nonnegative().nullable(),explanation:z.string().trim().default('')
});
const question=draftQuestion.extend({
 text:z.string().trim().min(1),
 options:z.array(z.string().trim().min(1)).min(2).max(8)
  .refine(xs=>new Set(xs.map(x=>x.toLowerCase())).size===xs.length)
}).refine(q=>q.correctIndex===null||q.correctIndex<q.options.length);
const draft=meta.extend({...version.shape,passage:z.string().trim(),passages:z.array(z.string().trim()).min(1).optional(),
 questions:z.array(draftQuestion),removedIds:z.array(z.string())});
const query=z.strictObject({
 page:z.coerce.number().int().min(1).max(100000).default(1),
 subject:subject.optional(),status:z.nativeEnum(PaperStatus).optional(),
 sourceType:z.nativeEnum(PaperSource).optional(),title:z.string().trim().max(100).optional()
});
const select={id:true,title:true,subject:true,status:true,sourceType:true,revision:true,
 yearLevel:true,durationMinutes:true} as const;
const include={jobs:{orderBy:{createdAt:'desc'},take:1,select:{id:true,documentId:true,usage:true,requestConfig:true,status:true}},items:{orderBy:{ordinal:'asc'},include:{question:{include:{
 readingGroup:true,reviews:{orderBy:{createdAt:'desc'},take:1},assets:true
}}}}} as const;
type Paper=Prisma.TeacherPaperGetPayload<{include:typeof include}>;
type Q=Paper['items'][number]['question'];
type Input=z.infer<typeof question>;
export const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(httpStatus:number,message:string):never{
 throw Object.assign(new Error(message),{httpStatus});
}
function parse<T extends z.ZodType>(schema:T,value:unknown):z.output<T>{
 const parsed=schema.safeParse(value);
 if(!parsed.success)fail(400,'Check the required fields, distinct options and answer index.');
 return parsed.data;
}
function passageOf(q?:Q){
 const passages=q?.readingGroup?.passages as {text:string}[]|undefined;
 return passages?.map(x=>x.text).join('\n\n')??'';
}
function input(q:Q):Input{
 // The existing non-null integer column uses -1 only for incomplete private drafts.
 return {id:q.id,text:q.text,options:q.options as string[],correctIndex:q.correctIndex===-1?null:q.correctIndex,explanation:q.explanation};
}
export function fingerprint(course:string,passage:string,q:Input){
 return hash([course,passage,q.text,q.options,q.correctIndex,q.explanation]);
}
function validFigures(q:Q,data:Input){
 try{
  const refs=figures([passageOf(q),data.text,...data.options]);
  return refs.length===q.assets.length&&refs.every(({id,altText},ordinal)=>q.assets.some(a=>
   a.ordinal===ordinal&&a.kind==='STUDENT_PNG'&&!a.documentId&&a.storageKey===q.id+'/'+id+'/'+ordinal&&a.altText===altText));
 }catch{return false}
}
function complete(p:Paper,q:Q){
 const data=input(q);
 return q.ownerId===p.teacherId && q.visibility==='PRIVATE' && q.subject===p.subject &&
  q.questionType==='MULTIPLE_CHOICE' && validFigures(q,data) &&
  (p.subject!=='reading'||Boolean(passageOf(q).trim())) &&
  question.safeParse(data).success && data.correctIndex!==null &&
  q.contentHash===fingerprint(p.subject,passageOf(q),data);
}
function approved(p:Paper,q:Q){
 const log=q.reviews[0];
 return complete(p,q)&&q.reviewState==='APPROVED'&&log?.decision==='APPROVED'&&
  log.reviewerId===p.teacherId&&log.revision===q.revision&&log.contentHash===q.contentHash;
}
async function checkPaperFiles(p:Paper){
 const ids=p.items.flatMap(({question})=>question.assets.map(a=>a.storageKey.split('/')[1]));
 if(ids.length)await checkFiles(p.teacherId,ids);
}
export async function approvedPaper(tx:Prisma.TransactionClient,teacherId:string,id:string,revision:number){
 // Serialise with edits, reordering and archiving before reading the items.
 await tx.$queryRaw`SELECT id FROM "TeacherPaper" WHERE id=${id} AND "teacherId"=${teacherId} FOR SHARE`;
 const paper=await tx.teacherPaper.findFirst({where:{id,teacherId},include});
 if(!paper)fail(404,'Paper not found.');
 if(paper.status!=='READY'||paper.revision!==revision||!paper.approvedAt||
    (paper.sourceType==='PDF'&&!pdfInfo(paper)?.checked)||
    !paper.items.length||!paper.items.every(i=>approved(paper,i.question))){
  fail(409,'Paper changed or needs review. Refresh and select an approved version.');
 }
 await checkPaperFiles(paper);
 return paper;
}

function pdfInfo(p:Paper){
 const j=p.jobs[0];
 if(p.sourceType!=='PDF'||!j)return;
 const data=j.usage as {checked:boolean;issues:string[]}|null;
 const range=j.requestConfig as {start:number;end:number;useAI?:boolean;answers?:string};
 return {documentId:j.documentId,useAI:range.useAI,answers:range.answers,start:range.start,end:range.end,checked:data?.checked??false,
  issues:data?.issues??[],available:['COMPLETED','PARTIALLY_COMPLETED'].includes(j.status)};
}
function readingLayout(p:Paper){
 const groups=new Map<string|null,number>();
 const texts:string[]=[];
 const indices=p.items.map(({question:q})=>{
  if(!groups.has(q.readingGroupId)){
   groups.set(q.readingGroupId,texts.length);
   texts.push(passageOf(q));
  }
  return groups.get(q.readingGroupId)!;
 });
 return {texts,indices};
}
function view(p:Paper,preview=false){
 const {texts,indices}=readingLayout(p);
 const multi=p.subject==='reading'&&texts.length>1;
 const {id,title,subject,status,sourceType,revision,yearLevel,durationMinutes}=p;
 return {...(preview?{contentVersion:2,readingGroup:!multi&&p.items.length?
   publicReading(snapshotOf(p.items[0].question).readingGroup):undefined}:{}),id,title,subject,status,sourceType,revision,yearLevel,durationMinutes,pdf:preview?undefined:pdfInfo(p),jobId:preview?undefined:p.jobs[0]?.id,
  passage:texts[0]??'',...(!preview&&multi?{passages:texts}:{}),
  questions:p.items.map(({question:q},i)=>preview?
   {...(q.assets.length?{questionId:q.id}:{}),text:q.text,options:q.options,
    ...(multi?{readingGroup:publicReading(snapshotOf(q).readingGroup)}:{})}:
   {...input(q),...(multi?{passageIndex:indices[i]}:{}),
    ...(q.sourceDocumentId?{pdf:q.validationResult,answerSource:q.answerSource}:{}),approved:approved(p,q)})};
}
async function replaceItems(tx:Prisma.TransactionClient,p:Paper,targetId:string,data:z.infer<typeof draft>){
 const old=new Map(p.items.map(i=>[i.questionId,i]));
 const ids=[...data.questions.flatMap(q=>q.id?[q.id]:[]),...data.removedIds];
 if(ids.length!==old.size||new Set(ids).size!==ids.length||ids.some(id=>!old.has(id)))
  fail(400,'Include every original question exactly once, including removals.');
 const copy=targetId!==p.id;
 const reading=data.subject==='reading';
 if(reading&&!data.passages&&readingLayout(p).texts.length>1)
  fail(409,'Reload this paper to edit its reading groups.');
 const texts=reading?(data.passages??[data.passage]):[''];
 const linked=new Set(data.questions.map(q=>q.passageIndex??0));
 if(reading&&(data.questions.some(q=>(q.passageIndex??0)>=texts.length||
    (texts.length>1&&q.passageIndex===undefined))||
    texts.some((text,i)=>!linked.has(i)&&(texts.length>1||!!text))))
  fail(400,'Link each question to a passage and remove unused passages.');
 const groups=new Map<number,string>();
 const used=new Set<string>();
 for(const [index,text] of texts.entries()){
  if(!text)continue;
  const match=!copy&&p.items.find(({question:q})=>q.readingGroupId&&!used.has(q.readingGroupId)&&passageOf(q)===text);
  const id=match&&match.question.readingGroupId||randomUUID();
  if(!match)await tx.readingGroup.create({data:{id,ownerId:p.teacherId,title:'Reading passage',
   kind:'manual',passages:[{label:'',text}],contentHash:hash(text)}});
  groups.set(index,id);
  used.add(id);
 }
 // Replace links atomically. Prior questions and their review evidence stay immutable.
 if(!copy)await tx.teacherPaperItem.deleteMany({where:{paperId:p.id,teacherId:p.teacherId}});
 for(const [ordinal,item] of data.questions.entries()){
  const link=item.id?old.get(item.id):undefined;
  const previous=link?.question;
  const index=reading?item.passageIndex??0:0;
  const passage=texts[index];
  const groupId=groups.get(index)??null;
  const contentHash=fingerprint(data.subject,passage,item);
  // Unedited OCR fragments must not prevent saving a different question.
  if(!(previous?.sourceDocumentId&&previous.contentHash===contentHash)&&!question.safeParse(item).success)
   fail(400,'Question '+(ordinal+1)+' needs text, 2–8 distinct options and a valid answer selection.');
  let questionId=previous?.id;
  if(copy||!previous||previous.contentHash!==contentHash||previous.readingGroupId!==groupId){
   const refs=figures([passage,item.text,...item.options]);
   await checkFiles(p.teacherId,refs.map(r=>r.id));
   const created=await tx.question.create({data:{
    legacyId:'private:'+randomUUID(),ownerId:p.teacherId,visibility:'PRIVATE',sourceType:previous?.sourceDocumentId?'PDF':'MANUAL',
    sourceDocumentId:previous?.sourceDocumentId,validationResult:previous?.sourceDocumentId?previous.validationResult as Prisma.InputJsonValue:undefined,
    subject:data.subject,text:item.text,options:item.options,correctIndex:item.correctIndex??-1,
    explanation:item.explanation,skill:data.subject,contentHash,reviewState:'PENDING_REVIEW',
    revision:copy?1:(previous?.revision??0)+1,readingGroupId:groupId,
    answerSource:item.correctIndex===null?null:previous?.sourceDocumentId&&previous.correctIndex===item.correctIndex&&JSON.stringify(previous.options)===JSON.stringify(item.options)?previous.answerSource:'TEACHER_PROVIDED'
   }});
   questionId=created.id;
   if(refs.length)await tx.questionAsset.createMany({data:refs.map(({id,altText},ordinal)=>({
    teacherId:p.teacherId,questionId:created.id,ordinal,altText,kind:'STUDENT_PNG',storageKey:created.id+'/'+id+'/'+ordinal
   }))});
  }
  await tx.teacherPaperItem.create({data:{paperId:targetId,teacherId:p.teacherId,questionId:questionId!,ordinal,
   sourcePage:link?.sourcePage,sourceQuestionNumber:link?.sourceQuestionNumber}});
 }
}

function route(fn:(req:Request,res:Response)=>Promise<void>):RequestHandler{
 return (req,res,next)=>fn(req,res).catch(next);
}

export const paperRoutes=Router();
paperRoutes.use((req,res,next)=>{
 res.set('Cache-Control','no-store');
 if(req.actor?.role!=='TEACHER')return res.status(403).json({error:'Teachers only.'});
 next();
});
const libraryFields={...select,_count:{select:{items:true,assignments:true,
 jobs:{where:{status:{in:['QUEUED','PROCESSING','VALIDATING']}}}
}}} satisfies Prisma.TeacherPaperSelect;
function deletionBlock(p:Prisma.TeacherPaperGetPayload<{select:typeof libraryFields}>){
 if(p._count.assignments)return 'Assigned papers are kept for student history.';
 if(p.status==='PROCESSING'||p._count.jobs)return 'Cancel the active job before deleting this paper.';
 if(p.sourceType==='SYSTEM')return 'System papers cannot be deleted.';
 return null;
}
paperRoutes.get('/',route(async(req,res)=>{
 const {page,title,...filters}=parse(query,req.query);
 const where={...filters,teacherId:req.actor!.id,title:{contains:title,mode:'insensitive' as const}};
 const [papers,total]=await db.$transaction([
  db.teacherPaper.findMany({where,select:libraryFields,
   orderBy:[{updatedAt:'desc'},{id:'asc'}],skip:(page-1)*10,take:10}),
  db.teacherPaper.count({where})
 ]);
 res.json({papers:papers.map(p=>({...p,_count:{items:p._count.items},deleteBlocked:deletionBlock(p)})),total});
}));
paperRoutes.delete('/:id',route(async(req,res)=>{
 const teacherId=req.actor!.id,id=String(req.params.id);
 const {revision}=parse(version,req.body);
 await db.$transaction(async tx=>{
  // Match the retry/cancel lock order, then exclude concurrent edits and assignments.
  await tx.$queryRaw`SELECT id FROM "GenerationJob" WHERE "paperId"=${id} AND "teacherId"=${teacherId} ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "TeacherPaper" WHERE id=${id} AND "teacherId"=${teacherId} FOR UPDATE`;
  const paper=await tx.teacherPaper.findFirst({where:{teacherId,id},select:libraryFields});
  if(!paper)fail(404,'Paper not found.');
  if(paper.revision!==revision)fail(409,'This paper changed. Review the latest version before deleting it.');
  const reason=deletionBlock(paper);
  if(reason)fail(409,reason);
  await tx.generationJob.deleteMany({where:{paperId:id,teacherId}});
  // Item links cascade. Bank questions, review evidence and shared originals remain.
  await tx.teacherPaper.delete({where:{id,teacherId,revision}});
 });
 res.json({deleted:true});
}));
paperRoutes.post('/',route(async(req,res)=>{
 const data=parse(meta,req.body);
 const p=await db.teacherPaper.create({data:{...data,teacherId:req.actor!.id},include});
 res.status(201).json(view(p));
}));
paperRoutes.get(['/:id','/:id/preview'],route(async(req,res)=>{
 const p=await db.teacherPaper.findFirst({where:{id:req.params.id,teacherId:req.actor!.id},include});
 if(!p)fail(404,'Paper not found.');
 res.json(view(p,/\/preview\/?$/i.test(req.path)));
}));

type Action='confirm-source'|'save'|'duplicate'|'archive'|'review'|'approve';
function mutate(action:Action){
 return route(async(req,res)=>{
  const teacherId=req.actor!.id;
  const id=String(req.params.id);
  const edit=action==='save'?parse(draft,req.body):null;
  const {revision}=edit??parse(version,req.body);
  const result=await db.$transaction(async tx=>{
   const where={teacherId,id};
   const p=await tx.teacherPaper.findFirst({where,include});
   if(!p)fail(404,'Paper not found.');
   if(!['MANUAL','AI','PDF'].includes(p.sourceType)||p.status==='PROCESSING'||(p.status==='ARCHIVED'&&action!=='duplicate'))
    fail(409,'This paper is read-only.');
   if(p.revision!==revision)fail(409,'Newer version available. Your edits are still here. Reopen the paper to reload.');
   const pdf=pdfInfo(p);
   if(p.sourceType==='PDF'&&['duplicate','approve'].includes(action)&&!pdf?.checked)
    fail(409,'Compare every page and resolve missing content and answer conflicts first.');
   if(action==='confirm-source'){
    if(!pdf?.available||pdf.checked||!p.items.length||p.items.some(i=>!complete(p,i.question)))
     fail(409,'Complete the questions, select all answers and check any reading material first.');
    const j=p.jobs[0];
    await tx.generationJob.update({where:{id:j.id},data:{usage:{...j.usage as object,checked:true,checkedAt:new Date().toISOString(),teacherId}}});
   }
   if(action==='duplicate'){
    const {subject,yearLevel,durationMinutes}=p;
    const title=('Copy of '+p.title).slice(0,100);
    const {texts,indices}=readingLayout(p);
    const data=parse(draft,{subject,yearLevel,durationMinutes,title,revision,removedIds:[],
     passage:texts[0]??'',passages:texts.length?texts:undefined,questions:p.items.map((i,n)=>({...input(i.question),passageIndex:indices[n]}))});
    const copy=await tx.teacherPaper.create({data:{teacherId,title,subject,yearLevel,durationMinutes}});
    await replaceItems(tx,p,copy.id,data);
    return tx.teacherPaper.findUniqueOrThrow({where:{id:copy.id},include});
   }
   const update:Prisma.TeacherPaperUpdateManyMutationInput={revision:{increment:1},approvedAt:null};
   if(edit){
    if(edit.subject==='reading'&&edit.passage&&!edit.questions.length)
     fail(400,'Add a question to save this passage, or clear the passage.');
    Object.assign(update,meta.strip().parse(edit),{status:'DRAFT'});
   }
   if(action==='archive')Object.assign(update,{status:'ARCHIVED',archivedAt:new Date()});
   if(action==='review')update.status='IN_REVIEW';
   if(action==='approve'){
    if(!p.items.length||!p.items.every(i=>approved(p,i.question)))fail(400,'Review every question first.');
    await checkPaperFiles(p);
    update.status='READY';
    update.approvedAt=new Date();
   }
   const locked=await tx.teacherPaper.updateMany({where:{...where,revision},data:update});
   if(!locked.count)fail(409,'Paper changed. Reopen it before saving.');
   if(edit)await replaceItems(tx,p,id,edit);
   if(action==='review'){
    const q=p.items.find(i=>i.questionId===req.params.questionId)?.question;
    if(!q||!complete(p,q)||approved(p,q))fail(400,'Check this question, its options, answer and any reading material before approval.');
    await tx.questionReviewLog.create({data:{questionId:q.id,reviewerId:teacherId,
     revision:q.revision,contentHash:q.contentHash,decision:'APPROVED'}});
    await tx.question.update({where:{id:q.id,ownerId:teacherId},data:{reviewState:'APPROVED'}});
   }
   return tx.teacherPaper.findUniqueOrThrow({where:{id},include});
  },{timeout:15000});
  res.json(view(result));
 });
}
paperRoutes.post('/:id/confirm-source',mutate('confirm-source'));
paperRoutes.patch('/:id',mutate('save'));
paperRoutes.post('/:id/duplicate',mutate('duplicate'));
paperRoutes.post('/:id/archive',mutate('archive'));
paperRoutes.post('/:id/questions/:questionId/approve',mutate('review'));
paperRoutes.post('/:id/approve',mutate('approve'));
