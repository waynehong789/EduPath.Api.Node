import type {Actor} from './auth.js';
import {db} from './db.js';

// Only accept an authenticated actor. Keep ownership in the database predicate.
export function teacherBank(actor: Actor) {
 if (actor.role !== 'TEACHER' || !actor.id) throw new Error('Teacher access required');
 const teacherId = actor.id;
 return {
  question: (id: string) => db.question.findFirst({
   where: {id, ownerId: teacherId, visibility: 'PRIVATE'}
  }),
  paper: (id: string) => db.teacherPaper.findFirst({
   where: {id, teacherId}, include: {items: {orderBy: {ordinal: 'asc'}}}
  })
 };
}
