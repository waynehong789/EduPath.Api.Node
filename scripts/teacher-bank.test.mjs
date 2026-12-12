// Run after build, migrations and seed against a disposable local PostgreSQL database.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db} from '../dist/db.js';
import {teacherBank} from '../dist/teacher-bank.js';
import {assessmentCatalog, assessmentPaper} from '../dist/assessment-bank.js';

test('teacher ownership and system-only assessments', async t => {
 const url = new URL(process.env.DATABASE_URL);
 assert.equal(url.hostname, '127.0.0.1');
 assert.equal(process.env.EDUPATH_DISPOSABLE_DB, 'yes');
 const ids = [randomUUID(), randomUUID()];
 const owners = {in: ids};
 t.after(async () => {
  try {
   await db.teacherPaper.deleteMany({where:{teacherId:owners}});
   await db.question.deleteMany({where:{ownerId:owners}});
   await db.readingGroup.deleteMany({where:{ownerId:owners}});
   await db.uploadedDocument.deleteMany({where:{teacherId:owners}});
   await db.user.deleteMany({where:{id:owners}});
  } finally { await db.$disconnect(); }
 });
 const catalog = await assessmentCatalog();
 assert.equal(catalog.tests.length,5);
 const systemIds = new Set((await db.question.findMany({
  where:{visibility:'SYSTEM'}, select:{id:true}
 })).map(q => q.id));
 const [a,b] = await Promise.all(ids.map(id => db.user.create({
  data:{id,authSubject:id,displayName:'Test',role:'TEACHER'}
 })));
 const paper = await db.teacherPaper.create({data:{teacherId:a.id,title:'Test',subject:'math'}});
 const group = await db.readingGroup.create({data:{
  id:randomUUID(),ownerId:b.id,title:'Test',kind:'test',passages:[],contentHash:'test'
 }});
 const doc = await db.uploadedDocument.create({data:{
  teacherId:b.id,storageKey:randomUUID(),originalFileName:'test.pdf',mimeType:'application/pdf',
  fileSize:1,fileHash:'test',status:'TEST'
 }});
 const sample = await db.question.findFirstOrThrow({where:{subject:'math',visibility:'SYSTEM'},
  select:{text:true,options:true,correctIndex:true,explanation:true,skill:true,contentHash:true}});
 const create = (ownerId,subject='math',extra={}) => db.question.create({data:{
  ...sample,ownerId,subject,visibility:'PRIVATE',sourceType:'MANUAL',reviewState:'APPROVED',
  legacyId:subject+':MFULL26-!'+randomUUID(),...extra
 }});
 const first = await create(a.id);
 const second = await create(a.id,'math',{legacyId:'math:REV-MATH-!'+randomUUID()});
 const other = await create(b.id);
 await create(b.id,'reading',{readingGroupId:group.id});
 await create(a.id,'thinking');
 assert.equal((await teacherBank(a).question(first.id)).id,first.id);
 assert.equal(await teacherBank(b).question(first.id),null);
 assert.equal(await teacherBank(a).question(other.id),null);
 assert.equal(await teacherBank(b).paper(paper.id),null);
 assert.throws(()=>teacherBank({...a,role:'STUDENT'}),/Teacher access/);
 const link = (questionId,ordinal) => db.teacherPaperItem.create({
  data:{paperId:paper.id,teacherId:a.id,questionId,ordinal}
 });
 await link(first.id,0);
 await assert.rejects(link(second.id,0),{code:'P2002'});
 await assert.rejects(link(first.id,1),{code:'P2002'});
 await assert.rejects(link(other.id,1),{code:'P2003'});
 await assert.rejects(create(a.id,'math',{sourceDocumentId:doc.id}),{code:'P2003'});
 await assert.rejects(create(a.id,'reading',{readingGroupId:group.id}),/Reading group owner mismatch/);
 assert.deepEqual(await assessmentCatalog(),catalog);
 for(const {subject,mode,count} of catalog.tests){
  const result = await assessmentPaper(subject,mode);
  assert.equal(result.questions.length,count);
  assert.ok(result.questions.every(q=>systemIds.has(q.questionId)));
 }
});
