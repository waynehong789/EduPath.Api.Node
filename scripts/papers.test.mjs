// Run after build and seed in a fresh disposable local database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {db} from '../dist/db.js';
import {paperRoutes} from '../dist/papers.js';

test('manual paper lifecycle, access boundaries and versioned approvals',async t=>{
 assert.equal(process.env.EDUPATH_DISPOSABLE_DB,'yes');
 assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
 process.env.NODE_ENV='test';
 process.env.DEV_AUTH_ENABLED='true';
 const {auth}=await import('../dist/auth.js');
 const app=express();
 app.use(express.json(),auth,paperRoutes);
 app.use((e,req,res,next)=>res.status(e.httpStatus||500).json({error:e.message}));
 const server=app.listen(0,'127.0.0.1');
 t.after(async()=>{server.close();await db.$disconnect()});
 const [a,b,student]=[randomUUID(),randomUUID(),randomUUID()];
 await db.user.createMany({data:[a,b,student].map(name=>({
  authSubject:'dev:'+name,displayName:name,role:name===student?'STUDENT':'TEACHER'
 }))});
 const teacherId=(await db.user.findUniqueOrThrow({where:{authSubject:'dev:'+a}})).id;
 async function call(path='',body,status=200,actor=a,method=body?'POST':'GET'){
  const r=await fetch('http://127.0.0.1:'+server.address().port+'/'+path,{
   method,headers:{'x-dev-user-id':actor,'content-type':'application/json'},body:JSON.stringify(body)
  });
  const data=await r.json();
  assert.equal(r.status,status,method+' '+path+' '+data.error);
  return data;
 }
 const meta={title:'Private draft',subject:'math',yearLevel:5,durationMinutes:30};
 const original=await call('',meta,201);
 const id=original.id;
 await call('',undefined,403,student);
 await call(id,undefined,404,b);
 await call(id+'/preview',undefined,404,b);
 await call(id+'/approve',{revision:1},400);
 const [first,second]=await db.question.findMany({where:{visibility:'SYSTEM',subject:'thinking'},
  select:{text:true,options:true,correctIndex:true,explanation:true},take:2});
 const save=(revision,questions,removedIds=[],patch={})=>({...meta,revision,questions,removedIds,passage:'',...patch});
 const patch=(data,status=200,actor=a)=>call(id,data,status,actor,'PATCH');
 await patch(save(1,[first]),404,b);
 await patch(save(1,[{...first,correctIndex:first.options.length}]),400);
 await patch(save(1,[{...first,options:['same',' Same '],correctIndex:0}]),400);
 const incomplete=await patch(save(1,[{...first,correctIndex:null},second]));
 const [q,r]=incomplete.questions;
 assert.equal(q.correctIndex,null);
 const action=(p,name,status=200)=>call(p.id+'/'+name,{revision:p.revision},status);
 await action(incomplete,'questions/'+q.id+'/approve',400);
 await action(incomplete,'approve',400);
 await patch(save(1,[]),409);
 const one={...first,id:q.id},two={...second,id:r.id};
 await patch(save(2,[one]),400);
 await patch(save(2,[one,one]),400);
 const sorted=await patch(save(2,[two,one]));
 assert.deepEqual(await call(id),sorted);
 assert.equal(sorted.questions[0].id,r.id);
 const preview=await call(id+'/preview/');
 assert.deepEqual(Object.keys(preview.questions[0]).sort(),['options','text']);
 const listing=await call('?subject=math&sourceType=MANUAL&status=DRAFT&title=private&page=1');
 assert.equal(listing.total,1);
 assert.ok(!JSON.stringify(listing).includes('correctIndex'));
 assert.equal((await call('',undefined,200,b)).total,0);
 const review=p=>action(p,'questions/'+p.questions.find(x=>!x.approved).id+'/approve');
 const checked=await review(sorted);
 await action(checked,'approve',400);
 const ready=await action(await review(checked),'approve');
 assert.equal(ready.status,'READY');
 const copy=await action(ready,'duplicate');
 assert.equal(copy.status,'DRAFT');
 assert.ok(copy.questions.every(q=>!q.approved&&!ready.questions.some(i=>i.id===q.id)));
 const room=await db.classroom.create({data:{teacherId,name:'Test',joinCodeHash:randomUUID()}});
 const history=await db.assignment.create({data:{classroomId:room.id,title:meta.title,subject:'math',mode:'DAILY',
  minutes:30,dueAt:new Date(),teacherPaperId:id,teacherPaperRevision:ready.revision,paperOwnerId:teacherId,
  paper:ready.questions}});
 const changed=await patch(save(ready.revision,[{...two,explanation:two.explanation+' (edited)'}],[ready.questions[1].id]));
 assert.equal(changed.status,'DRAFT');
 assert.notEqual(changed.questions[0].id,r.id);
 assert.equal(changed.questions[0].approved,false);
 assert.equal(await db.questionReviewLog.count({where:{reviewerId:teacherId}}),2);
 await action(changed,'approve',400);
 const archived=await action(changed,'archive');
 await action(archived,'approve',409);
 const remove=(paper,status=200,actor=a)=>call(paper.id,{revision:paper.revision},status,actor,'DELETE');
 await remove(archived,409);
 await remove(copy,404,b);
 await remove(copy,403,student);
 const archivedCopy=await action(copy,'archive');
 await remove(copy,409);
 const library=await call();
 assert.match(library.papers.find(p=>p.id===archived.id).deleteBlocked,/Assigned/);
 assert.equal(library.papers.find(p=>p.id===copy.id).deleteBlocked,null);
 assert.deepEqual(await remove(archivedCopy),{deleted:true});
 await call(copy.id,undefined,404);
 await remove(archivedCopy,404);
 assert.equal(await db.teacherPaperItem.count({where:{paperId:copy.id}}),0);
 const empty=await call('',meta,201);
 await remove(empty);
 assert.deepEqual((await db.assignment.findUniqueOrThrow({where:{id:history.id}})).paper,history.paper);
 const reading=await call('',{...meta,subject:'reading'},201);
 const missing=await call(reading.id,save(1,[first],[],{subject:'reading'}),200,a,'PATCH');
 await action(missing,'questions/'+missing.questions[0].id+'/approve',400);
 const material=await call(reading.id,save(2,[{...first,id:missing.questions[0].id}],[],
  {subject:'reading',passage:'Fixture passage'}),200,a,'PATCH');
 assert.equal(material.passage,'Fixture passage');
 const outcomes=await Promise.allSettled([review(material),review(material)]);
 assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(outcomes.find(x=>x.status==='rejected').reason.actual,409);
});
