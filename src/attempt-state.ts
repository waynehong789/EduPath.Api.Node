import type {Prisma} from '@prisma/client';
import {db} from './db.js';
import {visibleAttempts,type Snap} from './attempt-review.js';

export async function ownedAttempt(id:string,userId:string,client:Prisma.TransactionClient=db){
 return client.attempt.findFirst({where:{id,userId,...visibleAttempts()},include:{items:{orderBy:{ordinal:'asc'}}}});
}
export async function lockOwnedAttempt(tx:Prisma.TransactionClient,id:string,userId:string){
 await tx.$queryRaw`SELECT "id" FROM "Attempt" WHERE "id" = ${id} AND "userId" = ${userId} FOR UPDATE`;
 return ownedAttempt(id,userId,tx);
}
export async function finalize(id:string,userId:string,status:'SUBMITTED'|'EXPIRED'){
 return db.$transaction(async tx=>{
  const a=await lockOwnedAttempt(tx,id,userId);
  if(!a)throw Object.assign(new Error('Attempt not found'),{httpStatus:404});
  if(a.status!=='IN_PROGRESS')return a;
  const submittedAt=new Date();
  const finalStatus=a.deadlineAt<=submittedAt?'EXPIRED':status;
  const score=a.items.reduce((sum,item)=>{
   const snap=item.snapshot as Snap;
   return sum+(item.selectedIndex===snap.correctIndex?(snap.marks??1):0);
  },0);
  const answered=a.items.filter(i=>i.selectedIndex!==null).length;
  for(const item of a.items)await tx.attemptItem.update({where:{id:item.id},data:{isCorrect:item.selectedIndex!==null&&item.selectedIndex===(item.snapshot as Snap).correctIndex}});
  return tx.attempt.update({where:{id},data:{status:finalStatus,submittedAt,score,answered},include:{items:{orderBy:{ordinal:'asc'}}}});
 });
}
