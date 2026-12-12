import {z} from 'zod';
import {db} from './db.js';
import {snapshotOf} from './attempt-review.js';

export const assessmentSchema=z.object({
 subject:z.enum(['math','thinking','reading']).default('math'),
 mode:z.enum(['FULL','DAILY','REVISION'])
});
const ttl={FULL:40,DAILY:18,REVISION:25} as const;
const practiceMinutes={thinking:40,reading:15} as const;
const eligibleReadingGroups={questions:{some:{subject:'reading' as const},every:{subject:'reading' as const,reviewState:'APPROVED' as const}}};
export async function assessmentCatalog(){
 const [thinking,reading,writingPrompts]=await Promise.all([
  db.question.count({where:{subject:'thinking',reviewState:'APPROVED'}}),
  db.question.count({where:{subject:'reading',readingGroup:{is:eligibleReadingGroups}}}),
  db.writingPrompt.count()
 ]);
 return {writingPrompts,tests:[
  {subject:'math',mode:'FULL',count:35,minutes:40},
  {subject:'math',mode:'DAILY',count:12,minutes:18},
  {subject:'math',mode:'REVISION',count:15,minutes:25},
  ...(thinking?[{subject:'thinking',mode:'DAILY',count:thinking,minutes:practiceMinutes.thinking}]:[]),
  ...(reading?[{subject:'reading',mode:'DAILY',count:reading,minutes:practiceMinutes.reading}]:[])
 ]};
}

type Assessment = z.infer<typeof assessmentSchema>;
export async function assessmentPaper(subject: Assessment['subject'], mode: Assessment['mode']) {
 const target=mode==='FULL'?35:mode==='DAILY'?12:15;
 const where=subject==='math'?{subject,...(mode==='REVISION'?{legacyId:{startsWith:'math:REV-MATH-'}}:mode==='FULL'?{legacyId:{startsWith:'math:MFULL26-'}}:{})}
  :{subject,reviewState:'APPROVED' as const,...(subject==='reading'?{readingGroup:{is:eligibleReadingGroups}}:{})};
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
