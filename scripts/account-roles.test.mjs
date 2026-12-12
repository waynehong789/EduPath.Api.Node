import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import 'dotenv/config';
import {PrismaClient} from '@prisma/client';

test('authenticated account registration and role boundaries', {timeout: 30000}, async t => {
 const database = new URL(process.env.DATABASE_URL);
 assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname), 'Use a migrated local database');
 const db = new PrismaClient();
 const prefix = `roles-${randomUUID().slice(0, 12)}`;
 const port = 4401;
 const api = spawn(process.execPath, ['dist/server.js'], {
  env: {...process.env, NODE_ENV: 'test', DEV_AUTH_ENABLED: 'true', PORT: String(port)}
 });
 const base = `http://127.0.0.1:${port}/api`;
 const call = (id, path, body, headers = {}, method = body === undefined ? 'GET' : 'POST') => fetch(base + path, {
  method,
  headers: {'x-dev-user-id': `${prefix}-${id}`, 'Content-Type': 'application/json', ...headers},
  body: JSON.stringify(body)
 });

 try {
  await new Promise((resolve, reject) => {
   api.once('error', reject);
   api.once('exit', code => reject(new Error(`API exited with code ${code}`)));
   api.stdout.on('data', data => {
    if (String(data).includes(`API on ${port}`)) resolve();
   });
  });

  for (const role of ['STUDENT', 'TEACHER', 'PARENT']) {
   const {user: pending} = await (await call(role, '/me')).json();
   assert.equal(pending.role, null);
   assert.equal((await call(role, '/me/results')).status, 403);
   assert.equal((await call(role, '/me/register', {role: 'ADMIN', displayName: role})).status, 400);
   assert.equal((await call(role, '/me/register', {role, displayName: role, userId: pending.id})).status, 400);
   const profile = {role, displayName: ` ${role} `};
   assert.equal((await call(role, '/me/register', profile)).status, 200);
   assert.equal((await call(role, '/me/register', profile)).status, 200);
   assert.equal((await call(role, '/me/register', {role, displayName: 'Replacement'})).status, 409);
   const {user: saved} = await (await call(role, '/me', undefined, {'x-role': 'ADMIN'})).json();
   assert.deepEqual(saved, {...pending, role, displayName: role});
   assert.equal((await call(role, '/me/results')).status, role === 'STUDENT' ? 200 : 403);
   if (role !== 'STUDENT') {
    assert.equal((await call(role, '/attempts', {mode: 'FULL'})).status, 403);
    assert.equal((await call(role, '/attempts/example')).status, 403);
   }
  }

  const existing = await db.user.create({data: {
   authSubject: `dev:${prefix}-existing`, displayName: 'Existing student', role: 'STUDENT'
  }});
  const {user: retained} = await (await call('existing', '/me')).json();
  assert.equal(retained.id, existing.id);
  assert.equal(retained.role, 'STUDENT');
  assert.equal((await call('existing', '/me/register', {role: 'TEACHER', displayName: 'Replacement'})).status, 409);

  await call('race', '/me');
  const contenders = [{role: 'PARENT', displayName: 'Parent'}, {role: 'TEACHER', displayName: 'Teacher'}];
  const responses = await Promise.all(contenders.map(profile => call('race', '/me/register', profile)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const {user: winner} = await (await call('race', '/me')).json();
  assert.equal(winner.role, contenders[responses.findIndex(r => r.ok)].role);

  await t.test('each registered role can edit only its own display name', async () => {
   for (const role of ['STUDENT', 'PARENT', 'TEACHER']) {
    const {user: before} = await (await call(role, '/me')).json();
    const patch = body => call(role, '/me/profile', body, {}, 'PATCH');
    assert.equal((await patch({displayName: '   '})).status, 400);
    assert.equal((await patch({displayName: 'x'.repeat(81)})).status, 400);
    assert.equal((await patch({displayName: 'Another user', userId: 'someone-else'})).status, 400);
    assert.equal((await patch({displayName: 'New name', role: 'ADMIN'})).status, 400);
    const response = await patch({displayName: ` ${role} profile `});
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).user, {id: before.id, role, displayName: `${role} profile`});
    assert.equal((await (await call(role, '/me')).json()).user.displayName, `${role} profile`);
   }
   assert.equal((await call('pending-profile', '/me/profile', {displayName: 'Pending'}, {}, 'PATCH')).status, 403);
  });

  const submittedId = `${prefix}-submitted`;
  const activeId = `${prefix}-active`;
  const otherAttemptId = `${prefix}-other-attempt`;
  await t.test('student-approved family links share completed answer reviews', async () => {
   const {user: student} = await (await call('STUDENT', '/me')).json();
   for (const [id, role] of [['other-student', 'STUDENT'], ['other-parent', 'PARENT']]) {
    assert.equal((await call(id, '/me/register', {role, displayName: id})).status, 200);
   }
   const {user: otherStudent} = await (await call('other-student', '/me')).json();
   const submittedAt = new Date();
   await db.attempt.createMany({data: [
    {id: submittedId, userId: student.id, mode: 'FULL', status: 'SUBMITTED', deadlineAt: submittedAt, submittedAt, score: 7, total: 10},
    {id: activeId, userId: student.id, mode: 'DAILY', deadlineAt: submittedAt, total: 12},
    {id: otherAttemptId, userId: otherStudent.id, mode: 'REVISION', status: 'SUBMITTED', deadlineAt: submittedAt, submittedAt, score: 15, total: 15}
   ]});
   const question = await db.question.findFirstOrThrow({where: {subject: 'math'}});
   await db.attemptItem.create({data: {
    attemptId: submittedId, questionId: question.id, ordinal: 0, selectedIndex: 1, isCorrect: false,
    snapshot: {questionId: question.id, text: 'Archived question', options: ['Archived correct', 'Archived choice'],
     correctIndex: 0, explanation: 'Archived explanation', skill: 'test', reviewState: 'APPROVED', legacyReviewStatus: null}
   }});

   const invite = () => call('STUDENT', '/family/invites', {}).then(r => r.json());
   const requestLink = (parent, code) => call(parent, '/family/links', {code});
   assert.equal((await call('PARENT', '/family/invites', {})).status, 403);
   assert.equal((await call('TEACHER', '/family/links')).status, 403);
   const expired = await invite();
   await db.parentInvite.updateMany({where: {studentId: student.id}, data: {expiresAt: new Date(0)}});
   assert.equal((await requestLink('PARENT', expired.code)).status, 400);

   const {code} = await invite();
   assert.equal((await requestLink('STUDENT', code)).status, 403);
   const redemptions = await Promise.all([requestLink('PARENT', code), requestLink('other-parent', code)]);
   assert.deepEqual(redemptions.map(r => r.status).sort(), [201, 400]);
   const parent = redemptions[0].ok ? 'PARENT' : 'other-parent';
   const outsider = parent === 'PARENT' ? 'other-parent' : 'PARENT';
   const {id, approved} = await redemptions.find(r => r.ok).json();
   assert.equal(approved, false);
   const path = `/family/links/${id}`;
   const reviewPath = path + '/results/' + submittedId;
   assert.equal((await requestLink(parent, code)).status, 400);
   assert.equal((await call(parent, path + '/results')).status, 404);
   assert.equal((await call(parent, reviewPath)).status, 404);
   const {links: pending} = await (await call(parent, '/family/links')).json();
   assert.deepEqual(pending, [{id, approved: false, displayName: null}]);
   assert.equal((await call(parent, path + '/approve', {})).status, 403);
   assert.equal((await call('other-student', path + '/approve', {})).status, 404);
   assert.equal((await call('STUDENT', path + '/approve', {})).status, 200);
   assert.equal((await call('STUDENT', path + '/approve', {})).status, 200);
   assert.equal((await call(outsider, path + '/results')).status, 404);
   assert.equal((await call(outsider, path, undefined, {}, 'DELETE')).status, 404);
   const {results} = await (await call(parent, path + '/results')).json();
   assert.deepEqual(results, [{id: submittedId, subject: 'math', mode: 'FULL', score: 7, total: 10, submittedAt: submittedAt.toISOString()}]);
   const review = await call(parent, reviewPath);
   assert.equal(review.status, 200);
   assert.equal(review.headers.get('cache-control'), 'no-store');
   const {items: [answer]} = await review.json();
   assert.equal(answer.options[answer.selectedIndex], 'Archived choice');
   assert.equal(answer.options[answer.correctIndex], 'Archived correct');
   assert.equal(answer.explanation, 'Archived explanation');
   assert.equal(answer.isCorrect, false);
   assert.equal((await call(outsider, reviewPath)).status, 404);
   assert.equal((await call(parent, path + '/results/' + activeId)).status, 404);
   assert.equal((await call(parent, path + '/results/' + otherAttemptId)).status, 404);
   assert.equal((await call('STUDENT', path, undefined, {}, 'DELETE')).status, 200);
   assert.equal((await call(parent, path + '/results')).status, 404);
   assert.equal((await call(parent, reviewPath)).status, 404);

   const newInvite = await invite();
   const {id: newId} = await (await requestLink(parent, newInvite.code)).json();
   assert.notEqual(newId, id);
   assert.equal((await call(parent, `/family/links/${newId}`, undefined, {}, 'DELETE')).status, 200);
  });
  await t.test('classroom approval and results are scoped to the owning teacher', async () => {
   const {user: student} = await (await call('STUDENT', '/me')).json();
   const firstVisit = await call('STUDENT', '/classrooms');
   assert.equal(firstVisit.status, 200);
   assert.deepEqual(await firstVisit.json(), {memberships: []});
   assert.equal((await call('other-teacher', '/me/register', {role: 'TEACHER', displayName: 'Other teacher'})).status, 200);
   assert.equal((await call('PARENT', '/classrooms')).status, 403);
   assert.equal((await call('STUDENT', '/classrooms', {name: 'Invalid owner'})).status, 403);
   const create = await call('TEACHER', '/classrooms', {name: ' Maths class '});
   assert.equal(create.status, 201);
   const {classroom, code} = await create.json();
   assert.equal(classroom.name, 'Maths class');
   const rotatePath = `/classrooms/${classroom.id}/code`;
   assert.equal((await call('other-teacher', rotatePath, {})).status, 404);
   const rotated = await (await call('TEACHER', rotatePath, {})).json();
   assert.equal((await call('STUDENT', '/classrooms/join', {code})).status, 400);
   const requests = await Promise.all([
    call('STUDENT', '/classrooms/join', {code: rotated.code}),
    call('STUDENT', '/classrooms/join', {code: rotated.code.toLowerCase()})
   ]);
   const [first, second] = await Promise.all(requests.map(response => response.json()));
   assert.deepEqual(first, second);
   const {id, approvedAt} = first.membership;
   assert.equal(approvedAt, null);
   const path = `/classrooms/members/${id}`;
   const reviewPath = path + '/results/' + submittedId;
   assert.equal((await call('TEACHER', path + '/results')).status, 404);
   assert.equal((await call('TEACHER', reviewPath)).status, 404);
   assert.equal((await call('other-teacher', path + '/approve', {})).status, 404);
   assert.equal((await call('STUDENT', path + '/approve', {})).status, 403);
   assert.equal((await call('TEACHER', path + '/approve', {})).status, 200);
   assert.equal((await call('TEACHER', path + '/approve', {})).status, 200);
   assert.equal((await call('other-teacher', path + '/results')).status, 404);
   const {classrooms} = await (await call('TEACHER', '/classrooms')).json();
   assert.equal(classrooms[0].members[0].student.displayName, student.displayName);
   const {memberships} = await (await call('STUDENT', '/classrooms')).json();
   assert.equal(memberships[0].id, id);
   assert.ok(memberships[0].approvedAt);
   const {results} = await (await call('TEACHER', path + '/results')).json();
   assert.equal(results.length, 1);
   assert.deepEqual(Object.keys(results[0]).sort(), ['id', 'mode', 'score', 'subject', 'submittedAt', 'total']);
   assert.equal(results[0].score, 7);
   const review = await call('TEACHER', reviewPath);
   assert.equal(review.status, 200);
   assert.equal((await review.json()).items[0].text, 'Archived question');
   assert.equal((await call('other-teacher', reviewPath)).status, 404);
   assert.equal((await call('TEACHER', path + '/results/' + activeId)).status, 404);
   assert.equal((await call('TEACHER', path + '/results/' + otherAttemptId)).status, 404);
   assert.equal((await call('other-student', path, undefined, {}, 'DELETE')).status, 404);
   assert.equal((await call('STUDENT', path, undefined, {}, 'DELETE')).status, 200);
   assert.equal((await call('TEACHER', path + '/results')).status, 404);
   assert.equal((await call('TEACHER', reviewPath)).status, 404);
   const {membership} = await (await call('STUDENT', '/classrooms/join', {code: rotated.code})).json();
   assert.equal(membership.approvedAt, null);
   assert.equal((await call('TEACHER', `/classrooms/members/${membership.id}`, undefined, {}, 'DELETE')).status, 200);
  });
  await t.test('seeded subject practice keeps reading groups together and protects answer keys', async () => {
   for (const id of ['practice-student', 'practice-outsider']) {
    assert.equal((await call(id, '/me/register', {role: 'STUDENT', displayName: id})).status, 200);
   }
   const student = 'practice-student';
   const {tests} = await (await call(student, '/tests')).json();
   for (const subject of ['thinking', 'reading']) {
    const entry = tests.find(test => test.subject === subject);
    assert.ok(entry?.count, 'Run npm run db:seed before testing subject practice');
    const body = {subject, mode: 'DAILY'};
    const started = await call(student, '/attempts', body);
    assert.equal(started.status, 201);
    const attempt = await started.json();
    assert.equal(attempt.subject, subject);
    assert.equal(attempt.items.length, entry.count);
    assert.ok(attempt.items.every(item => !('correctIndex' in item) && !('explanation' in item)));
    if (subject === 'reading') {
     assert.ok(attempt.items.every(item => item.readingGroup?.passages.length));
     const groups = [...new Set(attempt.items.map(item => item.readingGroup.id))];
     for (const id of groups) {
      const ordered = await db.question.findMany({where: {readingGroupId: id}, orderBy: {readingOrdinal: 'asc'}, select: {id: true}});
      assert.deepEqual(attempt.items.filter(item => item.readingGroup.id === id).map(item => item.questionId), ordered.map(item => item.id));
     }
    }
    const path = `/attempts/${attempt.id}`;
    const item = attempt.items[0];
    const correct = await db.question.findUniqueOrThrow({where: {id: item.questionId}});
    const answer = selectedIndex => ({questionId: item.questionId, selectedIndex});
    assert.equal((await call('practice-outsider', path)).status, 404);
    assert.equal((await call(student, path + '/answers', answer(item.options.length), {}, 'PATCH')).status, 400);
    assert.equal((await call(student, path + '/answers', answer(correct.correctIndex), {}, 'PATCH')).status, 200);
    const resumed = await (await call(student, '/attempts', body)).json();
    assert.equal(resumed.id, attempt.id);
    assert.equal(resumed.items[0].selectedIndex, correct.correctIndex);
    const graded = await (await call(student, path + '/submit', {})).json();
    assert.equal(graded.score, 1);
    assert.equal(graded.items[0].correctIndex, correct.correctIndex);
   }
   const {results} = await (await call(student, '/me/results')).json();
   assert.deepEqual(results.map(result => result.subject).sort(), ['reading', 'thinking']);
  });
  await t.test('writing drafts persist privately and submitted responses are locked', async () => {
   const student = 'practice-student';
   const outsider = 'practice-outsider';
   const {writingPrompts} = await (await call(student, '/tests')).json();
   assert.ok(writingPrompts >= 3);
   assert.equal((await call('TEACHER', '/writing')).status, 403);
   const read = async id => (await (await call(id, '/writing')).json()).prompts.find(prompt => prompt.id === 'W01');
   assert.equal((await read(student)).response, null);
   const draftPath = '/writing/W01/draft';
   const submitPath = '/writing/W01/submit';
   assert.equal((await call(student, submitPath, {text: '  '})).status, 400);
   assert.equal((await call(student, draftPath, {text: 'Draft', userId: 'another-user'}, {}, 'PUT')).status, 400);
   assert.equal((await call(student, draftPath, {text: 'My first paragraph.'}, {}, 'PUT')).status, 200);
   assert.equal((await read(student)).response.text, 'My first paragraph.');
   assert.equal((await read(outsider)).response, null);
   const final = {text: 'My completed response.'};
   const submitted = await call(student, submitPath, final);
   assert.equal(submitted.status, 200);
   const saved = (await submitted.json()).response;
   assert.ok(saved.submittedAt);
   assert.deepEqual((await (await call(student, submitPath, final)).json()).response, saved);
   assert.equal((await call(student, draftPath, {text: 'Late edit'}, {}, 'PUT')).status, 409);
   assert.equal((await call(student, submitPath, {text: 'Another response'})).status, 409);
   assert.deepEqual((await read(student)).response, saved);
  });
  await t.test('teachers assign a frozen paper and track only the assigned attempts', async () => {
   const teacher = 'TEACHER';
   const students = ['practice-student', 'practice-outsider'];
   const create = await call(teacher, '/classrooms', {name: 'Assignment classroom'});
   const {classroom, code} = await create.json();
   assert.equal(create.status, 201);
   const memberIds = [];
   for (const student of students) {
    const {membership} = await (await call(student, '/classrooms/join', {code})).json();
    memberIds.push(membership.id);
   }
   const path = `/assignments/classrooms/${classroom.id}`;
   const dueAt = new Date(Date.now() + 120000).toISOString();
   const input = {title: 'Complete this maths practice', subject: 'math', mode: 'DAILY', dueAt};
   assert.equal((await call('other-teacher', path, input)).status, 404);
   assert.equal((await call('other-teacher', path)).status, 404);
   assert.equal((await call(students[0], path, input)).status, 403);
   assert.equal((await call('PARENT', '/assignments/mine')).status, 403);
   assert.equal((await call(teacher, path, input)).status, 400);
   for (const id of memberIds) assert.equal((await call(teacher, `/classrooms/members/${id}/approve`, {})).status, 200);
   assert.equal((await call(teacher, path, {...input, memberIds: ['unknown']})).status, 400);
   assert.equal((await call(teacher, path, {...input, dueAt: new Date(0).toISOString()})).status, 400);
   const classTask = await call(teacher, path, input);
   assert.equal(classTask.status, 201);
   const {assignment: all} = await classTask.json();
   const personal = await call(teacher, path, {...input, title: 'Individual practice', memberIds: [memberIds[0]]});
   assert.equal(personal.status, 201);
   const {assignment: single} = await personal.json();
   const tasks = async student => (await (await call(student, '/assignments/mine')).json()).tasks;
   const mine = await tasks(students[0]);
   const theirs = await tasks(students[1]);
   assert.equal(mine.length, 2);
   assert.equal(theirs.length, 1);
   assert.ok(mine.every(task => task.status === 'NOT_STARTED'));
   const myClassTask = mine.find(task => task.title === input.title);
   const progress = async assignmentId => {
    const {assignments} = await (await call(teacher, path)).json();
    return assignments.find(assignment => assignment.id === assignmentId).recipients;
   };
   const start = (student, recipient) => call(student, `/assignments/${recipient}/start`, {});
   assert.equal((await start(students[1], myClassTask.id)).status, 404);
   const standalone = await (await call(students[0], '/attempts', {mode: 'DAILY'})).json();
   assert.equal((await progress(all.id)).find(row => row.id === myClassTask.id).status, 'NOT_STARTED');
   const starts = await Promise.all([start(students[0], myClassTask.id), start(students[0], myClassTask.id)]);
   assert.deepEqual(starts.map(response => response.status).sort(), [200, 201]);
   const [attempt, resumed] = await Promise.all(starts.map(response => response.json()));
   assert.equal(attempt.id, resumed.id);
   assert.notEqual(attempt.id, standalone.id);
   assert.equal((await (await call(students[0], '/attempts', {mode: 'DAILY'})).json()).id, standalone.id);
   const other = await (await start(students[1], theirs[0].id)).json();
   assert.deepEqual(other.items.map(item => item.questionId), attempt.items.map(item => item.questionId));
   assert.ok(attempt.items.every(item => !('correctIndex' in item)));
   assert.equal(attempt.deadlineAt, dueAt);
   assert.equal((await progress(all.id)).find(row => row.id === myClassTask.id).status, 'IN_PROGRESS');
   assert.equal((await call(students[0], `/attempts/${attempt.id}/submit`, {})).status, 200);
   const submitted = (await progress(all.id)).find(row => row.id === myClassTask.id);
   assert.equal(submitted.status, 'SUBMITTED');
   assert.equal(submitted.score, 0);
   await db.assignment.update({where: {id: single.id}, data: {dueAt: new Date(0)}});
   const overdue = (await tasks(students[0])).find(task => task.title === 'Individual practice');
   assert.equal(overdue.status, 'OVERDUE');
   assert.equal((await start(students[0], overdue.id)).status, 409);
   assert.equal((await call(teacher, `/classrooms/members/${memberIds[1]}`, undefined, {}, 'DELETE')).status, 200);
   assert.equal((await tasks(students[1])).length, 0);
   assert.equal((await progress(all.id)).length, 1);
   assert.equal((await start(students[1], theirs[0].id)).status, 404);
  });
 } finally {
  api.kill();
  await db.attempt.deleteMany({where: {user: {authSubject: {startsWith: `dev:${prefix}-`}}}});
  const testAssignments = {classroom: {teacher: {authSubject: {startsWith: `dev:${prefix}-`}}}};
  await db.assignmentRecipient.deleteMany({where: {assignment: testAssignments}});
  await db.assignment.deleteMany({where: testAssignments});
  await db.user.deleteMany({where: {authSubject: {startsWith: `dev:${prefix}-`}}});
  await db.$disconnect();
 }
});
