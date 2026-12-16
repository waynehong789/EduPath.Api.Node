import {verifyJourney} from './paper-journey.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {db} from '../dist/db.js';
import {workOnce} from '../dist/ai-worker.js';

test('PDF owner preview, key conflicts, safe retry, correction and approval',async t=>{
 assert.equal(process.env.EDUPATH_DISPOSABLE_DB,'yes');
 assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
 Object.assign(process.env,{NODE_ENV:'test',DEV_AUTH_ENABLED:'true',PORT:'0'});
 const {server}=await import('../dist/server.js');
 t.after(async()=>{server.close();await db.$disconnect()});
 if(!server.listening)await once(server,'listening');
 const a=randomUUID(),b=randomUUID(),student=randomUUID();
 for(const name of [a,b,student])await db.user.create({data:{
  authSubject:'dev:'+name,displayName:name,role:name===student?'STUDENT':'TEACHER'}});
 async function call(path,body,status=200,actor=a,method=body?'POST':'GET'){
  const binary=Buffer.isBuffer(body);
  const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/teacher/'+path,{
   method,headers:{'x-dev-user-id':actor,'content-type':binary?'application/pdf':'application/json'},body:binary?body:JSON.stringify(body)});
  assert.equal(r.status,status,path);
  if(r.headers.get('content-type')==='image/png'){
   assert.equal(r.headers.get('cache-control'),'no-store');
   return Buffer.from(await r.arrayBuffer());
  }
  return r.json();
 }
 await call('documents',Buffer.from('bad'),400);
 await call('documents',Buffer.from('%PDF-broken'),422);
 await call('documents',Buffer.alloc(25*1024*1024+1),413);
 const data=execFileSync('python',['scripts/test_pdf_import.py','duplicate']);
 const doc=await call('documents',data,201);
 const url='documents/'+doc.id,preview=url+'/preview?page=1';
 await call(preview,undefined,403,student);
 await call(preview,undefined,404,b);
 assert.equal((await call(preview)).subarray(1,4).toString(),'PNG');
 const meta={documentId:doc.id,title:'Synthetic',subject:'math',useAI:true};
 await call('papers/from-pdf',meta,400,b);
 await call('papers/from-pdf',{...meta,end:3},400);
 const {jobId,paperId}=await call('papers/from-pdf',meta,202);
 const path='papers/'+paperId;
 const solve=async(step,input)=>{
  assert.equal(step,'solve');
  assert.deepEqual(input.questions,[{text:'What is 2 + 2?',options:['4','5']}]);
  return {answers:[{solution:'2 + 2 = 4',matches:[true,false],appropriate:true,evidence:''}]};
 };
 await workOnce(solve);
 let p=await call(path);
 assert.equal(p.questions.length,1);
 assert.equal(p.questions[0].correctIndex,null);
 assert.equal(p.questions[0].pdf.suggestion,0);
 assert.equal(p.questions[0].pdf.keys.length,2);
 await call(path+'/confirm-source',{revision:p.revision},409);
 await call(path+'/approve',{revision:p.revision},409);
 await call('jobs/'+jobId+'/retry',{},200);
 await workOnce(solve);
 p=await call(path);
 assert.equal(p.questions.length,1);
 assert.equal(await db.question.count({where:{sourceDocumentId:doc.id}}),1);
 const {pdf,answerSource,approved,...item}=p.questions[0];
 p=await call(path,{revision:p.revision,title:p.title,subject:p.subject,yearLevel:null,durationMinutes:null,
  passage:'',removedIds:[],questions:[{...item,correctIndex:0}]},200,a,'PATCH');
 assert.equal(p.questions[0].answerSource,'TEACHER_PROVIDED');
 assert.equal(p.questions[0].pdf.page,1);
 await call('jobs/'+jobId+'/retry',{},409);
 p=await call(path+'/questions/'+p.questions[0].id+'/approve',{revision:p.revision});
 assert.equal(p.pdf.checked,false);
 await call(path+'/approve',{revision:p.revision},409);
 p=await call(path+'/confirm-source',{revision:p.revision});
 p=await call(path+'/approve',{revision:p.revision});
 assert.equal(p.status,'READY');
 await verifyJourney(server,a,student,p,false);
 assert.deepEqual((await call(path+'/preview')).questions,[{text:item.text,options:item.options}]);
 const noKey=await call('papers/from-pdf',{...meta,end:1,answers:'none'},202);
 await workOnce(solve);
 const suggestion=(await call('papers/'+noKey.paperId)).questions[0];
 assert.equal(suggestion.correctIndex,0);
 assert.equal(suggestion.answerSource,'AI_GENERATED');
 const matching=await call('documents',execFileSync('python',['scripts/test_pdf_import.py','key']),201);
 const keyed=await call('papers/from-pdf',{...meta,documentId:matching.id},202);
 await workOnce(solve);
 const extracted=(await call('papers/'+keyed.paperId)).questions[0];
 assert.equal(extracted.answerSource,'PDF_EXTRACTED');
 assert.equal(extracted.correctIndex,0);
 let calls=0;
 const unexpectedAI=async()=>{calls++;throw Error('Unexpected AI request')};
 const {useAI,...local}=meta;
 await call('papers/from-pdf',{...local,useAI:'false'},400);
 const omitted=await call('papers/from-pdf',{...local,documentId:matching.id},202);
 await workOnce(unexpectedAI);
 const localPaper=await call('papers/'+omitted.paperId);
 assert.equal(localPaper.pdf.useAI,false);
 assert.equal(localPaper.questions[0].answerSource,'PDF_EXTRACTED');
 assert.equal(localPaper.questions[0].explanation,'');
 assert.equal((await call('jobs/'+omitted.jobId)).status,'COMPLETED');
 const off=await call('papers/from-pdf',{...local,useAI:false},202);
 const pending=await call('papers/'+off.paperId);
 await call('papers/'+off.paperId,{revision:pending.revision},409,a,'DELETE');
 await workOnce(unexpectedAI);
 await call('jobs/'+off.jobId+'/retry',{useAI:true});
 await workOnce(unexpectedAI);
 assert.equal(calls,0);
 const unwanted=await call('papers/'+off.paperId);
 await call('papers/'+off.paperId,{revision:unwanted.revision},200,a,'DELETE');
 await call('jobs/'+off.jobId,undefined,404);
 await call(preview);
 const fallback=await call('papers/from-pdf',{...meta,end:1},202);
 await workOnce(async()=>{throw Error('NOT_CONFIGURED')});
 const manual=await call('papers/'+fallback.paperId);
 assert.equal(manual.questions[0].correctIndex,null);
 assert.ok(manual.pdf.issues.some(s=>s.includes('AI assistance unavailable')));
 await call('documents/'+matching.id,undefined,200,a,'DELETE');
 await call(url,undefined,404,b,'DELETE');
 await call(url,undefined,200,a,'DELETE');
 await call(preview,undefined,404);
 const reading=await call('documents',execFileSync('python',['scripts/test_pdf_import.py','reading']),201);
 const imported=await call('papers/from-pdf',{title:'Reading',subject:'reading',documentId:reading.id},202);
 await workOnce(solve);
 const seen=await call('papers/'+imported.paperId+'/preview');
 assert.deepEqual(seen.readingGroup.passages.map(p=>p.text),['First paragraph.','Second paragraph.']);
 assert.equal(seen.passage,'First paragraph.\n\nSecond paragraph.');
 assert.doesNotMatch(JSON.stringify(seen),/Answers|correctIndex|explanation|documentId/);
 const links=await db.teacherPaperItem.findMany({where:{paperId:imported.paperId},include:{question:true},orderBy:{ordinal:'asc'}});
 assert.deepEqual(links.map(i=>i.question.readingGroupId),[seen.readingGroup.id,seen.readingGroup.id]);
 assert.deepEqual(links.map(i=>i.question.correctIndex),[0,1]);
 const route='papers/'+imported.paperId;
 let draft=await call(route);
 const saveAnswers=async second=>call(route,{
  revision:draft.revision,title:draft.title,subject:draft.subject,yearLevel:null,durationMinutes:null,
  passage:draft.passage,removedIds:[],
  questions:draft.questions.map(({id,text,options},index)=>({id,text,options,correctIndex:index?second:0}))
 },200,a,'PATCH');
 const review=(index,status=200)=>call(route+'/questions/'+draft.questions[index].id+'/approve',{revision:draft.revision},status);
 draft=await saveAnswers(null);
 draft=await review(0);
 assert.equal(draft.questions[0].explanation,'');
 assert.equal(draft.questions[0].approved,true);
 assert.equal(draft.pdf.checked,false);
 await review(1,400);
 draft=await saveAnswers(1);
 assert.equal(draft.questions[0].approved,true);
 draft=await review(1);
 await call(route+'/approve',{revision:draft.revision},409);
 draft=await call(route+'/confirm-source',{revision:draft.revision});
 assert.equal((await call(route+'/approve',{revision:draft.revision})).status,'READY');
 await db.uploadedDocument.update({where:{id:reading.id},data:{expiresAt:new Date(0)}});
 await call('documents/'+reading.id+'/preview?page=1',undefined,404);
 const multi=await call('documents',execFileSync('python',['scripts/test_pdf_import.py','groups']),201);
 const task=await call('papers/from-pdf',{title:'Groups',subject:'reading',documentId:multi.id},202);
 await workOnce(unexpectedAI);
 const urlGroups='papers/'+task.paperId;
 let grouped=await call(urlGroups);
 assert.deepEqual(grouped.passages,['First paragraph.','Passage 2\nSecond paragraph.\n\nContinuation.']);
 assert.deepEqual(grouped.questions.map(q=>q.passageIndex),[0,0,1]);
 const editGroups=(passages,indices,status=200)=>call(urlGroups,{
  revision:grouped.revision,title:grouped.title,subject:'reading',yearLevel:null,durationMinutes:null,
  passage:grouped.passage,passages,removedIds:[],
  questions:grouped.questions.map(({id,text,options,correctIndex},i)=>({id,text,options,correctIndex,passageIndex:indices[i]}))
 },status,a,'PATCH');
 await editGroups(grouped.passages,[0,0,2],400);
 const approveGroup=i=>call(urlGroups+'/questions/'+grouped.questions[i].id+'/approve',{revision:grouped.revision});
 for(const i of [0,1,2])grouped=await approveGroup(i);
 grouped=await editGroups(['First paragraph.','Edited second passage.'],[0,1,1]);
 assert.deepEqual(grouped.questions.map(q=>q.approved),[true,false,false]);
 const previewGroups=await call(urlGroups+'/preview');
 assert.deepEqual(previewGroups.questions.map(q=>q.readingGroup.passages[0].text),
  ['First paragraph.','Edited second passage.','Edited second passage.']);
 for(const i of [1,2])grouped=await approveGroup(i);
 grouped=await call(urlGroups+'/confirm-source',{revision:grouped.revision});
 grouped=await call(urlGroups+'/approve',{revision:grouped.revision});
 const duplicate=await call(urlGroups+'/duplicate',{revision:grouped.revision});
 assert.deepEqual(duplicate.passages,grouped.passages);
 assert.deepEqual(duplicate.questions.map(q=>q.passageIndex),[0,1,1]);
 await verifyJourney(server,a,student,grouped,false);
 await call('documents/'+multi.id,undefined,200,a,'DELETE');
});
