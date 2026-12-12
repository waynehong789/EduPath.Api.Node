import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import {z} from 'zod';
import type {Prisma} from '@prisma/client';
import {db} from './db.js';
import {toAttempt,type Snap} from './attempt-review.js';
import {auth} from './auth.js';
import {familyRoutes} from './family.js';
import {classroomRoutes} from './classrooms.js';
import {writingRoutes} from './writing.js';
import {assignmentRoutes} from './assignments.js';
import {paperRoutes} from './papers.js';
import {assessmentCatalog,assessmentPaper,assessmentSchema} from './assessment-bank.js';
import type {Request,Response,NextFunction} from 'express';

const app=express();app.disable('x-powered-by');app.use(helmet());
const origin=process.env.FRONTEND_ORIGIN||'http://localhost:5173';
app.use(cors({origin:origin.split(',').map(s=>s.trim())}));app.use(express.json({limit:'100kb'}));
app.get('/api/health',(_req,res)=>res.json({status:'ok'}));
app.use('/api',auth);
app.use('/api/family',familyRoutes);
app.use('/api/classrooms',classroomRoutes);
app.use('/api/writing',writingRoutes);
app.use('/api/assignments',assignmentRoutes);
app.use('/api/teacher/papers',paperRoutes);
app.get('/api/me',(req,res)=>res.json({user:req.actor}));
const asyncRoute=(fn:(req:Request,res:Response)=>Promise<unknown>)=>(req:Request,res:Response,next:NextFunction)=>Promise.resolve(fn(req,res)).catch(next);
const displayNameSchema=z.string().trim().min(1).max(80);
const registrationSchema=z.strictObject({
 role:z.enum(['STUDENT','TEACHER','PARENT']),
 displayName:displayNameSchema
});
app.post('/api/me/register',asyncRoute(async(req,res)=>{
 const parsed=registrationSchema.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({error:'Choose a valid account role and enter a display name (1–80 characters).'});

 const userId=req.actor!.id;
 await db.user.updateMany({where:{id:userId,role:null},data:parsed.data});
 const user=await db.user.findUniqueOrThrow({where:{id:userId}});
 // Repeating the same registration is safe. A concurrent request cannot replace the saved profile.
 if(user.role!==parsed.data.role||user.displayName!==parsed.data.displayName){
  return res.status(409).json({error:'This account has already been registered.'});
 }
 return res.json({user:{id:user.id,displayName:user.displayName,role:user.role,authSubject:user.authSubject}});
}));

const profileSchema=z.strictObject({displayName:displayNameSchema});
app.patch('/api/me/profile',asyncRoute(async(req,res)=>{
 const actor=req.actor!;
 if(actor.role===null)return res.status(403).json({error:'Complete your account registration first.'});
 const parsed=profileSchema.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({error:'Enter a name of 1–80 characters.'});
 const user=await db.user.update({
  where:{id:actor.id},
  data:parsed.data,
  select:{id:true,displayName:true,role:true}
 });
 return res.json({user});
}));

app.use(['/api/tests','/api/attempts','/api/me/results'],(req,res,next)=>{
 const role=req.actor!.role;
 if(role===null)return res.status(403).json({error:'Complete your account registration first.'});
 if(role==='TEACHER'||role==='PARENT'){
  return res.status(403).json({error:'This feature requires a student account.'});
 }
 next();
});

const answerSchema=z.object({questionId:z.string().min(1),selectedIndex:z.number().int().min(0).nullable()});
async function ownedAttempt(id:string,userId:string,client:Prisma.TransactionClient=db){
 return client.attempt.findFirst({where:{id,userId},include:{items:{orderBy:{ordinal:'asc'}}}});
}
async function lockOwnedAttempt(tx:Prisma.TransactionClient,id:string,userId:string){
 await tx.$queryRaw`SELECT "id" FROM "Attempt" WHERE "id" = ${id} AND "userId" = ${userId} FOR UPDATE`;
 return ownedAttempt(id,userId,tx);
}
app.get('/api/tests',asyncRoute(async(_req,res)=>res.json(await assessmentCatalog())));
app.post('/api/attempts',asyncRoute(async(req,res)=>{
 const parsed=assessmentSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Invalid subject or mode'});
 const {mode,subject}=parsed.data;
 if(subject!=='math'&&mode!=='DAILY')return res.status(400).json({error:'Only practice is available for this subject'});
 const now=new Date();
 const active=await db.attempt.findFirst({where:{userId:req.actor!.id,mode,subject,assignmentRecipientId:null,status:'IN_PROGRESS',deadlineAt:{gt:now}},include:{items:{orderBy:{ordinal:'asc'}}},orderBy:{startedAt:'desc'}});
 if(active)return res.status(200).json(toAttempt(active));
 const paper=await assessmentPaper(subject,mode);
 if(!paper)return res.status(503).json({error:'Question bank incomplete. Run the seed script.'});
 const attempt=await db.attempt.create({data:{userId:req.actor!.id,subject,mode,total:paper.questions.length,deadlineAt:new Date(now.getTime()+paper.minutes*60000),items:{create:paper.questions.map((snapshot,ordinal)=>({questionId:snapshot.questionId,ordinal,snapshot}))}},include:{items:{orderBy:{ordinal:'asc'}}}});
 return res.status(201).json(toAttempt(attempt));
}));
app.get('/api/attempts/:id',asyncRoute(async(req,res)=>{
 const a=await ownedAttempt(req.params.id,req.actor!.id);if(!a)return res.status(404).json({error:'Attempt not found'});
 if(a.status==='IN_PROGRESS'&&a.deadlineAt<=new Date())return res.json(toAttempt(await finalize(a.id,req.actor!.id,'EXPIRED'),true));
 res.json(toAttempt(a,a.status!=='IN_PROGRESS'));
}));
app.patch('/api/attempts/:id/answers',asyncRoute(async(req,res)=>{
 const parsed=answerSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Invalid answer'});
 const {questionId,selectedIndex}=parsed.data;
 const result=await db.$transaction(async tx=>{
  const a=await lockOwnedAttempt(tx,req.params.id,req.actor!.id);
  if(!a)return {status:404, error:'Attempt not found'};
  if(a.status!=='IN_PROGRESS'||a.deadlineAt<=new Date())return {status:409, error:'Attempt ended. Refresh to review.'};
  const item=a.items.find(i=>i.questionId===questionId);
  if(!item)return {status:400, error:'Question not in attempt'};
  if(selectedIndex!==null&&selectedIndex>=(item.snapshot as Snap).options.length)return {status:400, error:'Invalid answer option'};
  await tx.attemptItem.update({where:{id:item.id},data:{selectedIndex,answeredAt:selectedIndex===null?null:new Date()}});
  return null;
 });
 if(result)return res.status(result.status).json({error:result.error});
 return res.json({ok:true,questionId,selectedIndex});
}));
async function finalize(id:string,userId:string,status:'SUBMITTED'|'EXPIRED'){
 return db.$transaction(async tx=>{
  const a=await lockOwnedAttempt(tx,id,userId);
  if(!a)throw Object.assign(new Error('Attempt not found'),{httpStatus:404});
  if(a.status!=='IN_PROGRESS')return a;
  const submittedAt=new Date();
  const finalStatus=a.deadlineAt<=submittedAt?'EXPIRED':status;
  const score=a.items.filter(i=>i.selectedIndex!==null&&i.selectedIndex===(i.snapshot as Snap).correctIndex).length;
  const answered=a.items.filter(i=>i.selectedIndex!==null).length;
  for(const item of a.items)await tx.attemptItem.update({where:{id:item.id},data:{isCorrect:item.selectedIndex!==null&&item.selectedIndex===(item.snapshot as Snap).correctIndex}});
  return tx.attempt.update({where:{id},data:{status:finalStatus,submittedAt,score,answered},include:{items:{orderBy:{ordinal:'asc'}}}});
 });
}
app.post('/api/attempts/:id/submit',asyncRoute(async(req,res)=>{
 const a=await ownedAttempt(req.params.id,req.actor!.id);if(!a)return res.status(404).json({error:'Attempt not found'});
 const status=a.deadlineAt<=new Date()?'EXPIRED':'SUBMITTED';
 res.json(toAttempt(await finalize(a.id,req.actor!.id,status),true));
}));
app.get('/api/me/results',asyncRoute(async(req,res)=>{
 const attempts=await db.attempt.findMany({where:{userId:req.actor!.id,status:{in:['SUBMITTED','EXPIRED']}},orderBy:{submittedAt:'desc'},take:100,select:{id:true,subject:true,mode:true,status:true,score:true,answered:true,total:true,startedAt:true,submittedAt:true,deadlineAt:true}});
 res.json({results:attempts});
}));
app.use((err:unknown,_req:Request,res:Response,_next:NextFunction)=>{
 console.error(err);const code=typeof err==='object'&&err!==null&&'httpStatus'in err?Number((err as any).httpStatus):500;
 res.status(code).json({error:code===500?'Server error':String((err as Error).message)});
});
const port=Number(process.env.PORT||4000);
app.listen(port,'0.0.0.0',()=>console.log(`EduPath API on ${port}; development auth=${process.env.DEV_AUTH_ENABLED==='true'}`));
