import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';

test('without development auth, identity headers cannot replace a token',async t=>{
 Object.assign(process.env,{NODE_ENV:'test',PORT:'0',DEV_AUTH_ENABLED:'false',
  COGNITO_USER_POOL_ID:'test',COGNITO_CLIENT_ID:'test'});
 const {server}=await import('../dist/server.js');
 t.after(()=>server.close());
 if(!server.listening)await once(server,'listening');
 for(const path of ['/me','/teacher/papers','/assignments/mine']){
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api'+path,
   {headers:{'x-dev-user-id':'teacher'}});
  assert.equal(response.status,401);
 }
});
