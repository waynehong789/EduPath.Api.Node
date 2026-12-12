import type {Prisma} from '@prisma/client';
import {z} from 'zod';
import {db} from './db.js';
import {snapshotOf} from './attempt-review.js';

export const assessmentSchema=z.object({
 subject:z.enum(['math','thinking','reading']).default('math'),
 mode:z.enum(['FULL','DAILY','REVISION'])
});
const ttl={FULL:40,DAILY:18,REVISION:25} as const;
const practiceMinutes={thinking:40,reading:15} as const;
const system = {visibility:'SYSTEM',sourceType:'SYSTEM',ownerId:null} as const;
const reading = {...system,subject:'reading',reviewState:'APPROVED'} as const;
const thinkingFilter = {...system,subject:'thinking',reviewState:'APPROVED'} as const;
const readingFilter = {...reading,readingGroup:{is:{
 ownerId:null,questions:{some:reading,every:reading}
}}};

// Preserve legacy maths eligibility without exposing rejected or pending revisions.
function mathFilter(mode: Assessment['mode']): Prisma.QuestionWhereInput {
 const prefix = mode==='REVISION' ? 'math:REV-MATH-' : mode==='FULL' ? 'math:MFULL26-' : null;
 return {...system,subject:'math',reviewState:{in:['LEGACY_UNVERIFIED','APPROVED']},
  ...(prefix ? {legacyId:{startsWith:prefix}} : {})};
}

export async function assessmentCatalog(){
 const [thinking,readingCount,writingPrompts,full,daily,revision]=await Promise.all([
  db.question.count({where:thinkingFilter}),
  db.question.count({where:readingFilter}),
  db.writingPrompt.count(),
  db.question.count({where:mathFilter('FULL')}),
  db.question.count({where:mathFilter('DAILY')}),
  db.question.count({where:mathFilter('REVISION')})
 ]);
 return {writingPrompts,tests:[
  ...(full>=35?[{subject:'math',mode:'FULL',count:35,minutes:40}]:[]),
  ...(daily>=12?[{subject:'math',mode:'DAILY',count:12,minutes:18}]:[]),
  ...(revision>=15?[{subject:'math',mode:'REVISION',count:15,minutes:25}]:[]),
  ...(thinking?[{subject:'thinking',mode:'DAILY',count:thinking,minutes:practiceMinutes.thinking}]:[]),
  ...(readingCount?[{subject:'reading',mode:'DAILY',count:readingCount,minutes:practiceMinutes.reading}]:[])
 ]};
}

type Assessment = z.infer<typeof assessmentSchema>;
export async function assessmentPaper(subject: Assessment['subject'], mode: Assessment['mode']) {
 const target=mode==='FULL'?35:mode==='DAILY'?12:15;
 const where=subject==='math'?mathFilter(mode):subject==='reading'?readingFilter:thinkingFilter;
 const candidates=await db.question.findMany({
  where,include:{readingGroup:{select:{id:true,title:true,passages:true}}},
  orderBy:[{readingGroupId:'asc'},{readingOrdinal:'asc'},{legacyId:'asc'}]
 });
 if(!candidates.length||(subject==='math'&&candidates.length<target))return null;
 // A new attempt gets immutable question snapshots; paper and order survive refresh.
 const chosen=subject==='math'?(mode==='DAILY'?candidates.sort(()=>Math.random()-0.5):candidates).slice(0,target):candidates;
 const minutes=subject==='math'?ttl[mode]:practiceMinutes[subject];
 return {questions: chosen.map(snapshotOf), minutes};
}
