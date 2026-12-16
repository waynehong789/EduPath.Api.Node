import type {Prisma} from '@prisma/client';
import {db} from './db.js';

export const snapshotOf=(q:{visibility?:string;id:string;text:string;options:unknown;correctIndex:number;explanation:string;skill:string;reviewState:string;legacyReviewStatus:string|null;inputType:string|null;readingGroup:{id:string;title:string;passages:unknown}|null})=>({
 ...(q.visibility==="PRIVATE"?{contentVersion:2}:{}),questionId:q.id,text:q.text,options:Array.isArray(q.options)?q.options.map(String):[],
 correctIndex:q.correctIndex,explanation:q.explanation,skill:q.skill,reviewState:q.reviewState,legacyReviewStatus:q.legacyReviewStatus,
 ...(q.readingGroup ? {readingGroup:{id:q.readingGroup.id,title:q.readingGroup.title,passages:q.readingGroup.passages as {label:string;text:string}[]},inputType:q.inputType} : {})
});
export type Snap=ReturnType<typeof snapshotOf> & {marks?:number};
export function publicReading(group:Snap['readingGroup']){
 return group?{id:group.id,title:group.title,passages:group.passages.map(({label,text})=>({label,text}))}:undefined;
}
function publicItem(item:{id:string;questionId:string;ordinal:number;selectedIndex:number|null;snapshot:unknown}){
 const {contentVersion,text,options,skill,inputType,readingGroup,marks}=item.snapshot as Snap;
 return {id:item.id,questionId:item.questionId,ordinal:item.ordinal,selectedIndex:item.selectedIndex,
  contentVersion,text,options,skill,inputType,marks,
  readingGroup:publicReading(readingGroup)};
}
export function toAttempt(a:{id:string;subject:string;mode:string;status:string;startedAt:Date;deadlineAt:Date;submittedAt:Date|null;score:number|null;answered:number|null;total:number;items:{id:string;questionId:string;ordinal:number;selectedIndex:number|null;snapshot:unknown;isCorrect:boolean|null}[]},review=false){
 return {id:a.id,subject:a.subject,mode:a.mode,status:a.status,startedAt:a.startedAt,deadlineAt:a.deadlineAt,submittedAt:a.submittedAt,score:a.score,answered:a.answered,total:a.total,items:a.items.map(i=>review?{...publicItem(i),correctIndex:(i.snapshot as Snap).correctIndex,explanation:(i.snapshot as Snap).explanation,isCorrect:i.isCorrect}:publicItem(i))};
}

export function visibleAttempts(membershipId?:string):Prisma.AttemptWhereInput{
 return {OR:[{assignmentRecipientId:null},{
  assignmentRecipient:{is:{membership:{is:{id:membershipId,approvedAt:{not:null}}}}},
  OR:[{status:{in:['SUBMITTED','EXPIRED']}},{assignmentRecipient:{is:{assignment:{deletedAt:null}}}}]
 }]};
}

export async function sharedAttemptReview(id: string, student: Prisma.UserWhereInput, membershipId?:string) {
 const attempt = await db.attempt.findFirst({
  where: {...visibleAttempts(membershipId),id, status: {in: ['SUBMITTED', 'EXPIRED']}, user: {is: student}},
  include: {items: {orderBy: {ordinal: 'asc'}}}
 });
 return attempt ? toAttempt(attempt, true) : null;
}
