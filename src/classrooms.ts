import {createHash, randomBytes} from 'node:crypto';
import {Router, type Request, type Response, type NextFunction} from 'express';
import {z} from 'zod';
import {db} from './db.js';
import {sharedAttemptReview,visibleAttempts} from './attempt-review.js';

export const classroomRoutes = Router();
const route = (handler: (req: Request, res: Response) => Promise<unknown>) =>
 (req: Request, res: Response, next: NextFunction) => handler(req, res).catch(next);
const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');
const newCode = () => randomBytes(8).toString('hex').toUpperCase();
const nameSchema = z.strictObject({name: z.string().trim().min(1).max(80)});
const codeSchema = z.strictObject({code: z.string().trim().toUpperCase().regex(/^[0-9A-F]{16}$/)});

classroomRoutes.use((req, res, next) => {
 res.set('Cache-Control', 'no-store');
 if (req.actor!.role !== 'TEACHER' && req.actor!.role !== 'STUDENT') {
  return res.status(403).json({error: 'Classrooms are available to teachers and students.'});
 }
 next();
});

classroomRoutes.get('/', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role === 'TEACHER') {
  const classrooms = await db.classroom.findMany({
   where: {teacherId: id}, orderBy: [{name: 'asc'}, {id: 'asc'}],
   select: {id: true, name: true, members: {
    orderBy: [{student: {displayName: 'asc'}}, {id: 'asc'}],
    select: {id: true, approvedAt: true, student: {select: {displayName: true}}}
   }}
  });
  return res.json({classrooms});
 }
 const memberships = await db.classroomStudent.findMany({
  where: {studentId: id},
  orderBy: [{classroom: {name: 'asc'}}, {id: 'asc'}],
  select: {id: true, approvedAt: true, classroom: {select: {name: true, teacher: {select: {displayName: true}}}}}
 });
 return res.json({memberships});
}));

classroomRoutes.post('/', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can create classrooms.'});
 const parsed = nameSchema.safeParse(req.body);
 if (!parsed.success) return res.status(400).json({error: 'Enter a classroom name of up to 80 characters.'});
 const code = newCode();
 const classroom = await db.classroom.create({
  data: {teacherId: id, name: parsed.data.name, joinCodeHash: hashCode(code)},
  select: {id: true, name: true}
 });
 return res.status(201).json({classroom, code});
}));

classroomRoutes.post('/:id/code', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can issue classroom codes.'});
 const code = newCode();
 const updated = await db.classroom.updateMany({
  where: {id: req.params.id, teacherId: id}, data: {joinCodeHash: hashCode(code)}
 });
 if (!updated.count) return res.status(404).json({error: 'Classroom not found.'});
 return res.json({code});
}));

classroomRoutes.post('/join', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'STUDENT') return res.status(403).json({error: 'Only students can request to join a classroom.'});
 const parsed = codeSchema.safeParse(req.body);
 if (!parsed.success) return res.status(400).json({error: 'Enter a valid classroom code.'});
 const joinCodeHash = hashCode(parsed.data.code);
 const membership = await db.$transaction(async tx => {
  // Lock the matching classroom so validation and applying a request are ordered against code rotation.
  const [classroom] = await tx.$queryRaw<{id: string}[]>`
   SELECT "id" FROM "Classroom" WHERE "joinCodeHash" = ${joinCodeHash} FOR SHARE
  `;
  if (!classroom) return null;
  const pair = {classroomId: classroom.id, studentId: id};
  await tx.classroomStudent.createMany({data: pair, skipDuplicates: true});
  return tx.classroomStudent.findUniqueOrThrow({
   where: {classroomId_studentId: pair}, select: {id: true, approvedAt: true}
  });
 });
 if (!membership) return res.status(400).json({error: 'Classroom code is invalid or has been replaced.'});
 return res.json({membership});
}));

classroomRoutes.post('/members/:id/approve', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'TEACHER') return res.status(403).json({error: 'Only teachers can approve classroom requests.'});
 const where = {id: req.params.id, classroom: {teacherId: id}};
 const updated = await db.classroomStudent.updateMany({where: {...where, approvedAt: null}, data: {approvedAt: new Date()}});
 if (!updated.count && !await db.classroomStudent.findFirst({where, select: {id: true}})) {
  return res.status(404).json({error: 'Classroom membership not found.'});
 }
 return res.json({ok: true});
}));

classroomRoutes.delete('/members/:id', route(async (req, res) => {
 const {id, role} = req.actor!;
 const owner = role === 'TEACHER' ? {classroom: {teacherId: id}} : {studentId: id};
 const deleted = await db.classroomStudent.deleteMany({where: {id: req.params.id, ...owner}});
 if (!deleted.count) return res.status(404).json({error: 'Classroom membership not found.'});
 return res.json({ok: true});
}));

classroomRoutes.get('/members/:id/results', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'TEACHER') return res.status(403).json({error: 'Only classroom teachers can view shared results.'});
 const membership = {id: req.params.id, classroom: {teacherId: id}, approvedAt: {not: null}};
 if (!await db.classroomStudent.findFirst({where: membership, select: {id: true}})) {
  return res.status(404).json({error: 'Approved classroom membership not found.'});
 }
 const results = await db.attempt.findMany({
  where: {...visibleAttempts(req.params.id),status: {in: ['SUBMITTED', 'EXPIRED']}, user: {memberships: {some: membership}}},
  orderBy: {submittedAt: 'desc'},
  take: 100,
  select: {id: true, subject: true, mode: true, score: true, total: true, submittedAt: true}
 });
 return res.json({results});
}));

classroomRoutes.get('/members/:id/results/:attemptId', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'TEACHER') return res.status(403).json({error: 'Only classroom teachers can view shared results.'});
 const review = await sharedAttemptReview(req.params.attemptId, {
  memberships: {some: {id: req.params.id, classroom: {teacherId: id}, approvedAt: {not: null}}}
 },req.params.id);
 if (!review) return res.status(404).json({error: 'Completed assessment not found.'});
 return res.json(review);
}));
