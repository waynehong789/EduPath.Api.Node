import sharp from 'sharp';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join as joinPath} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {db} from '../dist/db.js';
import {toAttempt} from '../dist/attempt-review.js';

test('custom assignments: ownership, concurrency, grading and historical snapshots',async t=>{
 assert.equal(process.env.EDUPATH_DISPOSABLE_DB,'yes');
 assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
 Object.assign(process.env,{NODE_ENV:'test',DEV_AUTH_ENABLED:'true',PORT:'0'});
 process.env.PDF_STORE=await mkdtemp(joinPath(tmpdir(),'figures-'));
 const {server}=await import('../dist/server.js');
 t.after(async()=>{server.close();await db.$disconnect()});
 if(!server.listening)await once(server,'listening');
 const url='http://127.0.0.1:'+server.address().port+'/api';
 async function user(role='STUDENT'){
  const name=randomUUID();
  return db.user.create({data:{role,authSubject:'dev:'+name,displayName:name}});
 }
 const teacher=await user('TEACHER'),other=await user('TEACHER');
 const early=await user(),late=await user(),third=await user(),pending=await user();
 async function call(actor,path,body,status=200,method=body?'POST':'GET'){
  const res=await fetch(url+path,{method,headers:{'content-type':'application/json','x-dev-user-id':actor.displayName},
   body:JSON.stringify(body)});
  const data=await res.json();
  assert.ok([status].flat().includes(res.status),path+' '+res.status+' '+data.error);
  return data;
 }
 const room=owner=>db.classroom.create({data:{teacherId:owner.id,name:randomUUID(),joinCodeHash:randomUUID()}});
 const a=await room(teacher),b=await room(teacher),c=await room(other);
 const join=(r,u)=>db.classroomStudent.create({data:{classroomId:r.id,studentId:u.id,approvedAt:u===pending?null:new Date()}});
 const m=await join(a,early),n=await join(a,late),unapproved=await join(a,pending);
 const bMember=await join(b,third),foreign=await join(c,early);
 const path='/assignments/classrooms/'+a.id;
 const meta={title:'Practice',subject:'thinking',durationMinutes:10,yearLevel:5};
 const base='/teacher/papers';
 let paper=await call(teacher,base,meta,201);
 const edit=async(questions)=>{
  paper=await call(teacher,base+'/'+paper.id,{...meta,questions,revision:paper.revision,
   passage:'',removedIds:[]},200,'PATCH');
 };
 async function approve(){
  for(const q of paper.questions.filter(q=>!q.approved)){
   paper=await call(teacher,base+'/'+paper.id+'/questions/'+q.id+'/approve',{revision:paper.revision});
  }
  paper=await call(teacher,base+'/'+paper.id+'/approve',{revision:paper.revision});
 }
 const sample=await db.question.findMany({where:{visibility:'SYSTEM',subject:'thinking'},
  select:{text:true,options:true,correctIndex:true,explanation:true},take:6});
 const upload=async(actor,body)=>fetch(url+'/figures',{method:'POST',body,
  headers:{'content-type':'image/png','x-dev-user-id':actor.displayName}});
 const png=await sharp({create:{width:20,height:20,channels:3,background:'blue'}}).png().toBuffer();
 assert.equal((await upload(early,png)).status,403);
 assert.equal((await upload(teacher,Buffer.from('%PDF'))).status,400);
 const {id:figure}=await (await upload(teacher,png)).json();
 const foreignFigure=await (await upload(other,png)).json();
 const withImage=id=>({...sample[4],options:sample[4].options.map((x,i)=>i?x:x+' ![Square](asset:'+id+')')});
 for(const id of [foreignFigure.id,randomUUID(),'https://remote']){
  await call(teacher,base+'/'+paper.id,{...meta,questions:[withImage(id)],revision:paper.revision,
   passage:'',removedIds:[]},400,'PATCH');
 }
 await edit([...sample.slice(0,4),withImage(figure)]);
 const preview=await call(teacher,base+'/'+paper.id+'/preview');
 const imagePath='/figures/'+preview.questions[4].questionId+'/'+figure;
 const download=actor=>fetch(url+imagePath,{headers:{'x-dev-user-id':actor.displayName}});
 assert.equal((await download(teacher)).status,200);
 assert.equal((await download(other)).status,404);
 assert.equal((await download(early)).status,404);
 const payload=()=>({sourceType:'TEACHER_PAPER',title:'Homework',paperId:paper.id,revision:paper.revision,
  durationMinutes:10,dueAt:new Date(Date.now()+300000).toISOString(),requestKey:randomUUID()});
 await call(teacher,path,payload(),409);
 await approve();
 const original=payload();
 const catalog=await call(teacher,path);
 assert.equal(catalog.papers[0].revision,paper.revision);
 assert.ok(!JSON.stringify(catalog).includes('correctIndex'));
 await call(other,path,payload(),404);
 await call(other,'/assignments/classrooms/'+c.id,payload(),404);
 await call(early,path,payload(),403);
 for(const memberIds of [[],[m.id,bMember.id],[m.id,unapproved.id]])
  await call(teacher,path,{...payload(),memberIds},400);
 await call(teacher,path,{...payload(),dueAt:new Date(0).toISOString()},400);
 await call(teacher,path,{...payload(),revision:1},409);
 assert.equal(await db.assignment.count({where:{classroomId:a.id}}),0);
 const [x,y]=await Promise.all([1,2].map(()=>call(teacher,path,original,[200,201])));
 assert.equal(x.assignment.id,y.assignment.id);
 assert.equal(await db.assignment.count({where:{classroomId:a.id}}),1);
 await call(teacher,path,{...original,title:'Other'},409);
 const tasks=async u=>(await call(u,'/assignments/mine')).tasks;
 const start=(u,id,status=200)=>call(u,'/assignments/'+id+'/start',{},status);
 const [first]=await tasks(early),[second]=await tasks(late);
 assert.equal(first.mode,'CUSTOM');
 assert.deepEqual(await tasks(pending),[]);
 await start(third,first.id,404);
 const [active,again]=await Promise.all([1,2].map(()=>start(early,first.id,[200,201])));
 assert.equal(active.id,again.id);
 assert.equal(active.deadlineAt,original.dueAt);
 assert.equal(active.total,5);
 assert.equal(active.items[4].contentVersion,2);
 assert.deepEqual(active.items.map(({text,options})=>({text,options})),preview.questions.map(({text,options})=>({text,options})));
 assert.equal((await download(third)).status,404);
 const before=await download(early);
 assert.match(before.headers.get('cache-control'),/no-store/);
 assert.equal(before.status,200);
 assert.doesNotMatch(JSON.stringify(active),/correctIndex|explanation|materialHash|isCorrect/);
 const attempt='/attempts/'+active.id;
 await call(third,attempt,undefined,404);
 const answer={questionId:active.items[4].questionId,selectedIndex:sample[4].correctIndex};
 await call(early,attempt+'/answers',answer,200,'PATCH');
 assert.equal((await start(early,first.id)).items[4].selectedIndex,answer.selectedIndex);
 await edit(paper.questions.map(({approved,...q},i)=>i===4?{...sample[5],id:q.id}:q));
 await approve();
 await call(teacher,path,{...original,requestKey:randomUUID()},409);
 await call(teacher,'/assignments/classrooms/'+b.id,{...payload(),memberIds:[bMember.id,bMember.id]},201);
 const updated=await start(third,(await tasks(third))[0].id,201);
 assert.equal((await download(third)).status,404);
 assert.deepEqual(await (await download(early)).arrayBuffer(),await before.arrayBuffer());
 assert.equal(updated.items[4].text,sample[5].text);
 assert.equal((await start(late,second.id,201)).items[4].text,sample[4].text);
 assert.equal((await start(early,first.id)).items[4].text,sample[4].text);
 const review='/classrooms/members/'+m.id+'/results/'+active.id;
 await call(teacher,review,undefined,404);
 const [s1,s2]=await Promise.all([1,2].map(()=>call(early,attempt+'/submit',{})));
 assert.deepEqual(s1,s2);
 assert.equal(s1.score,1);
 assert.equal(s1.items[4].correctIndex,answer.selectedIndex);
 assert.equal((await call(teacher,review)).score,1);
 await call(other,review.replace(m.id,foreign.id),undefined,404);
 await call(early,attempt+'/answers',answer,409,'PATCH');
 await call(teacher,path,{...payload(),memberIds:[n.id],durationMinutes:1},201);
 assert.equal((await tasks(early)).length,1);
 const retry=(await tasks(late)).find(t=>t.id!==second.id);
 const expiring=await start(late,retry.id,201);
 assert.equal(Date.parse(expiring.deadlineAt)-Date.parse(expiring.startedAt),60000);
 await db.attempt.update({where:{id:expiring.id},data:{deadlineAt:new Date(0)}});
 await call(late,'/attempts/'+expiring.id+'/answers',answer,409,'PATCH');
 assert.equal((await start(late,retry.id)).status,'EXPIRED');
 await db.classroomStudent.update({where:{id:bMember.id},data:{approvedAt:null}});
 await call(third,'/attempts/'+updated.id,undefined,404);
 const legacyReceipt=await call(teacher,path,{subject:'math',mode:'DAILY',title:'Legacy',dueAt:original.dueAt},201);
 const legacy=(await tasks(early)).find(t=>t.mode==='DAILY');
 assert.equal((await start(early,legacy.id,201)).items.length,12);
 const history='/assignments/'+x.assignment.id+'/report';
 await call(early,history,undefined,403);
 await call(await user('PARENT'),history,undefined,403);
 const old=await call(teacher,history);
 assert.equal(old.revision,original.revision);
 assert.equal(old.counts.SUBMITTED,1);
 assert.equal(old.questions[4].correct,1);
 assert.equal((await call(teacher,history+'/'+first.id)).items[4].text,sample[4].text);
 await call(other,history,undefined,404);
 await call(other,history+'/'+first.id,undefined,404);

 const users=await Promise.all(Array.from({length:5},()=>user()));
 const members=await Promise.all(users.map(u=>join(a,u)));
 const bank=await db.question.findMany({where:{visibility:'SYSTEM',subject:'thinking'},take:10,
  select:{text:true,options:true,correctIndex:true,explanation:true}});
 await edit(bank.map((q,i)=>({...q,id:paper.questions[i]?.id})));
 await approve();
 const receipt=await call(teacher,path,{...payload(),memberIds:members.map(m=>m.id)},201);
 const report='/assignments/'+receipt.assignment.id+'/report';
 const empty=await call(teacher,report);
 assert.equal(empty.average,null);
 assert.equal(empty.questions[0].received,0);
 const ids=await Promise.all(users.map(async u=>(await tasks(u))[0].id));
 for(const [i,u] of users.slice(0,4).entries()){
  const attempt=await start(u,ids[i],201);
  if(i===3)await db.attempt.update({where:{id:attempt.id},data:{deadlineAt:new Date(0)}});
  if(i>=2)continue;
  const url='/attempts/'+attempt.id;
  for(const item of attempt.items.slice(0,i?6:8)){
   await call(u,url+'/answers',{questionId:item.questionId,selectedIndex:bank[item.ordinal].correctIndex},200,'PATCH');
  }
  await call(u,url+'/submit',{});
  await call(u,url+'/submit',{});
 }
 const result=await call(teacher,report);
 assert.deepEqual(result.counts,{SUBMITTED:2,OVERDUE:1,IN_PROGRESS:1,NOT_STARTED:1});
 assert.equal(result.completion,0.4);
 assert.equal(result.total,10);
 assert.equal(result.average,7);
 assert.equal(result.scored,2);
 assert.deepEqual(result.students.map(s=>s.score).filter(s=>s!==null).sort(),[6,8]);
 assert.equal(result.skills.reduce((sum,s)=>sum+s.received,0),20);
 assert.equal(result.skills.reduce((sum,s)=>sum+s.correct,0),14);
 assert.equal(result.skills.length,new Set(result.questions.map(q=>q.skill)).size);
 const q=result.questions[6];
 assert.deepEqual([q.correct,q.received,q.unanswered],[1,2,1]);
 const raw=await db.attempt.findMany({where:{assignmentRecipient:{assignmentId:receipt.assignment.id},status:'SUBMITTED'},include:{items:true}});
 assert.equal(raw.flatMap(a=>a.items).filter(i=>i.selectedIndex===i.snapshot.correctIndex).length/raw.length,result.average);
 await call(teacher,report+'/'+ids[2],undefined,404);
 await call(teacher,report+'/'+first.id,undefined,404);
 await db.classroomStudent.delete({where:{id:members[0].id}});
 await call(teacher,report+'/'+ids[0],undefined,404);
 const reduced=await call(teacher,report);
 assert.equal(reduced.average,6);
 assert.equal(reduced.students.length,4);
 assert.ok(!JSON.stringify(reduced).includes(users[0].displayName));
 const summary=(await call(teacher,path)).assignments.find(a=>a.id===receipt.assignment.id);
 assert.deepEqual([summary.visible,summary.submitted,summary.recipients],[4,1,undefined]);
 const job={teacherId:teacher.id,paperId:paper.id,paperRevision:paper.revision,jobType:'AI',requestConfig:{},usage:{tokens:45,calls:2},generatedCount:3};
 await db.generationJob.createMany({data:[job,{...job,createdAt:new Date(0)}].map(row=>({...row,status:'COMPLETED'}))});
 const usage='/assignments/usage?from=2001-01-01T00:00:00Z&to=2099-01-01T00:00:00Z';
 assert.deepEqual(await call(teacher,usage),{jobs:1,questions:3,calls:2,tokens:45});
 assert.equal((await call(other,usage)).jobs,0);
 const remove=(actor,id,status=200)=>call(actor,'/assignments/'+id,undefined,status,'DELETE');
 await remove(other,x.assignment.id,404);
 await remove(early,x.assignment.id,403);
 const unfinished=await start(late,second.id);
 assert.equal((await download(late)).status,200);
 assert.deepEqual(await remove(teacher,x.assignment.id),{deleted:true});
 await remove(teacher,x.assignment.id,404);
 assert.ok(!(await call(teacher,path)).assignments.some(row=>row.id===x.assignment.id));
 assert.ok(!(await tasks(early)).some(row=>row.id===first.id));
 assert.ok(!(await tasks(late)).some(row=>row.id===second.id));
 await start(late,second.id,404);
 const stopped='/attempts/'+unfinished.id;
 await call(late,stopped,undefined,404);
 await call(late,stopped+'/answers',answer,404,'PATCH');
 await call(late,stopped+'/submit',{},404);
 assert.equal((await download(late)).status,404);
 await call(teacher,history,undefined,404);
 await call(teacher,history+'/'+first.id,undefined,404);
 assert.equal((await call(teacher,review)).score,1);
 assert.equal((await call(early,attempt)).score,1);
 assert.equal((await download(early)).status,200);
 await call(teacher,path,original,409);
 await remove(teacher,legacyReceipt.assignment.id);
 await start(early,legacy.id,404);
 await remove(teacher,receipt.assignment.id);
 await start(users[4],ids[4],404);
 assert.equal((await call(teacher,base+'/'+paper.id)).status,'READY');
});

test('nested reading data uses an explicit student projection',()=>{
 const snapshot={text:'',options:[],correctIndex:0,explanation:'hidden',raw:'hidden',
  readingGroup:{id:'g',title:'',key:'hidden',passages:[{text:'',label:'',solution:'hidden'}]}};
 assert.ok(!JSON.stringify(toAttempt({items:[{snapshot}]})).includes('hidden'));
});
