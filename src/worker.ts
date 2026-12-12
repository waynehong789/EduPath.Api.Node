import 'dotenv/config';
import {setTimeout as delay} from 'node:timers/promises';
import {purgePdf} from './pdf.js';
import {workOnce} from './ai-worker.js';
import {db} from './db.js';

let running=true,lastCleanup=0;
process.on('SIGTERM',()=>{running=false});
process.on('SIGINT',()=>{running=false});
console.log('AI worker ready. Provider and model are selected per job.');
while(running){
 try{
  if(Date.now()-lastCleanup>3600000){lastCleanup=Date.now();await purgePdf()}
  if(!await workOnce())await delay(1500);
 }catch{
  console.error('Generation worker failed. Check database connectivity and migrations.');
  await delay(5000);
 }
}
await db.$disconnect();
