import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';

const dir = await mkdtemp(join(tmpdir(), 'ronin-check-'));
const admin = randomUUID() + randomUUID();
const legacyId = randomUUID();
const legacyToken = 'a'.repeat(64);
const oldDb = new PGlite(join(dir, 'db'));
await oldDb.exec(`CREATE TABLE athletes (
  id text PRIMARY KEY, name text NOT NULL, token_hash text UNIQUE NOT NULL,
  enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
)`);
await oldDb.query('INSERT INTO athletes(id,name,token_hash) VALUES ($1,$2,$3)', [
  legacyId, 'Legacy', createHash('sha256').update(legacyToken).digest('hex'),
]);
const secondLegacyId = randomUUID();
await oldDb.query("INSERT INTO athletes(id,name,token_hash) VALUES ($1,'legacy',$2)",
  [secondLegacyId, createHash('sha256').update('b'.repeat(64)).digest('hex')]);
const legacyChallenge = 'ABCDEF0123456789';
const oldSchema = (await readFile(new URL('../server/schema.sql', import.meta.url), 'utf8'))
  .split('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS share_code')[0];
await oldDb.exec(oldSchema);
const legacyWorkout = randomUUID();
await oldDb.query(`INSERT INTO workouts(id,athlete_id,exercise_id,score,duration,xp,source)
  VALUES($1,$2,'pullup',8,60,8,'camera')`, [legacyWorkout, legacyId]);
await oldDb.query('INSERT INTO challenges(code,host_workout) VALUES($1,$2)', [legacyChallenge, legacyWorkout]);
await oldDb.close();
const mailbox = new Map();
const mail = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  mailbox.set(message.to[0], message.text.match(/\b(\d{6})\b/)[1]);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'test-mail' }));
}).listen(0, '127.0.0.1');
await once(mail, 'listening');
const child = spawn(process.execPath, ['server/index.mjs'], {
  env: { ...process.env, PORT: '0', ADMIN_TOKEN: admin, LOCAL_DB: join(dir, 'db'),
    NODE_ENV: 'test', K_SERVICE: '', DB_HOST: '', DATABASE_URL: '',
    RESEND_API_KEY: 'test-key', EMAIL_FROM: 'verify@example.test',
    TEST_EMAIL_ENDPOINT: 'http://127.0.0.1:' + mail.address().port + '/emails' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
try {
  let startup = '';
  const port = await new Promise((resolve, reject) => {
    child.once('exit', code => reject(new Error('Server exited with ' + code)));
    child.stdout.on('data', chunk => {
      startup += chunk;
      const match = /RONIN listening on (\d+)/.exec(startup);
      if (match) resolve(match[1]);
    });
  });
  async function request(route, { token, body, method = body ? 'POST' : 'GET', status = 200 } = {}) {
    const response = await fetch('http://localhost:' + port + route, {
      method, headers: { Authorization: 'Bearer ' + (token || ''), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  assert.equal((await request('/healthz')).ok, true);
  const config = await request('/api/config');
  assert.equal(config.exercises.length, 6);
  assert.ok(config.exercises.every(exercise => exercise.pose_tolerance === 0));
  const changeTolerance = (poseTolerance, token = admin, status = 200) =>
    request('/api/admin/exercises/squat', { token, status, method: 'PATCH', body: { poseTolerance } });
  await changeTolerance(2, 'bad-token', 401);
  for (const invalid of [-6, 6, 1.5, '2', null]) await changeTolerance(invalid, admin, 400);
  assert.equal((await changeTolerance(4)).pose_tolerance, 4);
  assert.deepEqual((await request('/api/config')).exercises.map(ex => [ex.id, ex.pose_tolerance]),
    config.exercises.map(ex => [ex.id, ex.id === 'squat' ? 4 : 0]));
  assert.equal(config.email_verification_required, false);
  await request('/api/admin/dashboard', { status: 401 });
  const password = 'strong test password';
  const register = (name, email, status = 201, code) =>
    request('/api/athletes', { body: { name, email, password, code }, status });
  const [host, guest, outsider] = await Promise.all(['Host','Guest','Outsider'].map(name =>
    register(name, name.toLowerCase() + '@example.test')));
  await request('/api/athletes', { body: { name: 'No email' }, status: 400 });
  assert.equal(host.email_verified_at, null);
  await register('Another', ' HOST@example.test ', 409);
  await register('hOsT', 'another@example.test', 409);
  await register('LEGACY', 'another@example.test', 409);
  const signIn = await request('/api/auth/login', { body: {email: 'HOST@example.test', password} });
  assert.equal(signIn.id, host.id);
  assert.notEqual(signIn.token, host.token);
  assert.equal((await request('/api/player/me', {token: signIn.token})).id, host.id);
  await request('/api/player/session', { token: signIn.token, method: 'DELETE' });
  await request('/api/player/me', { token: signIn.token, status: 401 });
  await request('/api/auth/login', { body: {email: host.email, password: 'incorrect password'}, status: 401 });
  const legacy = await request('/api/player/me', { token: legacyToken });
  assert.equal(legacy.id, legacyId);
  const otherLegacy = await request('/api/player/me', { token: 'b'.repeat(64) });
  assert.notEqual(legacy.username, otherLegacy.username);
  assert.equal((await request('/api/player/email', {
    token: legacyToken, body: { email: 'Legacy@EXAMPLE.TEST', password },
  })).id, legacyId);
  assert.equal((await request('/api/auth/login', {body:{email:'legacy@example.test',password}})).id, legacyId);
  assert.equal((await request('/api/player/me', {token:legacyToken})).sessions, 1);
  const codes = [host, guest, outsider, legacy].map(user => user.friend_code);
  for (const code of codes) assert.match(code, /^[A-Z]{2}[0-9]{6}$/);
  assert.equal(new Set(codes).size, codes.length);
  assert.equal((await request('/api/player/me', { token: guest.token })).friend_code, guest.friend_code);
  const submit = (user, exerciseId, score, duration = 60, poseTolerance = 0) => request('/api/player/workouts', {
    token: user.token, body: { id: randomUUID(), exerciseId, score, duration, source: 'camera', poseTolerance }, status: 201,
  });
  const hostWorkout = await submit(host, 'pullup', 10);
  await request('/api/player/workouts', { token: host.token, body: {
    id: hostWorkout.id, exerciseId: 'pullup', score: 10, duration: 60, source: 'camera',
  }});
  const { code } = await request('/api/player/challenges', { token: host.token, body: { workoutId: hostWorkout.id }, status: 201 });
  assert.match(code, /^[A-Z]{2}[0-9]{6}$/);
  assert.equal((await request('/api/player/challenges/' + code.toLowerCase(), { token: guest.token })).host_score, 10);
  assert.equal((await request('/api/player/challenges', { token: host.token, body: { workoutId: hostWorkout.id }, status: 201 })).code, code);
  const migratedChallenge = await request('/api/player/challenges/' + legacyChallenge, { token: guest.token });
  assert.match(migratedChallenge.code, /^[A-Z]{2}[0-9]{6}$/);
  assert.equal((await request('/api/player/challenges/' + migratedChallenge.code, { token: guest.token })).host_id, legacyId);
  const wrong = await submit(guest, 'squat', 13);
  const answer = (user, workoutId, status = 200) =>
    request('/api/player/challenges/' + code + '/answer', { token: user.token, body: { workoutId }, status });
  await answer(guest, wrong.id, 409);
  await answer(host, hostWorkout.id, 409);
  const right = await submit(guest, 'pullup', 13);
  await answer(outsider, right.id, 409);
  const finished = await answer(guest, right.id);
  assert.equal(finished.status, 'finished');
  assert.equal(finished.guest_score, 13);
  assert.equal((await answer(guest, right.id)).guest_score, 13);
  assert.equal((await request('/api/player/me', { token: guest.token })).xp, 26);
  const legacyAnswer = await submit(outsider, 'pullup', 9);
  const legacyResult = await request('/api/player/challenges/' + legacyChallenge + '/answer', {
    token: outsider.token, body: { workoutId: legacyAnswer.id },
  });
  assert.equal(legacyResult.code, migratedChallenge.code);
  assert.equal(legacyResult.guest_score, 9);
  assert.equal((await request('/api/player/me', { token: host.token })).sessions, 1);
  const friend = await request('/api/player/friends/' + guest.friend_code.toLowerCase(), { token: host.token });
  assert.deepEqual(friend, { id: guest.id, name: 'Guest' });
  assert.equal((await request('/api/player/friends/' + legacy.friend_code, { token: host.token })).id, legacyId);
  assert.equal((await request('/api/player/friends/' + guest.id, { token: host.token })).id, guest.id);
  await request('/api/player/friends/' + host.friend_code, { token: host.token, status: 404 });
  await request('/api/player/friends/AB123', { token: host.token, status: 400 });
  const ranking = await request('/api/player/leaderboard/pullup', { token: host.token });
  assert.deepEqual(ranking.map(row => row.score), [13, 10, 9, 8]);
  await request('/api/player/nearby', { token: host.token, body: { latitude: 31.231, longitude: 121.471 } });
  await request('/api/player/nearby', { token: guest.token, body: { latitude: 31.241, longitude: 121.471 } });
  const nearby = await request('/api/player/nearby', { token: host.token });
  assert.deepEqual(nearby.entries, [{ id: guest.id, name: 'Guest', distance: '约 3 公里内' }]);
  await request('/api/player/nearby', { token: guest.token, method: 'DELETE' });
  assert.deepEqual((await request('/api/player/nearby', { token: host.token })).entries, []);
  const targetWorkout = await submit(host, 'squat', 15, 60, 4);
  const direct = await request('/api/player/challenges', { token: host.token, body: {
    workoutId: targetWorkout.id, targetId: guest.id,
  }, status: 201 });
  assert.equal(direct.target, 'Guest');
  assert.equal(direct.pose_tolerance, 4);
  assert.equal((await changeTolerance(-2)).pose_tolerance, -2);
  assert.equal((await request('/api/player/challenges/' + direct.code, { token: guest.token })).pose_tolerance, 4);
  const wrongTolerance = await submit(guest, 'squat', 18, 60, -2);
  await request('/api/player/challenges/' + direct.code + '/answer', {
    token: guest.token, body: { workoutId: wrongTolerance.id }, status: 409,
  });
  await request('/api/player/challenges/' + direct.code, { token: outsider.token, status: 404 });
  const inbox = await request('/api/player/challenges', { token: guest.token });
  assert.ok(inbox.some(row => row.code === direct.code && row.target_id === guest.id));
  const outsideScore = await submit(outsider, 'squat', 21);
  await request('/api/player/challenges/' + direct.code + '/answer', {
    token: outsider.token, body: { workoutId: outsideScore.id }, status: 409,
  });
  const directScore = await submit(guest, 'squat', 18, 60, 4);
  const directResult = await request('/api/player/challenges/' + direct.code + '/answer', {
    token: guest.token, body: { workoutId: directScore.id },
  });
  assert.equal(directResult.guest_score, 18);
  const held = await request('/api/player/workouts', {
    token: host.token, body: { id: randomUUID(), exerciseId: 'plank', score: 12, duration: 20, source: 'camera' }, status: 201,
  });
  assert.equal(held.xp, 2);
  await request('/api/player/workouts', {
    token: host.token, body: { id: randomUUID(), exerciseId: 'plank', score: 21, duration: 20, source: 'camera' }, status: 400,
  });
  const manual = await request('/api/player/workouts', {
    token: host.token, body: { id: randomUUID(), exerciseId: 'pullup', score: 100, duration: 60 }, status: 201,
  });
  assert.equal(manual.source, 'manual');
  await request('/api/player/challenges', { token: host.token, body: { workoutId: manual.id }, status: 400 });
  assert.deepEqual(
    (await request('/api/player/leaderboard/pullup', { token: host.token })).map(row => row.score), [13, 10, 9, 8],
  );
  await request('/api/admin/settings', { token: admin, method: 'PATCH', body: { dailyGoal: 90, announcement: '测试公告' } });
  assert.equal((await request('/api/config')).daily_goal, 90);
  await request('/api/admin/exercises/pullup', { token: admin, method: 'PATCH', body: { enabled: false } });
  assert.equal((await request('/api/config')).exercises.some(exercise => exercise.id === 'pullup'), false);
  await request('/api/admin/athletes/' + guest.id, { token: admin, method: 'PATCH', body: { enabled: false } });
  await request('/api/player/me', { token: guest.token, status: 403 });
  await request('/api/admin/settings', {
    token: admin, method: 'PATCH', body: { dailyGoal: 90, announcement: '', emailVerificationRequired: true },
  });
  assert.equal((await request('/api/config')).email_verification_required, true);
  const verifiedEmail = 'verify-user@example.test';
  await register('Verified', verifiedEmail, 400);
  await request('/api/auth/email-code', { body: { email: verifiedEmail } });
  const verificationCode = mailbox.get(verifiedEmail);
  assert.match(verificationCode, /^\d{6}$/);
  await request('/api/auth/email-code', { body: { email: verifiedEmail }, status: 429 });
  await register('Verified', verifiedEmail, 400, verificationCode === '123456' ? '123457' : '123456');
  await register('Host', verifiedEmail, 409, verificationCode);
  const verified = await register('Verified', verifiedEmail, 201, verificationCode);
  assert.ok(verified.email_verified_at);
  await register('Repeated', verifiedEmail, 400, verificationCode);
  const dashboard = await request('/api/admin/dashboard', { token: admin });
  assert.deepEqual(dashboard.counts, { athletes: 6, workouts: 11, challenges: 3 });
  console.log('PASS: short friend and challenge codes, legacy lookup and answer, registration/login/email uniqueness and verification, six exercises, retry without duplication, open and targeted PK, leaderboard, nearby opt-in and deletion, per-movement tolerance and pinned PK rules, admin controls');
} finally {
  if (child.exitCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await Promise.race([exited, setTimeout(3000, undefined, { ref: false })]);
  }
  await new Promise(resolve => mail.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
