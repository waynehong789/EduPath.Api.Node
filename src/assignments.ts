import {Router, type Request, type Response, type NextFunction} from 'express';
import {z} from 'zod';
import {db} from './db.js';
import {assessmentCatalog, assessmentPaper, assessmentSchema} from './assessment-bank.js';
import {toAttempt, type Snap} from './attempt-review.js';

export const assignmentRoutes = Router();
const route = (handler: (req: Request, res: Response) => Promise<unknown>) =>
 (req: Request, res: Response, next: NextFunction) => handler(req, res).catch(next);
const createSchema = z.strictObject({
 ...assessmentSchema.shape,
 title: z.string().trim().min(1).max(100),
 dueAt: z.iso.datetime({offset: true}),
 memberIds: z.array(z.string().min(1)).min(1).optional()
});
const attemptFields = {id: true, status: true, deadlineAt: true, score: true, total: true} as const;
const assignmentFields = {id: true, title: true, subject: true, mode: true, dueAt: true} as const;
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

assignmentRoutes.get('/classrooms/:id', route(async (req, res) => {
 const actor = req.actor!;
 if (actor.role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can view classroom assignments.'});
 const classroom = await db.classroom.findFirst({
  where: {id: req.params.id, teacherId: actor.id},
  select: {assignments: {orderBy: {createdAt: 'desc'}, select: {
   ...assignmentFields,
   recipients: {where: {membership: {is: approvedMembership}}, select: {
    id: true, membership: {select: {student: {select: {displayName: true}}}},
    attempt: {select: attemptFields}
   }}
  }}}
 });
 if (!classroom) return res.status(404).json({error: 'Classroom not found.'});
 const now = new Date();
 const assignments = classroom.assignments.map(({recipients, ...assignment}) => ({
  ...assignment,
  recipients: recipients.map(({id, membership, attempt}) => ({
   id, displayName: membership!.student.displayName, status: progress(assignment.dueAt, attempt, now),
   score: attempt?.score ?? null, total: attempt?.total ?? null
  }))
 }));
 const {tests} = await assessmentCatalog();
 return res.json({assignments, tests});
}));

assignmentRoutes.post('/classrooms/:id', route(async (req, res) => {
 const actor = req.actor!;
 if (actor.role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can assign assessments.'});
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
  where: {membership: {is: {...approvedMembership, studentId: actor.id}}},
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
  const where = {id: req.params.id, membership: {is: {...approvedMembership, studentId: actor.id}}};
  if (!await tx.assignmentRecipient.findFirst({where, select: {id: true}})) return {status: 404} as const;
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
   data: {assignmentRecipientId: row.id, userId: actor.id, subject, mode, total: questions.length, startedAt: now,
    deadlineAt: new Date(Math.min(dueAt.getTime(), now.getTime() + minutes * 60000)),
    items: {create: questions.map((snapshot, ordinal) => ({questionId: snapshot.questionId, ordinal, snapshot}))}},
   include: orderedItems
  });
  return {status: 201, attempt} as const;
 });
 if (result.status === 404) return res.status(404).json({error: 'Assigned task not found.'});
 if (result.status === 409) return res.status(409).json({error: 'The deadline for this task has passed.'});
 return res.status(result.status).json(toAttempt(result.attempt, result.attempt.status !== 'IN_PROGRESS'));
}));
