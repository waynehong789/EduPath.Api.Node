import {verifyJourney} from './paper-journey.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {db} from '../dist/db.js';
import {workOnce} from '../dist/ai-worker.js';
import {generateBatch,openAI} from '../dist/ai-provider.js';
import {createProvider,providerSettings} from '../dist/providers.js';

// Synthetic test records only. No live provider or released bank items.
const fixture=n=>({text:n+' + 1',options:[1,2,3,4].map(i=>String(n+i)),
 correctIndex:0,explanation:n+' + 1 = '+(n+1),skill:'addition',difficulty:'Easy'});
const solved={solution:'Add one to the first operand.',matches:[true,false,false,false],appropriate:true,evidence:''};
const answer=(step,input)=>step==='solve'?{answers:input.questions.map(()=>solved)}:{valid:input.questions.map(()=>true)};
const good=(step,input)=>step==='generate'?{questions:Array.from({length:input.count},(_,i)=>fixture(input.excluded.length+i+1)),passage:''}:answer(step,input);
const config={subject:'math',questionCount:1,difficulty:'Mixed',questionType:'MULTIPLE_CHOICE'};

test('provider selection, structured generation and credential separation',async t=>{
 const saved={...process.env};
 t.after(()=>{process.env=saved});
 Object.assign(process.env,{OPENAI_API_KEY:'openai-test',GEMINI_API_KEY:'gemini-test',
  OLLAMA_BASE_URL:'http://127.0.0.1:11434',GEMINI_MODEL:'fixture-g',OLLAMA_MODEL:'fixture-o'});
 delete process.env.AI_PROVIDER;
 assert.equal(providerSettings().provider,'openai');
 process.env.AI_PROVIDER='unknown';
 assert.throws(providerSettings,/AI_PROVIDER/);
 assert.throws(()=>createProvider('invalid','test'),/INVALID_PROVIDER/);
 const usage={calls:0,tokens:0};
 let selected;
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  const body=JSON.parse(init.body);
  assert.equal(init.redirect,'error');
  const step=['generate','solve','audit'][(usage.calls-1)%3];
  if(selected==='gemini'){
   assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/fixture-g:generateContent');
   assert.equal(init.headers['x-goog-api-key'],'gemini-test');
   assert.ok(!init.headers.Authorization);
   assert.equal(body.generationConfig.responseJsonSchema.type,'object');
   const text=JSON.stringify(good(step,JSON.parse(body.contents[0].parts[0].text)));
   return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text}]}}],usageMetadata:{totalTokenCount:10}});
  }
  assert.equal(url,'http://127.0.0.1:11434/api/chat');
  assert.deepEqual(Object.keys(init.headers),['Content-Type']);
  assert.equal(body.model,'fixture-o');
  assert.equal(body.format.type,'object');
  assert.equal(body.stream,false);
  const content=JSON.stringify(good(step,JSON.parse(body.messages[1].content)));
  return Response.json({done:true,message:{content},prompt_eval_count:7,eval_count:3});
 });
 for(selected of ['gemini','ollama']){
  process.env.AI_PROVIDER=selected;
  const {provider,model}=providerSettings();
  assert.equal((await generateBatch(config,1,[],'',createProvider(provider,model),usage)).length,1);
 }
 assert.deepEqual(usage,{calls:6,tokens:60});
 process.env.OLLAMA_BASE_URL='https://example.com';
 delete process.env.GEMINI_API_KEY;
 for(const p of ['gemini','ollama'])await assert.rejects(createProvider(p,'test')('generate',{},usage),/NOT_CONFIGURED/);
 globalThis.fetch.mock.mockImplementation(async(url,init)=>{
  assert.equal(url,'https://api.openai.com/v1/chat/completions');
  assert.equal(init.headers.Authorization,'Bearer openai-test');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'{}'}}]});
 });
 await createProvider(undefined,'legacy')('generate',{},usage);
});

test('structured transport and independent validation',async t=>{
 const old=process.env.OPENAI_API_KEY;
 process.env.OPENAI_API_KEY='fixture';
 t.after(()=>{if(old)process.env.OPENAI_API_KEY=old;else delete process.env.OPENAI_API_KEY});
 const steps=[];
 t.mock.method(globalThis,'fetch',async (url,init)=>{
  const body=JSON.parse(init.body),data=JSON.parse(body.messages[1].content);
  const step=body.response_format.json_schema.name;
  steps.push(step);
  assert.equal(body.store,false);
  assert.equal(body.response_format.json_schema.strict,true);
  assert.equal(body.response_format.json_schema.schema.additionalProperties,false);
  if(step==='solve')assert.deepEqual(Object.keys(data.questions[0]).sort(),['options','text']);
  assert.doesNotMatch(init.body,/private title|teacherId|targetId/);
  return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(good(step,data))}}],usage:{total_tokens:12}});
 });
 const usage={tokens:0,calls:0};
 const batch=await generateBatch({...config,title:'private title',targetId:'test'},1,[],'',openAI('test'),usage);
 assert.equal(batch.length,1);
 assert.deepEqual(steps,['generate','solve','audit']);
 assert.equal(usage.tokens,36);
 for(const [code,expected] of [['credit_balance_exhausted','QUOTA_EXHAUSTED'],['rate_limit_exceeded','HTTP_429']]){
  globalThis.fetch.mock.mockImplementation(async()=>Response.json({error:{code}},{status:429}));
  await assert.rejects(openAI('test')('generate',{},usage),{message:expected});
 }
});

test('reject ambiguous solutions, unsupported reading claims and faulty explanations',async()=>{
 for(const fail of ['ambiguous','evidence','audit','wrong']){
  const provider=(step,data)=>{
   if(step==='generate')return {passage:'Sample',questions:[fixture(1)]};
   if(step==='solve')return {answers:[{...solved,evidence:fail==='evidence'?'missing':'Sample',
    matches:fail==='ambiguous'?[true,true,false,false]:fail==='wrong'?[false,true,false,false]:solved.matches}]};
   return {valid:[fail!=='audit']};
  };
  assert.deepEqual(await generateBatch({...config,subject:'reading'},1,[],'',provider,{}),[]);
 }
});

test('persistent AI jobs, partial recovery, isolation and cancellation',async t=>{
 assert.equal(process.env.EDUPATH_DISPOSABLE_DB,'yes');
 assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
 Object.assign(process.env,{NODE_ENV:'test',DEV_AUTH_ENABLED:'true',PORT:'0'});
 const {server}=await import('../dist/server.js');
 t.after(async()=>{server.close();await db.$disconnect()});
 if(!server.listening)await once(server,'listening');
 const endpoint='http://127.0.0.1:'+server.address().port+'/api/me';
 const log=t.mock.method(console,'error',()=>{});
 const malformed=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:'{"private-marker":'});
 assert.equal(malformed.status,400);
 assert.doesNotMatch(await malformed.text(),/private-marker/);
 assert.equal(log.mock.callCount(),0);
 log.mock.restore();
 const a=randomUUID(),b=randomUUID(),student=randomUUID();
 for(const name of [a,b,student])await db.user.create({data:{
  authSubject:'dev:'+name,displayName:name,role:name===student?'STUDENT':'TEACHER'}});
 async function call(path,body,status=200,actor=a,method=body?'POST':'GET'){
  const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/teacher/'+path,{
   method,headers:{'x-dev-user-id':actor,'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await r.json();
  assert.equal(r.status,status,path+' '+data.error);
  return data;
 }
 for(const questionCount of [0,51,1.5])await call('papers/generate',{subject:'math',questionCount},400);
 await call('papers/generate',config,403,student);
 await call('papers/generate',{...config,provider:'gemini'},400);
 const {jobId,paperId}=await call('papers/generate',{subject:'math',questionCount:20},202);
 const job='jobs/'+jobId,paper='papers/'+paperId;
 const queued=await db.generationJob.findUniqueOrThrow({where:{id:jobId}});
 assert.equal(queued.requestConfig.provider,providerSettings().provider);
 assert.equal(queued.model,providerSettings().model);
 await call(job,undefined,404,b);
 await call(job+'/cancel',{},404,b);
 assert.equal((await call(paper)).jobId,jobId);
 const requests=[];
 let next=1;
 const faulty=async(step,input)=>{
  if(step!=='generate')return answer(step,input);
  requests.push(input.count);
  const questions=Array.from({length:input.count},()=>fixture(next++));
  if(requests.length===2){
   questions[0].correctIndex=1;
   questions[1]=fixture(1);
   questions[2].options=['A','A','B','C'];
  }
  return {passage:'',questions};
 };
 assert.deepEqual((await Promise.all([workOnce(faulty),workOnce(faulty)])).sort(),[false,true]);
 assert.equal((await call(job)).generatedCount,10);
 await workOnce(faulty);
 const before=await call(paper);
 assert.equal(before.questions.length,17);
 await workOnce(faulty);
 assert.deepEqual(requests,[10,10,3]);
 assert.equal((await call(job)).status,'COMPLETED');
 let draft=await call(paper);
 assert.equal(draft.status,'DRAFT');
 assert.equal(new Set(draft.questions.map(q=>q.text)).size,20);
 assert.deepEqual(draft.questions.slice(0,17),before.questions);
 assert.ok(draft.questions.every(q=>!q.approved));
 await call(paper+'/approve',{revision:draft.revision},400);
 const q=draft.questions[0];
 draft=await call(paper+'/questions/'+q.id+'/approve',{revision:draft.revision});
 const replacement=await call(paper+'/questions/'+q.id+'/regenerate',{revision:draft.revision},202);
 await workOnce((step,input)=>step==='generate'?{questions:[fixture(99)],passage:''}:answer(step,input));
 const after=await call(paper);
 assert.equal((await call('jobs/'+replacement.jobId)).status,'COMPLETED');
 assert.equal(after.questions[0].approved,false);
 assert.notEqual(after.questions[0].id,q.id);
 assert.deepEqual(after.questions.slice(1),draft.questions.slice(1));
 const partial=await call('papers/generate',{subject:'math',questionCount:2},202);
 const path='jobs/'+partial.jobId;
 await workOnce((step,input)=>step==='generate'?{questions:[fixture(1)],passage:''}:answer(step,input));
 await workOnce(()=>({bad:true}));
 await workOnce(()=>{throw new DOMException('timeout','TimeoutError')});
 const failed=await call(path);
 assert.equal(failed.errorCode,'TIMEOUT');
 assert.equal(failed.status,'PARTIALLY_COMPLETED');
 assert.equal(failed.generatedCount,1);
 await call(path+'/retry',{});
 await db.generationJob.update({where:{id:partial.jobId},data:{status:'PROCESSING',leaseUntil:new Date(0)}});
 await workOnce(good);
 assert.equal((await call(path)).generatedCount,2);
 const cancel=await call('papers/generate',config,202);
 const late=await workOnce(async(step,input)=>{
  if(step==='generate'){
   const done=await call('jobs/'+cancel.jobId+'/cancel',{});
   await call('papers/'+cancel.paperId,{revision:done.paperRevision,title:'Teacher edit',subject:'math',
    yearLevel:null,durationMinutes:30,questions:[],removedIds:[],passage:''},200,a,'PATCH');
  }
  return good(step,input);
 });
 assert.ok(late);
 const edited=await call('papers/'+cancel.paperId);
 assert.equal(edited.title,'Teacher edit');
 assert.equal(edited.questions.length,0);
 await call('jobs/'+cancel.jobId+'/retry',{},409);
 const reading=await call('papers/generate',{subject:'reading',questionCount:11},202);
 const thinking=await call('papers/generate',{subject:'thinking',questionCount:1},202);
 await call('papers/generate',config,429);
 await call('jobs/'+thinking.jobId+'/cancel',{});
 const reader=(step,input)=>{
  if(step==='generate')return {...good(step,input),passage:'Shared fixture'};
  if(step==='solve')return {answers:input.questions.map(()=>({...solved,evidence:'fixture'}))};
  return answer(step,input);
 };
 await workOnce(reader);
 await workOnce(reader);
 const linked=await call('papers/'+reading.paperId);
 assert.equal(linked.passage,'Shared fixture');
 assert.equal(linked.questions.length,11);
 const groups=await db.question.findMany({where:{id:{in:linked.questions.map(q=>q.id)}},select:{readingGroupId:true}});
 assert.equal(new Set(groups.map(g=>g.readingGroupId)).size,1);
 const stale=await call('papers/generate',config,202);
 await workOnce(async(step,input)=>{
  if(step==='generate'){
   await db.generationJob.update({where:{id:stale.jobId},data:{leaseUntil:new Date(0)}});
   await workOnce(good);
  }
  return good(step,input);
 });
 assert.equal((await call('papers/'+stale.paperId)).questions.length,1);
 assert.equal((await call('jobs/'+stale.jobId)).status,'COMPLETED');
 const quota=await call('papers/generate',config,202);
 const {GenerationError}=await import('../dist/ai-provider.js');
 await workOnce(()=>{throw new GenerationError('QUOTA_EXHAUSTED')});
 const exhausted=await call('jobs/'+quota.jobId);
 assert.equal(exhausted.status,'FAILED');
 assert.equal(exhausted.retryCount,0);
 assert.equal(exhausted.errorCode,'QUOTA_EXHAUSTED');
 await call('jobs/'+quota.jobId+'/retry',{});
 await workOnce(good);
 assert.equal((await call('jobs/'+quota.jobId)).status,'COMPLETED');
 const route='papers/'+quota.paperId;
 let recovered=await call(route);
 for(const question of recovered.questions)
  recovered=await call(route+'/questions/'+question.id+'/approve',{revision:recovered.revision});
 recovered=await call(route+'/approve',{revision:recovered.revision});
 await verifyJourney(server,a,student,recovered,true);
 const outage=await call('papers/generate',config,202);
 await workOnce(()=>{throw new GenerationError('HTTP_503')});
 const waiting=await call('jobs/'+outage.jobId);
 assert.equal(waiting.errorCode,'HTTP_503');
 assert.equal(waiting.generatedCount,0);
 await workOnce(good);
 assert.equal((await call('jobs/'+outage.jobId)).status,'COMPLETED');
 assert.equal((await call('papers/'+outage.paperId)).questions.length,1);
});
