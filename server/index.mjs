import express from 'express';
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { createAuth } from './auth.mjs';

const production = process.env.NODE_ENV === 'production' || !!process.env.K_SERVICE;
const adminToken = process.env.ADMIN_TOKEN;
const { DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DATABASE_URL } = process.env;
if (!adminToken || adminToken.length < 32) throw new Error('ADMIN_TOKEN must contain at least 32 characters');
if (production && !DATABASE_URL && !(DB_HOST && DB_USER && DB_PASSWORD && DB_NAME)) {
  throw new Error('Production requires PostgreSQL configuration');
}

const db = DATABASE_URL || DB_HOST
  ? new pg.Pool(DATABASE_URL ? { connectionString: DATABASE_URL, max: 5 } : {
    host: DB_HOST, user: DB_USER, password: DB_PASSWORD, database: DB_NAME, max: 5,
    connectionTimeoutMillis: 5000,
  })
  : new PGlite(process.env.LOCAL_DB || '.data/ronin');
const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
if (db instanceof pg.Pool) {
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_advisory_xact_lock(104911)');
    await connection.query(schema);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
} else await db.exec(schema);
const rows = async (sql, values = []) => (await db.query(sql, values)).rows;
const first = async (sql, values) => (await rows(sql, values))[0];
const fail = (status, message, id) => { throw Object.assign(new Error(message), { status, id }); };
async function transaction(operation) {
  const run = client => operation(async (sql, values) => (await client.query(sql, values)).rows[0]);
  if (!(db instanceof pg.Pool)) return db.transaction(run);
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    const result = await run(connection);
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}
const hash = value => createHash('sha256').update(value).digest('hex');
const bearer = req => (req.get('authorization') || '').replace(/^Bearer /, '');
const shortCodePattern = /^[A-Z]{2}[0-9]{6}$/;
const legacyFriendCodePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function newShortCode() {
  const prefix = randomInt(26 * 26);
  const digits = String(randomInt(1_000_000)).padStart(6, '0');
  return letters[Math.floor(prefix / 26)] + letters[prefix % 26] + digits;
}

async function backfillShortCodes(selectMissing, assignCode) {
  for (;;) {
    const records = await rows(selectMissing);
    if (!records.length) return;
    for (const { id } of records) {
      for (let attempt = 0; attempt < 12; attempt++) {
        try {
          await rows(assignCode, [newShortCode(), id]);
          break;
        } catch (error) {
          if (error.code !== '23505' || attempt === 11) throw error;
        }
      }
    }
  }
}

await backfillShortCodes(
  'SELECT id FROM athletes WHERE friend_code IS NULL LIMIT 200',
  'UPDATE athletes SET friend_code=$1 WHERE id=$2 AND friend_code IS NULL',
);
await backfillShortCodes(
  'SELECT code id FROM challenges WHERE share_code IS NULL LIMIT 200',
  'UPDATE challenges SET share_code=$1 WHERE code=$2 AND share_code IS NULL',
);

const auth = createAuth({ first, rows, transaction, fail, hash, adminToken, newShortCode });
const app = express();
app.disable('x-powered-by');
app.use('/api', (req, res, next) => {
  const origin = req.get('origin');
  const origins = ['capacitor://localhost', 'https://localhost', ...(process.env.EXTRA_ORIGINS || '').split(',')];
  if (origin && (origins.includes(origin) || (!production && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)))) {
    res.set('Access-Control-Allow-Origin', origin);
    res.vary('Origin');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  }
  res.set('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '16kb' }));
app.get('/healthz', async (_req, res) => {
  await rows('SELECT 1');
  res.json({ ok: true });
});
app.get('/api/config', async (_req, res) => {
  const settings = await first('SELECT daily_goal, announcement, email_verification_required FROM settings WHERE id=1');
  res.json({ ...settings, exercises: await rows('SELECT * FROM exercises WHERE enabled ORDER BY id') });
});
app.post('/api/auth/email-code', auth.sendCode);
app.post('/api/auth/login', auth.login);
app.post('/api/athletes', auth.register);

app.use('/api/player', async (req, _res, next) => {
  const token = bearer(req);
  if (!/^[a-f0-9]{64}$/.test(token)) fail(401, '请先创建账户');
  const athlete = await first(`SELECT a.id,a.name,a.username,a.email,a.email_verified_at,a.enabled,a.friend_code
    FROM athletes a WHERE a.token_hash=$1 OR EXISTS (
      SELECT 1 FROM athlete_sessions s WHERE s.athlete_id=a.id AND s.token_hash=$1 AND s.expires_at>now()
    )`, [hash(token)]);
  if (!athlete) fail(401, '账户凭证无效');
  if (!athlete.enabled) fail(403, '该账户已停用');
  req.athlete = athlete;
  next();
});
app.post('/api/player/email', auth.bindEmail);
app.delete('/api/player/session', async (req, res) => {
  const tokenHash = hash(bearer(req));
  await rows('DELETE FROM athlete_sessions WHERE token_hash=$1 AND athlete_id=$2', [tokenHash, req.athlete.id]);
  await rows('UPDATE athletes SET token_hash=$1 WHERE id=$2 AND email IS NOT NULL AND token_hash=$3',
    [hash(randomBytes(32).toString('hex')), req.athlete.id, tokenHash]);
  res.json({ ok: true });
});
app.get('/api/player/me', async (req, res) => {
  const { id, name, username, email, email_verified_at, friend_code } = req.athlete;
  const stats = await first(`SELECT coalesce(sum(w.xp),0)::int xp,
    coalesce(sum(w.score) FILTER (WHERE e.unit='reps' AND w.created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::int today,
    count(*)::int sessions FROM workouts w JOIN exercises e ON e.id=w.exercise_id WHERE athlete_id=$1`, [id]);
  const history = await rows(`SELECT w.id,w.score,w.duration,w.xp,w.source,w.created_at,e.name,e.unit FROM workouts w
    JOIN exercises e ON e.id=w.exercise_id WHERE w.athlete_id=$1 ORDER BY w.created_at DESC LIMIT 30`, [id]);
  res.json({ id, name, username, email, email_verified_at, friend_code, ...stats, history });
});

function integer(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}
app.post('/api/player/workouts', async (req, res) => {
  const { id, exerciseId, score, duration, source = 'manual', poseTolerance = 0 } = req.body || {};
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
      typeof exerciseId !== 'string' || !integer(score, 1, 1000) || !integer(duration, 1, 7200) || !['manual', 'camera'].includes(source)) {
    fail(400, '训练记录格式无效');
  }
  if (!integer(poseTolerance, -5, 5)) fail(400, '动作容错档位须为 -5 至 5 的整数');
  const previous = await first('SELECT * FROM workouts WHERE id=$1', [id]);
  if (previous) {
    if (previous.athlete_id !== req.athlete.id || previous.exercise_id !== exerciseId ||
        previous.score !== score || previous.duration !== duration || previous.source !== source || previous.pose_tolerance !== poseTolerance) fail(409, '训练记录编号冲突');
    return res.json(previous);
  }
  const exercise = await first('SELECT * FROM exercises WHERE id=$1 AND enabled', [exerciseId]);
  if (!exercise) fail(400, '该运动目前不可用');
  if (exercise.unit === 'seconds' && score > duration) fail(400, '有效秒数不能超过训练时长');
  const xp = exercise.unit === 'seconds' ? Math.floor(score / 5) : score;
  const result = await first(`INSERT INTO workouts(id,athlete_id,exercise_id,score,duration,xp,source,pose_tolerance)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(id) DO UPDATE SET id=excluded.id
    WHERE workouts.athlete_id=excluded.athlete_id AND workouts.exercise_id=excluded.exercise_id
      AND workouts.score=excluded.score AND workouts.duration=excluded.duration AND workouts.source=excluded.source
      AND workouts.pose_tolerance=excluded.pose_tolerance RETURNING *`,
  [id, req.athlete.id, exerciseId, score, duration, xp, source, poseTolerance]);
  if (!result) fail(409, '训练记录编号冲突');
  res.status(201).json(result);
});
app.get('/api/player/friends/:code', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  let profile;
  if (shortCodePattern.test(code)) {
    profile = await first('SELECT id,name FROM athletes WHERE friend_code=$1 AND enabled AND id<>$2', [code, req.athlete.id]);
  } else if (legacyFriendCodePattern.test(code)) {
    // Older mobile builds still submit the account UUID as the friend code.
    profile = await first('SELECT id,name FROM athletes WHERE id=$1 AND enabled AND id<>$2', [code.toLowerCase(), req.athlete.id]);
  } else {
    fail(400, '好友码应为两位字母和六位数字');
  }
  if (!profile) fail(404, '未找到该好友');
  res.json(profile);
});
app.get('/api/player/leaderboard/:exercise', async (req, res) => {
  const exercise = await first("SELECT id FROM exercises WHERE id=$1 AND enabled AND unit='reps'", [req.params.exercise]);
  if (!exercise) fail(404, '该项目暂无排行榜');
  res.json(await rows(`SELECT a.id,a.name,max(w.score)::int score FROM workouts w
    JOIN athletes a ON a.id=w.athlete_id
    WHERE a.enabled AND w.exercise_id=$1 AND w.duration=60 AND w.source='camera' AND w.created_at>=now()-interval '7 days'
    GROUP BY a.id,a.name ORDER BY score DESC,a.id LIMIT 30`, [exercise.id]));
});
app.post('/api/player/nearby', async (req, res) => {
  const { latitude, longitude } = req.body || {};
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180) fail(400, '位置无效');
  // Only a coarse grid needs to be stored; exact coordinates are never returned.
  await rows(`INSERT INTO nearby_athletes(athlete_id,latitude,longitude) VALUES($1,$2,$3)
    ON CONFLICT(athlete_id) DO UPDATE SET latitude=excluded.latitude,longitude=excluded.longitude,updated_at=now()`,
  [req.athlete.id, Math.round(latitude * 100) / 100, Math.round(longitude * 100) / 100]);
  res.json({ enabled: true });
});
app.delete('/api/player/nearby', async (req, res) => {
  await rows('DELETE FROM nearby_athletes WHERE athlete_id=$1', [req.athlete.id]);
  res.json({ enabled: false });
});
app.get('/api/player/nearby', async (req, res) => {
  await rows("DELETE FROM nearby_athletes WHERE updated_at<now()-interval '24 hours'");
  const entries = await rows(`WITH distances AS (
    SELECT a.id,a.name,6371*acos(least(1,greatest(-1,
      sin(radians(me.latitude))*sin(radians(n.latitude))+
      cos(radians(me.latitude))*cos(radians(n.latitude))*cos(radians(n.longitude-me.longitude))))) km
    FROM nearby_athletes me CROSS JOIN nearby_athletes n JOIN athletes a ON a.id=n.athlete_id
    WHERE me.athlete_id=$1 AND n.athlete_id<>$1 AND a.enabled
      AND abs(n.latitude-me.latitude)<0.12
  ) SELECT id,name,CASE WHEN km<3 THEN '约 3 公里内' ELSE '约 3–10 公里' END distance
    FROM distances WHERE km<=10 ORDER BY km,id LIMIT 30`, [req.athlete.id]);
  const enabled = !!(await first('SELECT athlete_id FROM nearby_athletes WHERE athlete_id=$1', [req.athlete.id]));
  res.json({ enabled, entries });
});
function challengeCodeColumn(code) {
  if (shortCodePattern.test(code)) return 'c.share_code';
  if (/^[A-F0-9]{16}$/.test(code)) return 'c.code';
  fail(400, '挑战码应为两位字母和六位数字');
}
const challengeQuery = `SELECT c.share_code code,c.expires_at,c.created_at,c.target_id,t.name target,h.exercise_id,e.name exercise,e.unit,
  a.name host,a.id host_id,h.score host_score,h.source host_source,h.pose_tolerance,b.name guest,b.id guest_id,g.score guest_score,g.source guest_source,
  CASE WHEN g.id IS NOT NULL THEN 'finished' WHEN c.expires_at<=now() THEN 'expired' ELSE 'open' END status
  FROM challenges c JOIN workouts h ON h.id=c.host_workout JOIN exercises e ON e.id=h.exercise_id
  JOIN athletes a ON a.id=h.athlete_id LEFT JOIN workouts g ON g.id=c.guest_workout
  LEFT JOIN athletes b ON b.id=g.athlete_id LEFT JOIN athletes t ON t.id=c.target_id`;
app.get('/api/player/challenges', async (req, res) => {
  res.json(await rows(challengeQuery + ' WHERE a.id=$1 OR b.id=$1 OR c.target_id=$1 ORDER BY c.created_at DESC LIMIT 30', [req.athlete.id]));
});
app.post('/api/player/challenges', async (req, res) => {
  const { workoutId, targetId } = req.body || {};
  if (targetId != null && (typeof targetId !== 'string' || !await first(
    'SELECT id FROM athletes WHERE id=$1 AND enabled AND id<>$2', [targetId, req.athlete.id],
  ))) fail(400, '指定对手不可用');
  if (typeof workoutId !== 'string') fail(400, '请选择训练成绩');
  const workout = await first(`SELECT w.id FROM workouts w JOIN exercises e ON e.id=w.exercise_id
    WHERE w.id=$1 AND w.athlete_id=$2 AND w.duration=60 AND w.source='camera' AND e.unit='reps' AND e.enabled`, [workoutId, req.athlete.id]);
  if (!workout) fail(400, '好友 PK 需要同项目 60 秒计数成绩');
  const internalCode = randomBytes(8).toString('hex').toUpperCase();
  for (let attempt = 0; attempt < 12; attempt++) {
    let created;
    try {
      created = await first(`INSERT INTO challenges(code,host_workout,target_id,share_code) VALUES($1,$2,$3,$4)
        ON CONFLICT(host_workout) DO UPDATE SET host_workout=excluded.host_workout
        WHERE challenges.target_id IS NOT DISTINCT FROM excluded.target_id RETURNING code`,
      [internalCode, workoutId, targetId ?? null, newShortCode()]);
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'challenges_share_code_unique') continue;
      throw error;
    }
    if (!created) fail(409, '该成绩已用于另一场挑战');
    return res.status(201).json(await first(challengeQuery + ' WHERE c.code=$1', [created.code]));
  }
  fail(503, '暂时无法分配挑战码，请重试');
});
app.get('/api/player/challenges/:code', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const column = challengeCodeColumn(code);
  const challenge = await first(challengeQuery + ` WHERE ${column}=$1 AND (c.target_id IS NULL OR a.id=$2 OR c.target_id=$2)`,
    [code, req.athlete.id]);
  if (!challenge) fail(404, '找不到挑战');
  res.json(challenge);
});
app.post('/api/player/challenges/:code/answer', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const column = challengeCodeColumn(code);
  if (typeof req.body?.workoutId !== 'string') fail(400, '请先完成挑战训练');
  const result = await first(`UPDATE challenges c SET guest_workout=g.id
    FROM workouts h, workouts g, exercises e WHERE ${column}=$1 AND h.id=c.host_workout
      AND (c.target_id IS NULL OR c.target_id=$3)
      AND g.id=$2 AND g.athlete_id=$3 AND h.athlete_id<>g.athlete_id
      AND h.exercise_id=g.exercise_id AND g.duration=h.duration AND g.pose_tolerance=h.pose_tolerance AND g.source='camera' AND g.created_at>=c.created_at
      AND e.id=g.exercise_id AND e.enabled
      AND NOT EXISTS (SELECT 1 FROM challenges other WHERE other.guest_workout=g.id AND other.code<>c.code)
      AND (c.guest_workout=g.id OR
      (c.guest_workout IS NULL AND c.expires_at>now())) RETURNING c.code`, [code, req.body.workoutId, req.athlete.id]).catch(error => {
    if (error.code === '23505') fail(409, '这条成绩已用于另一场挑战');
    throw error;
  });
  if (!result) fail(409, '挑战已完成、已过期，或成绩不符合挑战规则');
  res.json(await first(challengeQuery + ' WHERE c.code=$1', [result.code]));
});

app.use('/api/admin', (req, _res, next) => {
  if (!timingSafeEqual(Buffer.from(hash(bearer(req))), Buffer.from(hash(adminToken)))) fail(401, '管理密钥无效');
  next();
});
app.get('/api/admin/dashboard', async (_req, res) => {
  const counts = await first(`SELECT (SELECT count(*)::int FROM athletes) athletes,
    (SELECT count(*)::int FROM workouts) workouts,(SELECT count(*)::int FROM challenges) challenges`);
  const athletes = await rows('SELECT id,name,username,email,email_verified_at,enabled,created_at FROM athletes ORDER BY created_at DESC LIMIT 100');
  const exercises = await rows('SELECT * FROM exercises ORDER BY id');
  const workouts = await rows(`SELECT a.name athlete,e.name exercise,e.unit,w.score,w.source,w.created_at
    FROM workouts w JOIN athletes a ON a.id=w.athlete_id JOIN exercises e ON e.id=w.exercise_id
    ORDER BY w.created_at DESC LIMIT 100`);
  const challenges = await rows(challengeQuery + ' ORDER BY c.created_at DESC LIMIT 100');
  const settings = await first('SELECT daily_goal,announcement,email_verification_required FROM settings WHERE id=1');
  res.json({ counts, athletes, exercises, workouts, challenges, settings: { ...settings, email_delivery_configured: auth.emailDeliveryConfigured } });
});
app.patch('/api/admin/athletes/:id', async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') fail(400, '状态无效');
  const result = await first('UPDATE athletes SET enabled=$1 WHERE id=$2 RETURNING id,enabled', [req.body.enabled, req.params.id]);
  if (!result) fail(404, '记录不存在');
  res.json(result);
});
app.patch('/api/admin/exercises/:id', async (req, res) => {
  const { enabled, poseTolerance } = req.body || {};
  if ((enabled === undefined && poseTolerance === undefined) ||
      (enabled !== undefined && typeof enabled !== 'boolean')) fail(400, '运动项目设置无效');
  if (poseTolerance !== undefined && !integer(poseTolerance, -5, 5)) fail(400, '动作容错档位须为 -5 至 5 的整数');
  const updated = await first(`UPDATE exercises SET enabled=coalesce($1,enabled),
    pose_tolerance=coalesce($2,pose_tolerance) WHERE id=$3 RETURNING id,enabled,pose_tolerance`,
  [enabled ?? null, poseTolerance ?? null, req.params.id]);
  if (!updated) fail(404, '记录不存在');
  res.json(updated);
});
app.patch('/api/admin/settings', async (req, res) => {
  const { dailyGoal, announcement, emailVerificationRequired } = req.body || {};
  if (!integer(dailyGoal, 1, 1000) || typeof announcement !== 'string' || announcement.length > 300) fail(400, '目标或公告格式无效');
  if (emailVerificationRequired !== undefined && typeof emailVerificationRequired !== 'boolean') fail(400, '邮箱验证设置无效');
  if (emailVerificationRequired && !auth.emailDeliveryConfigured) fail(400, '请先配置邮件服务和发件地址');
  const settings = await first(`UPDATE settings SET daily_goal=$1,announcement=$2,
    email_verification_required=coalesce($3,email_verification_required) WHERE id=1
    RETURNING daily_goal,announcement,email_verification_required`, [dailyGoal, announcement, emailVerificationRequired ?? null]);
  res.json({ ...settings, email_delivery_configured: auth.emailDeliveryConfigured });
});

app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }));
app.use('/admin', express.static(path.resolve('admin')));
app.use(express.static(path.resolve('dist')));
app.use((error, _req, res, _next) => {
  if (!error.status) console.error(error.code || error.message);
  res.status(error.status || 500).json({ error: error.status && error.status < 500 ? error.message : '服务暂不可用', code: error.id });
});
const server = app.listen(Number(process.env.PORT || 8080), '0.0.0.0', () => {
  console.log('RONIN listening on', server.address().port);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  server.close(async () => {
    if (db instanceof pg.Pool) await db.end();
    else await db.close();
    process.exit(0);
  });
});
