import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db} from '../dist/db.js';

export async function verifyJourney(server, teacher, student, paper, selected){
 const base='http://127.0.0.1:'+server.address().port+'/api';
 const lookup=name=>db.user.findUniqueOrThrow({where:{authSubject:'dev:'+name}});
 const room=await db.classroom.create({data:{teacherId:(await lookup(teacher)).id,
  name:randomUUID(),joinCodeHash:randomUUID()}});
 const enrol=studentId=>db.classroomStudent.create({data:{classroomId:room.id,studentId,approvedAt:new Date()}});
 const member=await enrol((await lookup(student)).id);
 const extra=await enrol((await db.user.create({data:{authSubject:'dev:'+randomUUID(),role:'STUDENT',displayName:'Peer'}})).id);
 async function call(actor,path,body,status=200,method=body?'POST':'GET'){
  const response=await fetch(base+path,{method,headers:{'x-dev-user-id':actor,'content-type':'application/json'},
   body:JSON.stringify(body)});
  assert.equal(response.status,status,path);
  return response.json();
 }
 function safe(data){
  assert.doesNotMatch(JSON.stringify(data),/correctIndex|explanation|isCorrect|validationResult|documentId|storageKey|answerSource/i);
  return data;
 }
 const {assignment}=await call(teacher,'/assignments/classrooms/'+room.id,{
  title:'Regression',sourceType:'TEACHER_PAPER',paperId:paper.id,revision:paper.revision,
  requestKey:randomUUID(),durationMinutes:10,dueAt:new Date(Date.now()+600000).toISOString(),
  ...(selected?{memberIds:[member.id]}:{})
 },201);
 const recipients=await db.assignmentRecipient.findMany({where:{assignmentId:assignment.id}});
 assert.deepEqual(new Set(recipients.map(r=>r.membershipId)),new Set(selected?[member.id]:[member.id,extra.id]));
 const recipient=recipients.find(r=>r.membershipId===member.id);
 const task=safe(await call(student,'/assignments/mine')).tasks.find(t=>t.id===recipient.id);
 assert.ok(task);
 const start='/assignments/'+task.id+'/start';
 const active=safe(await call(student,start,{},201));
 assert.equal(active.items.length,paper.questions.length);
 if(paper.passages){
  assert.deepEqual(active.items.map(item=>item.readingGroup.passages.map(part=>part.text).join('\n\n')),
   paper.questions.map(q=>paper.passages[q.passageIndex]));
 }
 const path='/attempts/'+active.id;
 const selectedIndex=paper.questions[0].correctIndex;
 safe(await call(student,path+'/answers',{questionId:active.items[0].questionId,selectedIndex},200,'PATCH'));
 assert.equal(safe(await call(student,start,{})).items[0].selectedIndex,selectedIndex);
 assert.equal((await call(student,path+'/submit',{})).score,1);
 assert.equal((await call(student,path)).items[0].correctIndex,selectedIndex);
 assert.equal((await call(teacher,'/classrooms/members/'+member.id+'/results/'+active.id)).score,1);
 if(selected){
  const exam={subject:'math',mode:'FULL'};
  const full=safe(await call(student,'/attempts',exam,201));
  const url='/attempts/'+full.id;
  safe(await call(student,url+'/answers',{questionId:full.items[0].questionId,selectedIndex:0},200,'PATCH'));
  const resumed=safe(await call(student,'/attempts',exam));
  assert.equal(resumed.id,full.id);
  assert.equal(resumed.items[0].selectedIndex,0);
  const result=await call(student,url+'/submit',{});
  assert.equal(result.score,Number(result.items[0].correctIndex===0));
  assert.ok((await call(student,'/me/results')).results.some(r=>r.id===full.id));
 }
}
