import {Router, type Request, type Response, type NextFunction} from 'express';
import {z} from 'zod';
import {db} from './db.js';
import {assessmentCatalog, assessmentPaper, assessmentSchema} from './assessment-bank.js';
import {createHash} from 'node:crypto';
import {finalize} from './attempt-state.js';
import {approvedPaper} from './papers.js';
import {toAttempt, snapshotOf, type Snap} from './attempt-review.js';

export const assignmentRoutes = Router();
const route = (handler: (req: Request, res: Response) => Promise<unknown>) =>
 (req: Request, res: Response, next: NextFunction) => handler(req, res).catch(next);
const createSchema = z.strictObject({
 ...assessmentSchema.shape,
 title: z.string().trim().min(1).max(100),
 dueAt: z.iso.datetime({offset: true}),
 memberIds: z.array(z.string().min(1)).min(1).optional()
});
const customSchema=createSchema.omit({subject:true,mode:true}).extend({
 sourceType:z.literal('TEACHER_PAPER'),paperId:z.string().min(1),
 revision:z.number().int().positive(),durationMinutes:z.number().int().min(1).max(600),
 requestKey:z.string().uuid()
});

async function assignCustom(teacherId:string,classroomId:string,input:z.infer<typeof customSchema>){
 const {paperId,revision,requestKey,title,durationMinutes}=input;
 const dueAt=new Date(input.dueAt);
 const selected=input.memberIds?[...new Set(input.memberIds)].sort():undefined;
 const requestHash=createHash('sha256').update(JSON.stringify([
  classroomId,paperId,revision,title,dueAt,durationMinutes,selected
 ])).digest('hex');
 return db.$transaction(async tx=>{
  // A retry waits for the original commit, then returns its receipt even if the paper has since changed.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${teacherId+':'+requestKey},0))`;
  const prior=await tx.assignment.findUnique({
   where:{paperOwnerId_requestKey:{paperOwnerId:teacherId,requestKey}},select:{id:true,requestHash:true,deletedAt:true}
  });
  if(prior?.deletedAt)return {status:409,body:{error:'This assignment was deleted. Create a new assignment.'}};
  if(prior)return prior.requestHash===requestHash
   ?{status:200,body:{assignment:{id:prior.id}}}
   :{status:409,body:{error:'Request key already used for a different assignment.'}};
  const room=await tx.classroom.findFirst({where:{id:classroomId,teacherId},select:{id:true}});
  if(!room)return {status:404,body:{error:'Classroom not found.'}};
  const p=await approvedPaper(tx,teacherId,paperId,revision);
  const members=await tx.$queryRaw<{id:string}[]>`
   SELECT id FROM "ClassroomStudent" WHERE "classroomId"=${classroomId}
    AND "approvedAt" IS NOT NULL ORDER BY id FOR SHARE`;
  const chosen=selected?members.filter(m=>selected.includes(m.id)):members;
  if(!chosen.length||(selected&&selected.length!==chosen.length))
   return {status:400,body:{error:'Choose approved students from this classroom.'}};
  if(dueAt<=new Date())return {status:400,body:{error:'Choose a deadline in the future.'}};
  const assignment=await tx.assignment.create({select:{id:true},data:{
   classroomId,title,dueAt,minutes:durationMinutes,subject:p.subject,mode:'CUSTOM',
   teacherPaperId:p.id,teacherPaperRevision:p.revision,paperOwnerId:teacherId,requestKey,requestHash,
   paper:p.items.map(({question,marks,ordinal})=>({...snapshotOf(question),marks,ordinal,
    revision:question.revision,materialHash:question.readingGroup?.contentHash??null})),
   recipients:{create:chosen.map(m=>({membershipId:m.id}))}
  }});
  return {status:201,body:{assignment}};
 });
}

const attemptFields = {id: true, status: true, deadlineAt: true, score: true, total: true} as const;
const assignmentFields = {id: true, title: true, subject: true, mode: true, dueAt: true, minutes:true, teacherPaperRevision:true} as const;
const approvedMembership = {approvedAt: {not: null}} as const;
const orderedItems = {items: {orderBy: {ordinal: 'asc' as const}}};

function progress(dueAt: Date, attempt: {status: string; deadlineAt: Date} | null, now: Date) {
 if (attempt?.status === 'SUBMITTED') return 'SUBMITTED';
 if (dueAt <= now || attempt?.status === 'EXPIRED' || (attempt && attempt.deadlineAt <= now)) return 'OVERDUE';
 return attempt ? 'IN_PROGRESS' : 'NOT_STARTED';
}

assignmentRoutes.use((req, res, next) => {
 res.set('Cache-Control', 'no-store');
 const role = req.actor!.role;
 if (role !== 'TEACHER' && role !== 'STUDENT') {
  return res.status(403).json({error: 'Assignments are available to teachers and students.'});
 }
 next();
});

assignmentRoutes.get('/usage', route(async(req,res)=>{
 const actor=req.actor!;
 if(actor.role!=='TEACHER')return res.status(403).json({error:'Teachers only.'});
 const range=z.object({from:z.string().datetime(),to:z.string().datetime()}).safeParse(req.query);
 if(!range.success)return res.status(400).json({error:'Invalid dates.'});
 const gte=new Date(range.data.from),lt=new Date(range.data.to);
 if(!(gte<lt))return res.status(400).json({error:'Invalid date order.'});
 const jobs=await db.generationJob.findMany({where:{teacherId:actor.id,createdAt:{gte,lt}},
  select:{generatedCount:true,usage:true}});
 const totals={jobs:jobs.length,questions:0,calls:0,tokens:0};
 for(const job of jobs){
  totals.questions+=job.generatedCount;
  const usage=job.usage as {calls?:number;tokens?:number}|null;
  totals.calls+=usage?.calls??0;
  totals.tokens+=usage?.tokens??0;
 }
 return res.json(totals);
}));

assignmentRoutes.delete('/:id',route(async(req,res)=>{
 const actor=req.actor!;
 if(actor.role!=='TEACHER')return res.status(403).json({error:'Only teachers can delete assignments.'});
 const id=req.params.id;
 const deleted=await db.$transaction(async tx=>{
  const changed=await tx.assignment.updateMany({
   where:{id,deletedAt:null,classroom:{teacherId:actor.id}},data:{deletedAt:new Date()}
  });
  if(!changed.count)return false;
  // Starts lock the assignment first. Wait for any save/submit already in flight
  // before the withdrawal becomes visible to the teacher.
  await tx.$queryRaw`SELECT a.id FROM "Attempt" a
   JOIN "AssignmentRecipient" r ON r.id=a."assignmentRecipientId"
   WHERE r."assignmentId"=${id} AND a.status='IN_PROGRESS' FOR UPDATE OF a`;
  return true;
 });
 if(!deleted)return res.status(404).json({error:'Assignment unavailable.'});
 return res.json({deleted:true});
}));

assignmentRoutes.get('/:id/report',route(async(req,res)=>{
 const actor=req.actor!;
 if(actor.role!=='TEACHER')return res.status(403).json({error:'Teachers only.'});
 const a=await db.assignment.findFirst({
  where:{id:req.params.id,deletedAt:null,classroom:{teacherId:actor.id}},
  select:{paper:true,dueAt:true,teacherPaperRevision:true,recipients:{
   where:{membership:{is:approvedMembership}},
   select:{id:true,membership:{select:{student:{select:{displayName:true}}}},
    attempt:{select:{...attemptFields,items:{select:{ordinal:true,questionId:true,selectedIndex:true,isCorrect:true}}}}}
  }}
 });
 if(!a)return res.status(404).json({error:'Assignment unavailable.'});
 const now=new Date();
 const paper=a.paper as unknown as Snap[];
 const total=paper.reduce((sum,q)=>sum+(q.marks??1),0);
 const questions=paper.map(q=>({skill:q.skill,received:0,correct:0,unanswered:0}));
 const counts={SUBMITTED:0,OVERDUE:0,NOT_STARTED:0,IN_PROGRESS:0};
 let scored=0,sum=0;
 const students=a.recipients.map(({id,membership,attempt})=>{
  const status=progress(a.dueAt,attempt,now);
  counts[status]++;
  let score=null;
  if(attempt?.status==='SUBMITTED'){
   if(attempt.total===total && total>0 && attempt.score!==null && attempt.score>=0 && attempt.score<=total){
    score=attempt.score;
    sum+=score;
    scored++;
   }
   for(const item of attempt.items){
    if(paper[item.ordinal]?.questionId!==item.questionId)continue;
    const row=questions[item.ordinal];
    row.received++;
    if(item.selectedIndex===null)row.unanswered++;
    else if(item.isCorrect)row.correct++;
   }
  }
  return {id,displayName:membership!.student.displayName,status,score};
 });
 const bySkill=new Map<string,typeof questions[number]>();
 for(const row of questions){
  const group=bySkill.get(row.skill)??{skill:row.skill,received:0,correct:0,unanswered:0};
  group.received+=row.received;
  group.correct+=row.correct;
  group.unanswered+=row.unanswered;
  bySkill.set(row.skill,group);
 }
 return res.json({revision:a.teacherPaperRevision,counts,students,questions,skills:[...bySkill.values()],total,scored,
  average:scored?sum/scored:null,completion:students.length?counts.SUBMITTED/students.length:null});
}));

assignmentRoutes.get('/:id/report/:recipient',route(async(req,res)=>{
 const actor=req.actor!;
 if(actor.role!=='TEACHER')return res.status(403).json({error:'Teachers only.'});
 const attempt=await db.attempt.findFirst({
  where:{status:'SUBMITTED',assignmentRecipient:{is:{
   id:req.params.recipient,assignmentId:req.params.id,membership:{is:approvedMembership},
   assignment:{deletedAt:null,classroom:{teacherId:actor.id}}
  }}},include:orderedItems
 });
 if(!attempt)return res.status(404).json({error:'Submission unavailable.'});
 return res.json(toAttempt(attempt,true));
}));

assignmentRoutes.get('/classrooms/:id', route(async (req, res) => {
 const actor = req.actor!;
 if (actor.role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can view classroom assignments.'});
 const classroom = await db.classroom.findFirst({
  where: {id: req.params.id, teacherId: actor.id},
  select: {assignments: {where:{deletedAt:null},orderBy: {createdAt: 'desc'}, select: {
   ...assignmentFields,
   recipients: {where: {membership: {is: approvedMembership}}, select: {
    attempt: {select: {status:true}}
   }}
  }}}
 });
 if (!classroom) return res.status(404).json({error: 'Classroom not found.'});
 const assignments = classroom.assignments.map(({recipients, ...assignment}) => ({
  ...assignment, visible: recipients.length,
  submitted: recipients.filter(r=>r.attempt?.status==='SUBMITTED').length
 }));
 const {tests} = await assessmentCatalog();
 const papers=await db.teacherPaper.findMany({
  where:{teacherId:actor.id,status:'READY',approvedAt:{not:null}},
  select:{id:true,title:true,revision:true,durationMinutes:true,subject:true,_count:{select:{items:true}}},
  orderBy:{updatedAt:'desc'}
 });
 return res.json({assignments, tests, papers});
}));

assignmentRoutes.post('/classrooms/:id', route(async (req, res) => {
 const actor = req.actor!;
 if (actor.role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can assign assessments.'});
 if(req.body?.sourceType==='TEACHER_PAPER'){
  const parsed=customSchema.safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'Check the paper version, time, title and recipients.'});
  const result=await assignCustom(actor.id,req.params.id,parsed.data);
  return res.status(result.status).json(result.body);
 }
 const parsed = createSchema.safeParse(req.body);
 if (!parsed.success) return res.status(400).json({error: 'Enter a title, assessment, deadline and valid recipients.'});
 const {title, subject, mode, memberIds} = parsed.data;
 const dueAt = new Date(parsed.data.dueAt);
 if (dueAt <= new Date()) return res.status(400).json({error: 'Choose a deadline in the future.'});
 if (subject !== 'math' && mode !== 'DAILY') return res.status(400).json({error: 'Choose an available assessment.'});
 const selected = memberIds ? [...new Set(memberIds)] : undefined;
 const classroom = await db.classroom.findFirst({
  where: {id: req.params.id, teacherId: actor.id},
  select: {id: true, members: {where: {...approvedMembership, id: selected ? {in: selected} : undefined}, select: {id: true}}}
 });
 if (!classroom) return res.status(404).json({error: 'Classroom not found.'});
 if (!classroom.members.length || (selected && classroom.members.length !== selected.length)) {
  return res.status(400).json({error: 'Choose approved students from this classroom.'});
 }
 const paper = await assessmentPaper(subject, mode);
 if (!paper) return res.status(503).json({error: 'This assessment has no complete question paper.'});
 if (dueAt <= new Date()) return res.status(400).json({error: 'Choose a deadline in the future.'});
 const assignment = await db.assignment.create({
  data: {classroomId: classroom.id, title, subject, mode, dueAt, minutes: paper.minutes, paper: paper.questions,
   recipients: {create: classroom.members.map(member => ({membershipId: member.id}))}},
  select: {id: true}
 });
 return res.status(201).json({assignment});
}));

assignmentRoutes.get('/mine', route(async (req, res) => {
 const actor = req.actor!;
 if (actor.role !== 'STUDENT') return res.status(403).json({error: 'Only students can view assigned tasks.'});
 const rows = await db.assignmentRecipient.findMany({
  where: {assignment:{deletedAt:null},membership: {is: {...approvedMembership, studentId: actor.id}}},
  orderBy: [{assignment: {dueAt: 'asc'}}, {id: 'asc'}],
  select: {id: true, attempt: {select: attemptFields}, assignment: {select: {
   ...assignmentFields, classroom: {select: {name: true}}
  }}}
 });
 const now = new Date();
 return res.json({tasks: rows.map(({id, assignment, attempt}) => ({
  ...assignment, id, status: progress(assignment.dueAt, attempt, now), attemptId: attempt?.id ?? null,
  score: attempt?.score ?? null, total: attempt?.total ?? null
 }))});
}));

assignmentRoutes.post('/:id/start', route(async (req, res) => {
 const actor = req.actor!;
 if (actor.role !== 'STUDENT') return res.status(403).json({error: 'Only students can start assigned tasks.'});
 const result = await db.$transaction(async tx => {
  const where = {id: req.params.id, assignment:{deletedAt:null},membership: {is: {...approvedMembership, studentId: actor.id}}};
  const recipient=await tx.assignmentRecipient.findFirst({where, select:{assignmentId:true}});
  if(!recipient)return {status:404} as const;
  await tx.$queryRaw`SELECT id FROM "Assignment" WHERE id=${recipient.assignmentId} FOR SHARE`;
  // Serialize starts for this recipient so repeated requests use the same attempt.
  await tx.$queryRaw`SELECT "id" FROM "AssignmentRecipient" WHERE "id" = ${req.params.id} FOR UPDATE`;
  const row = await tx.assignmentRecipient.findFirst({
   where, include: {assignment: true, attempt: {include: orderedItems}}
  });
  if (!row) return {status: 404} as const;
  if (row.attempt) return {status: 200, attempt: row.attempt} as const;
  const now = new Date();
  const {dueAt, subject, mode, minutes, paper} = row.assignment;
  if (dueAt <= now) return {status: 409} as const;
  const questions = paper as unknown as Snap[];
  const attempt = await tx.attempt.create({
   data: {assignmentRecipientId: row.id, userId: actor.id, subject, mode, total: questions.reduce((sum,q)=>sum+(q.marks??1),0), startedAt: now,
    deadlineAt: new Date(Math.min(dueAt.getTime(), now.getTime() + minutes * 60000)),
    items: {create: questions.map((snapshot, ordinal) => ({questionId: snapshot.questionId, ordinal, snapshot}))}},
   include: orderedItems
  });
  return {status: 201, attempt} as const;
 });
 if (result.status === 404) return res.status(404).json({error: 'Assigned task not found.'});
 if (result.status === 409) return res.status(409).json({error: 'The deadline for this task has passed.'});
 const attempt=result.attempt.status==='IN_PROGRESS'&&result.attempt.deadlineAt<=new Date()
  ?await finalize(result.attempt.id,actor.id,'EXPIRED'):result.attempt;
 return res.status(result.status).json(toAttempt(attempt,attempt.status!=='IN_PROGRESS'));
}));
