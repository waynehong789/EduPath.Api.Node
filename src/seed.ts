import 'dotenv/config';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {PrismaClient, type Prisma} from '@prisma/client';
const db=new PrismaClient();

type Raw={id:string|number;text:string;options:string[];answer:number;skill?:string;explanation?:string;reviewStatus?:string};
type Approved={qualityReview:{contentHash:string}};
type ReadingItem=Omit<Raw,'text'>&Approved&{prompt:string;inputType:string};
type ReadingGroup=Approved&{id:string;title:string;kind:string;passages:{label:string;text:string}[];items:ReadingItem[]};
type WritingPrompt=Approved&{id:string;title:string;genre:string;prompt:string};
type ImportData={thinking:(Raw&Approved)[];reading:ReadingGroup[];writing:WritingPrompt[];pending:Record<string,number>};

function read(name:string):Raw[]{return JSON.parse(readFileSync(resolve(process.cwd(),'data',name),'utf8')) as Raw[]}

function approvedContent():ImportData{
 const result=spawnSync('python',['scripts/validate_question_bank.py','--approved-import'],{
  encoding:'utf8',maxBuffer:8*1024*1024
 });
 if(result.error)throw result.error;
 if(result.stderr)process.stderr.write(result.stderr);
 if(result.status!==0)throw Error('Question bank validation failed. No records were imported.');
 return JSON.parse(result.stdout) as ImportData;
}

async function seedMath(tx:Prisma.TransactionClient,all:Raw[]){
 let created=0,unchanged=0,updated=0;
 for(const raw of all){
  if(!raw.text||!Array.isArray(raw.options)||raw.options.length!==5||!Number.isInteger(raw.answer)||raw.answer<0||raw.answer>=5)throw Error(`Invalid original question ${raw.id}`);
  const legacyId=`math:${String(raw.id)}`;
  const content={text:raw.text,options:raw.options,correctIndex:raw.answer,explanation:raw.explanation||'',skill:raw.skill||'mathematical_reasoning'};
  const contentHash=createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const prev=await tx.question.findUnique({where:{legacyId,visibility:'SYSTEM'}});
  if(prev?.contentHash===contentHash){unchanged++;continue}
  if(prev){
   // Never silently replace a snapshot of a bank item; old attempts store snapshots.
   await tx.question.update({where:{legacyId,visibility:'SYSTEM'},data:{...content,contentHash,revision:{increment:1},reviewState:'PENDING_REVIEW',legacyReviewStatus:raw.reviewStatus??null}});updated++;
  }else{
   await tx.question.create({data:{visibility:'SYSTEM',legacyId,subject:'math',...content,contentHash,reviewState:'LEGACY_UNVERIFIED',legacyReviewStatus:raw.reviewStatus??null}});created++;
  }
 }
 return {total:all.length,created,unchanged,updated};
}

async function seedApprovedQuestion(tx:Prisma.TransactionClient, data:Prisma.QuestionUncheckedCreateInput){
 const where={legacyId:data.legacyId,visibility:'SYSTEM' as const};
 const previous=await tx.question.findUnique({where,select:{
  contentHash:true,reviewState:true,readingOrdinal:true
 }});
 if(!previous){
  await tx.question.create({data:{...data,visibility:'SYSTEM'}});
 }else if(previous.contentHash!==data.contentHash||previous.reviewState!==data.reviewState||previous.readingOrdinal!==(data.readingOrdinal??null)){
  await tx.question.update({where,data:{...data,revision:{increment:1}}});
 }
}

async function main(){
 const approved=approvedContent();
 const math=[...read('math.json'),...read('math-revision-01.json')];
 const imported=await db.$transaction(async tx=>{
  // Serialize imports so reruns preserve question IDs and revision counters.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(2053417730)`;
  const mathResult=await seedMath(tx,math);
  for(const raw of approved.thinking){
   await seedApprovedQuestion(tx,{
    legacyId:`thinking:${raw.id}`,subject:'thinking',text:raw.text,options:raw.options,correctIndex:raw.answer,
    explanation:raw.explanation!,skill:raw.skill??'thinking_skills',reviewState:'APPROVED',
    contentHash:raw.qualityReview.contentHash
   });
  }
  for(const group of approved.reading){
   const {id,title,kind,passages}=group;
   const data={title,kind,passages,contentHash:group.qualityReview.contentHash};
   await tx.readingGroup.upsert({where:{id,ownerId:null},create:{id,...data},update:data});
   for(const [readingOrdinal,item] of group.items.entries()){
    await seedApprovedQuestion(tx,{
     legacyId:`reading:${id}/${item.id}`,subject:'reading',text:item.prompt,options:item.options,correctIndex:item.answer,
     explanation:item.explanation!,skill:item.skill??'reading_comprehension',reviewState:'APPROVED',
     contentHash:item.qualityReview.contentHash,readingGroupId:id,readingOrdinal,inputType:item.inputType
    });
   }
  }
  for(const row of approved.writing){
   const {id,title,genre,prompt}=row;
   const data={title,genre,prompt,contentHash:row.qualityReview.contentHash};
   await tx.writingPrompt.upsert({where:{id},create:{id,...data},update:data});
  }
  return {
   math:mathResult,thinkingQuestions:approved.thinking.length,readingGroups:approved.reading.length,
   readingQuestions:approved.reading.reduce((count,group)=>count+group.items.length,0),writingPrompts:approved.writing.length
  };
 },{timeout:30000});
 console.log({imported,pendingReview:approved.pending});
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.$disconnect());
