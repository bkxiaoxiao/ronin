import { createHmac, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const dummyPasswordHash = '0'.repeat(32) + ':' + '0'.repeat(128);
const windowMs = 15 * 60 * 1000;
const emailPattern = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

async function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  const key = await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return salt + ':' + key.toString('hex');
}

export function createAuth({ first, rows, transaction, fail, hash, adminToken, newShortCode }) {
  const mailKey = process.env.RESEND_API_KEY?.trim();
  const mailFrom = process.env.EMAIL_FROM?.trim();
  const mailEndpoint = process.env.NODE_ENV === 'test' && process.env.TEST_EMAIL_ENDPOINT
    ? process.env.TEST_EMAIL_ENDPOINT : 'https://api.resend.com/emails';
  const emailDeliveryConfigured = Boolean(mailKey && mailFrom);
  const authDigest = value => createHmac('sha256', adminToken).update(value).digest('hex');
  const codeDigest = (email, code) => authDigest('email-code:' + email + ':' + code);

  function readEmail(body) {
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (email.length > 254 || !emailPattern.test(email)) fail(400, '请输入有效邮箱');
    return email;
  }

  function readPassword(body) {
    const password = body?.password;
    if (typeof password !== 'string' || [...password].length < 8 || Buffer.byteLength(password) > 256) {
      fail(400, '密码至少 8 个字符，最多 256 字节');
    }
    return password;
  }

  async function limit(req, purpose, email, perEmail, perAddress) {
    const window = Math.floor(Date.now() / windowMs);
    await rows('DELETE FROM auth_limits WHERE window_start<$1', [window - 1]);
    for (const [scope, value, max] of [['address', req.ip, perAddress], ['email', email, perEmail]]) {
      const key = authDigest(purpose + ':' + scope + ':' + value);
      const record = await first(`INSERT INTO auth_limits(key,window_start,attempts) VALUES($1,$2,1)
        ON CONFLICT(key,window_start) DO UPDATE SET attempts=auth_limits.attempts+1
        WHERE auth_limits.attempts<$3 RETURNING attempts`, [key, window, max]);
      if (!record) fail(429, '操作过于频繁，请稍后再试');
    }
  }

  function accountConflict(error) {
    if (error.code !== '23505') return;
    if (error.constraint === 'athletes_email_unique') fail(409, '该邮箱已注册');
    if (error.constraint === 'athletes_username_unique') fail(409, '该用户名已使用');
  }

  async function consumeCode(query, email, code, required) {
    if (!required) return false;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) fail(400, '请输入六位邮箱验证码', 'email_code_required');
    const consumed = await query(`DELETE FROM email_verification_codes
      WHERE email=$1 AND digest=$2 AND expires_at>now() RETURNING email`, [email, codeDigest(email, code)]);
    if (!consumed) fail(400, '验证码错误或已过期', 'email_code_required');
    return true;
  }

  async function issueSession(athlete) {
    const token = randomBytes(32).toString('hex');
    await rows('DELETE FROM athlete_sessions WHERE expires_at<=now()');
    await rows('INSERT INTO athlete_sessions(token_hash,athlete_id) VALUES($1,$2)', [hash(token), athlete.id]);
    return { ...athlete, token };
  }

  async function sendCode(req, res) {
    const email = readEmail(req.body);
    const settings = await first('SELECT email_verification_required FROM settings WHERE id=1');
    if (!settings.email_verification_required) fail(400, '当前无需邮箱验证码');
    if (!emailDeliveryConfigured) fail(503, '邮件发送尚未配置');
    await limit(req, 'email-code', email, 5, 40);
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const digest = codeDigest(email, code);
    await rows("DELETE FROM email_verification_codes WHERE expires_at<now()-interval '1 day'");
    const created = await first(`INSERT INTO email_verification_codes(email,digest,sent_at,expires_at)
      VALUES($1,$2,now(),now()+interval '10 minutes') ON CONFLICT(email) DO UPDATE
        SET digest=excluded.digest,sent_at=excluded.sent_at,expires_at=excluded.expires_at
      WHERE email_verification_codes.sent_at<=now()-interval '60 seconds' RETURNING email`, [email, digest]);
    if (!created) fail(429, '请等待 60 秒后再发送验证码');
    try {
      const response = await fetch(mailEndpoint, {
        method: 'POST', headers: { Authorization: 'Bearer ' + mailKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: mailFrom, to: [email], subject: 'RONIN 邮箱验证码', text: '你的验证码是 ' + code + '，10 分钟内有效。' }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Mail provider HTTP ' + response.status);
    } catch {
      await rows('DELETE FROM email_verification_codes WHERE email=$1 AND digest=$2', [email, digest]);
      fail(502, '验证码邮件发送失败，请稍后重试');
    }
    res.json({ ok: true, retryAfter: 60 });
  }

  async function register(req, res) {
    const name = typeof req.body?.name === 'string' ? req.body.name.normalize('NFKC').trim() : '';
    if ([...name].length < 2 || [...name].length > 24 || name.startsWith('~') || /[\p{Cc}\p{Cf}]/u.test(name)) {
      fail(400, '请输入 2 至 24 个字符的用户名');
    }
    const email = readEmail(req.body);
    const password = readPassword(req.body);
    await limit(req, 'registration', email, 10, 40);
    const passwordDigest = await passwordHash(password);
    const token = randomBytes(32).toString('hex');
    const id = randomUUID();
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const athlete = await transaction(async query => {
          const settings = await query('SELECT email_verification_required FROM settings WHERE id=1 FOR SHARE');
          const verified = await consumeCode(query, email, req.body.code, settings.email_verification_required);
          const saved = await query(`INSERT INTO athletes(id,name,username,email,password_hash,email_verified_at,token_hash,friend_code)
            VALUES($1,$2,lower($2),$3,$4,CASE WHEN $5::boolean THEN now() END,$6,$7)
            RETURNING id,name,username,email,email_verified_at,friend_code`,
          [id, name, email, passwordDigest, verified, hash(randomBytes(32).toString('hex')), newShortCode()]);
          await query('INSERT INTO athlete_sessions(token_hash,athlete_id) VALUES($1,$2)', [hash(token), id]);
          return saved;
        });
        return res.status(201).json({ ...athlete, token });
      } catch (error) {
        if (error.code === '23505' && error.constraint === 'athletes_friend_code_unique') continue;
        accountConflict(error);
        throw error;
      }
    }
    fail(503, '暂时无法分配好友码，请重试');
  }

  async function login(req, res) {
    const email = readEmail(req.body);
    const password = readPassword(req.body);
    await limit(req, 'login', email, 12, 100);
    const athlete = await first(`SELECT id,name,username,email,email_verified_at,friend_code,enabled,password_hash
      FROM athletes WHERE lower(email)=$1`, [email]);
    const expected = athlete?.password_hash || dummyPasswordHash;
    const derived = await passwordHash(password, expected.split(':')[0]);
    if (!athlete || !timingSafeEqual(Buffer.from(expected), Buffer.from(derived))) fail(401, '邮箱或密码错误');
    if (!athlete.enabled) fail(403, '该账户已停用');
    const { password_hash, enabled, ...profile } = athlete;
    res.json(await issueSession(profile));
  }

  async function bindEmail(req, res) {
    if (req.athlete.email) fail(409, '该档案已绑定邮箱');
    const email = readEmail(req.body);
    const password = readPassword(req.body);
    await limit(req, 'bind-email', email, 10, 40);
    const passwordDigest = await passwordHash(password);
    try {
      const athlete = await transaction(async query => {
        const settings = await query('SELECT email_verification_required FROM settings WHERE id=1 FOR SHARE');
        const verified = await consumeCode(query, email, req.body.code, settings.email_verification_required);
        const saved = await query(`UPDATE athletes SET email=$1,password_hash=$2,email_verified_at=CASE WHEN $3::boolean THEN now() END
          WHERE id=$4 AND email IS NULL AND enabled RETURNING id,name,username,email,email_verified_at,friend_code`,
        [email, passwordDigest, verified, req.athlete.id]);
        if (!saved) fail(409, '档案状态已变化，请重新打开页面');
        return saved;
      });
      res.json(athlete);
    } catch (error) {
      accountConflict(error);
      throw error;
    }
  }

  return { emailDeliveryConfigured, sendCode, register, login, bindEmail };
}
