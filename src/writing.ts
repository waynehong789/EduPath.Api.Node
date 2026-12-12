import {Router, type Request, type Response, type NextFunction} from 'express';
import {z} from 'zod';
import {db} from './db.js';

export const writingRoutes = Router();
const route = (handler: (req: Request, res: Response) => Promise<unknown>) =>
 (req: Request, res: Response, next: NextFunction) => handler(req, res).catch(next);
const responseSchema = z.strictObject({text: z.string().max(12000)});
const responseFields = {text: true, submittedAt: true, updatedAt: true} as const;

writingRoutes.use((req, res, next) => {
 res.set('Cache-Control', 'no-store');
 if (req.actor!.role !== 'STUDENT' && req.actor!.role !== 'ADMIN') {
  return res.status(403).json({error: 'Writing practice requires a student account.'});
 }
 next();
});

writingRoutes.get('/', route(async (req, res) => {
 const prompts = await db.writingPrompt.findMany({
  orderBy: {id: 'asc'},
  select: {id: true, title: true, genre: true, prompt: true, responses: {
   where: {userId: req.actor!.id}, select: responseFields
  }}
 });
 return res.json({prompts: prompts.map(({responses, ...prompt}) => ({...prompt, response: responses[0] ?? null}))});
}));

function saveResponse(submit: boolean) {
 return route(async (req, res) => {
  const parsed = responseSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({error: 'Enter a response of up to 12,000 characters.'});
  const {text} = parsed.data;
  if (submit && !text.trim()) return res.status(400).json({error: 'Enter a response before submitting.'});

  const key = {userId: req.actor!.id, promptId: req.params.id};
  const result = await db.$transaction(async tx => {
   const prompt = await tx.writingPrompt.findUnique({where: {id: key.promptId}, select: {id: true}});
   if (!prompt) return null;
   await tx.writingResponse.createMany({data: {...key, text: ''}, skipDuplicates: true});
   const changed = await tx.writingResponse.updateMany({
    where: {...key, submittedAt: null},
    data: {text, ...(submit ? {submittedAt: new Date()} : {})}
   });
   const response = await tx.writingResponse.findUniqueOrThrow({where: {userId_promptId: key}, select: responseFields});
   return {response, accepted: changed.count > 0 || (submit && response.text === text)};
  });
  if (!result) return res.status(404).json({error: 'Writing prompt not found.'});
  if (!result.accepted) return res.status(409).json({error: 'This response has already been submitted.'});
  return res.json({response: result.response});
 });
}

writingRoutes.put('/:id/draft', saveResponse(false));
writingRoutes.post('/:id/submit', saveResponse(true));
