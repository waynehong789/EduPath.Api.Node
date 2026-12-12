import {createHash, randomBytes} from 'node:crypto';
import {Router, type Request, type Response, type NextFunction} from 'express';
import {z} from 'zod';
import {db} from './db.js';
import {sharedAttemptReview,visibleAttempts} from './attempt-review.js';

export const familyRoutes = Router();
const route = (handler: (req: Request, res: Response) => Promise<unknown>) =>
 (req: Request, res: Response, next: NextFunction) => handler(req, res).catch(next);
const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');
const inviteLifetimeMs = 15 * 60 * 1000;
const requestSchema = z.strictObject({code: z.string().trim().transform(code => code.replaceAll('-', '').toUpperCase()).pipe(z.string().regex(/^[0-9A-F]{16}$/))});

familyRoutes.use((_req, res, next) => {
 res.set('Cache-Control', 'no-store');
 next();
});

familyRoutes.get('/links', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'STUDENT' && role !== 'PARENT') return res.sendStatus(403);
 const links = await db.parentStudent.findMany({
  where: role === 'STUDENT' ? {studentId: id} : {parentId: id},
  select: {id: true, approvedAt: true, parent: {select: {displayName: true}}, student: {select: {displayName: true}}},
  orderBy: {requestedAt: 'desc'}
 });
 return res.json({links: links.map(link => ({
  id: link.id,
  approved: link.approvedAt !== null,
  displayName: role === 'STUDENT' ? link.parent.displayName : link.approvedAt ? link.student.displayName : null
 }))});
}));

familyRoutes.post('/invites', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'STUDENT') return res.status(403).json({error: 'Only students can create parent invitation codes.'});
 const code = randomBytes(8).toString('hex').toUpperCase();
 const now = new Date();
 const expiresAt = new Date(now.getTime() + inviteLifetimeMs);
 await db.$transaction([
  db.parentInvite.deleteMany({where: {studentId: id, expiresAt: {lte: now}}}),
  db.parentInvite.create({data: {studentId: id, codeHash: hashCode(code), expiresAt}})
 ]);
 return res.status(201).json({code: code.match(/.{4}/g)!.join('-'), expiresAt});
}));

familyRoutes.post('/links', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'PARENT') return res.status(403).json({error: 'Only parents can request a link.'});
 const parsed = requestSchema.safeParse(req.body);
 if (!parsed.success) return res.status(400).json({error: 'Enter a valid invitation code.'});
 const codeHash = hashCode(parsed.data.code);
 const link = await db.$transaction(async tx => {
  const invite = await tx.parentInvite.findUnique({where: {codeHash}, select: {studentId: true}});
  if (!invite) return null;
  const consumed = await tx.parentInvite.deleteMany({where: {codeHash, expiresAt: {gt: new Date()}}});
  if (!consumed.count) return null;
  const pair = {parentId: id, studentId: invite.studentId};
  await tx.parentStudent.createMany({data: pair, skipDuplicates: true});
  return tx.parentStudent.findUniqueOrThrow({where: {parentId_studentId: pair}, select: {id: true, approvedAt: true}});
 });
 if (!link) return res.status(400).json({error: 'This invitation code has expired, has already been used, or is invalid.'});
 return res.status(201).json({id: link.id, approved: link.approvedAt !== null});
}));

familyRoutes.post('/links/:id/approve', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'STUDENT') return res.status(403).json({error: 'Only students can approve parent requests.'});
 const where = {id: req.params.id, studentId: id};
 const update = await db.parentStudent.updateMany({where: {...where, approvedAt: null}, data: {approvedAt: new Date()}});
 if (!update.count && !await db.parentStudent.findFirst({where, select: {id: true}})) {
  return res.status(404).json({error: 'Link not found.'});
 }
 return res.json({ok: true});
}));

familyRoutes.delete('/links/:id', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'STUDENT' && role !== 'PARENT') return res.sendStatus(403);
 const owner = role === 'STUDENT' ? {studentId: id} : {parentId: id};
 const removed = await db.parentStudent.deleteMany({where: {id: req.params.id, ...owner}});
 if (!removed.count) return res.status(404).json({error: 'Link not found.'});
 return res.json({ok: true});
}));

familyRoutes.get('/links/:id/results', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'PARENT') return res.status(403).json({error: 'Only linked parents can access shared results.'});
 const approvedLink = {id: req.params.id, parentId: id, approvedAt: {not: null}};
 if (!await db.parentStudent.findFirst({where: approvedLink, select: {id: true}})) {
  return res.status(404).json({error: 'Approved link not found.'});
 }
 const results = await db.attempt.findMany({
  where: {...visibleAttempts(),status: {in: ['SUBMITTED', 'EXPIRED']}, user: {parentLinks: {some: approvedLink}}},
  orderBy: {submittedAt: 'desc'},
  take: 100,
  select: {id: true, subject: true, mode: true, score: true, total: true, submittedAt: true}
 });
 return res.json({results});
}));

familyRoutes.get('/links/:id/results/:attemptId', route(async (req, res) => {
 const {id, role} = req.actor!;
 if (role !== 'PARENT') return res.status(403).json({error: 'Only linked parents can access shared results.'});
 const review = await sharedAttemptReview(req.params.attemptId, {
  parentLinks: {some: {id: req.params.id, parentId: id, approvedAt: {not: null}}}
 });
 if (!review) return res.status(404).json({error: 'Completed assessment not found.'});
 return res.json(review);
}));
