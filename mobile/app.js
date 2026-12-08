import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { Preferences } from '@capacitor/preferences';
import warrior from '../site/public/assets/warrior.svg';
import './mobile.css';
import { cameraTips, createMovementCounter } from './movement.js';
import { createSkeletonOverlay } from './skeleton.js';

const native = Capacitor.isNativePlatform();
const configuredBase = import.meta.env.VITE_API_BASE_URL || '';
const base = (configuredBase || (native ? {
  ios: import.meta.env.VITE_IOS_API_URL,
  android: import.meta.env.VITE_ANDROID_API_URL,
}[Capacitor.getPlatform()] : '') || '').replace(/\/$/, '');
const root = document.querySelector('#app');
const storageKey = 'ronin-player:' + base;
const pendingKey = 'ronin-pending:' + base;
let account;
let pending;
let config;
let stats;
let challenges = [];
let tab = 'train';
let session;
let result;
let timer;
let busy = false;
let authMode = 'register';
let emailRetryAt = 0;

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const statusLabel = status => ({ open: '待应战', finished: '已结算', expired: '已过期' }[status] || '');
const button = (label, id, type = 'primary') => `<button class="${type}" id="${id}">${label}</button>`;
const ROUND_SECONDS = 60;
const unit = value => value === 'seconds' ? '秒' : '次';

async function api(route, data, override) {
  if (native && !base) throw new Error('此客户端未配置服务地址');
  const method = override || (data === undefined ? 'GET' : 'POST');
  const headers = { 'Content-Type': 'application/json' };
  if (account?.token) headers.Authorization = 'Bearer ' + account.token;
  let status;
  let payload;
  if (native) {
    const response = await CapacitorHttp.request({ url: base + '/api' + route, method, headers, data, connectTimeout: 8000, readTimeout: 10000 });
    status = response.status;
    payload = response.data;
  } else {
    const response = await fetch(base + '/api' + route, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
    status = response.status;
    payload = await response.json();
  }
  if (status >= 400) throw Object.assign(new Error(payload?.error || '连接失败'), { status, code: payload?.code });
  return payload;
}

async function loadPlayer() {
  [stats, challenges] = await Promise.all([api('/player/me'), api('/player/challenges')]);
}
function notice(message) {
  const element = document.querySelector('#notice');
  if (element) {
    element.hidden = !message;
    element.textContent = message || '';
  }
}
async function action(callback) {
  if (busy) return;
  busy = true;
  notice('');
  try {
    await callback();
  } catch (error) {
    notice(error.message || '服务连接失败');
  } finally {
    busy = false;
  }
}
function layout(content) {
  root.innerHTML = `<div class="arena-app">
    <header class="app-bar"><span class="wordmark"><b>⛩</b> RONIN</span><span>${escape(account?.name || '自重训练竞技场')}</span></header>
    <main><div id="notice" role="alert" hidden></div>${content}</main>
    ${account && !session ? `<nav aria-label="主导航">${[['train','修行'],['pk','竞技场'],['profile','武士']].map(([key,label]) =>
      `<button data-tab="${key}" aria-current="${key === tab ? 'page' : 'false'}">${label}</button>`).join('')}</nav>` : ''}
  </div>`;
  root.querySelectorAll('[data-tab]').forEach(element => element.onclick = () => {
    tab = element.dataset.tab;
    render();
    if (tab === 'pk') action(async () => { challenges = await api('/player/challenges'); render(); });
  });
}
function bind(id, callback) {
  document.getElementById(id)?.addEventListener('click', callback);
}
function emailFields({ verify = false, signIn = false } = {}) {
  return `<label for="email">邮箱</label>
    <input id="email" name="email" type="email" maxlength="254" required autocomplete="email" autocapitalize="none">
    <label for="password">密码</label>
    <input id="password" name="password" type="password" minlength="8" maxlength="256" required autocomplete="${signIn ? 'current-password' : 'new-password'}">
    ${verify ? `<label for="email-code">邮箱验证码</label><div class="email-code-row">
      <input id="email-code" name="email-code" required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" placeholder="6 位数字" maxlength="6">
      <button type="button" class="outline" id="send-email-code">发送验证码</button></div>` : ''}`;
}

function bindEmailCode() {
  bind('send-email-code', () => action(async () => {
    const email = document.querySelector('#email');
    if (!email.reportValidity()) return;
    const remaining = Math.ceil((emailRetryAt - Date.now()) / 1000);
    if (remaining > 0) throw new Error(`请等待 ${remaining} 秒后重试`);
    const response = await api('/auth/email-code', { email: email.value });
    emailRetryAt = Date.now() + response.retryAfter * 1000;
    notice('验证码已发送，请查看邮箱。');
  }));
}

function credentials(form) {
  const data = new FormData(form);
  return { email: data.get('email'), password: data.get('password'), code: data.get('email-code') };
}

async function submitCredentials(operation, showForm = render) {
  try {
    return await operation();
  } catch (error) {
    if (error.code === 'email_code_required' && !config.email_verification_required) {
      config.email_verification_required = true;
      showForm();
    }
    throw error;
  }
}

function login() {
  const signIn = authMode === 'login';
  layout(`<section class="arena-banner" style="--art:url('${warrior}')">
      <p class="kicker">RONIN</p><h1>${signIn ? '登录' : '创建训练档案'}</h1>
    </section><form id="join" class="panel">
      ${signIn ? '' : `<label for="name">用户名</label><input id="name" name="name" minlength="2" maxlength="24" required autocomplete="username" placeholder="输入 2–24 个字符">`}
      ${emailFields({ verify: !signIn && config.email_verification_required, signIn })}
      <button class="primary">${signIn ? '登录' : '注册'}</button>
      <button type="button" id="switch-auth" class="outline">${signIn ? '注册新账号' : '已有账号，去登录'}</button>
    </form>`);
  bind('switch-auth', () => {
    if (busy) return;
    authMode = signIn ? 'register' : 'login';
    render();
  });
  bindEmailCode();
  document.querySelector('#join').onsubmit = event => {
    event.preventDefault();
    const form = event.currentTarget;
    action(async () => {
      const body = { ...credentials(form), name: new FormData(form).get('name') };
      account = await submitCredentials(() => api(signIn ? '/auth/login' : '/athletes', body));
      await Preferences.set({ key: storageKey, value: JSON.stringify(account) });
      await loadPlayer();
      const saved = await Preferences.get({ key: pendingKey });
      const queued = saved.value && JSON.parse(saved.value);
      pending = queued?.athleteId === account.id ? queued : null;
      render();
    });
  };
}

function bindLegacyEmail() {
  layout(`<form id="bind-email" class="panel"><h1>绑定登录邮箱</h1>
    <p>绑定后可用邮箱和密码在其他设备登录，训练记录和好友码会跟随账号。</p>
    ${emailFields({ verify: config.email_verification_required })}
    <button class="primary">绑定邮箱</button>
    <button type="button" id="cancel-binding" class="outline">返回</button>
  </form>`);
  bind('cancel-binding', render);
  bindEmailCode();
  document.querySelector('#bind-email').onsubmit = event => {
    event.preventDefault();
    const form = event.currentTarget;
    action(async () => {
      const profile = await submitCredentials(() => api('/player/email', credentials(form)), bindLegacyEmail);
      account = { ...account, ...profile };
      stats = { ...stats, ...profile };
      await Preferences.set({ key: storageKey, value: JSON.stringify(account) });
      render();
      notice('邮箱和密码已绑定。');
    });
  };
}

function training() {
  layout(`<section class="arena-banner" style="--art:url('${warrior}')">
      <p class="kicker">DAILY TRAINING</p><h1>今日修行</h1><p>${stats.today} / ${config.daily_goal} 次 · 按 UTC 统计</p>
      <progress max="${config.daily_goal}" value="${stats.today}" aria-label="训练目标"></progress>
    </section>
    ${config.announcement ? `<p class="panel announcement">${escape(config.announcement)}</p>` : ''}
    <h2>选择运动</h2>
    <div class="exercise-list">${config.exercises.map(exercise => `<button class="movement" data-exercise="${exercise.id}">
      <span><strong>${escape(exercise.name)}</strong><small>${exercise.equipment ? '需' + escape(exercise.equipment) : '无需器械'}</small></span>
      <span>${exercise.unit === 'reps' ? '60 秒挑战' : '计时'}　↗</span></button>`).join('') || '<p>暂无开放运动</p>'}</div>`);
  root.querySelectorAll('[data-exercise]').forEach(element => element.onclick = () => {
    const exercise = config.exercises.find(item => item.id === element.dataset.exercise);
    prepare(exercise);
  });
}
function prepare(exercise, mode = 'practice', challenge, target) {
  if (!exercise) return notice('该运动目前不可用');
  layout(`<section class="panel"><p class="kicker">${mode !== 'practice' ? '好友 PK · 60 秒' : exercise.unit === 'reps' ? '60 秒挑战' : '姿态计时'}</p>
    <h1>${escape(exercise.name)}</h1>
    <p>${exercise.equipment ? '器械要求：' + escape(exercise.equipment) + '。' : ''}${escape(cameraTips[exercise.id] || '')}</p>
    ${target ? `<p>邀请 ${escape(target.name)} 应战</p>` : ''}
    ${challenge ? `<p>对手 ${escape(challenge.host)} · ${challenge.host_score} 次${challenge.host_source === 'manual' ? '（历史手动成绩）' : ''}</p>` : ''}
    ${exercise.unit === 'reps' ? '<p>识别到起始姿势后开始倒计时，统计 60 秒内的有效次数。</p>' : ''}
    <p>视频只在设备上处理，保存时仅提交成绩和用时。</p>
    ${button('开启摄像头', 'start')}${button('返回', 'back', 'outline')}</section>`);
  bind('start', () => beginCamera({ exercise, mode, challenge, target }));
  bind('back', render);
}
async function beginCamera(setup) {
  const current = {
    ...setup, score: 0, startedAt: null,
    abort: new AbortController(),
  };
  session = current;
  showSession();
  timer = setInterval(tick, 125);
  try {
    const [{ openPoseCamera }, latest] = await Promise.all([import('./camera.js'), api('/config')]);
    if (session !== current) return;
    config = latest;
    const exercise = latest.exercises.find(item => item.id === current.exercise.id);
    if (!exercise) throw new Error('该运动目前不可用');
    current.poseTolerance = setup.mode === 'guest' ? (setup.challenge.pose_tolerance ?? 0) : (exercise.pose_tolerance ?? 0);
    const counter = createMovementCounter(exercise.id, current.poseTolerance);
    const video = document.querySelector('#training-camera');
    const skeleton = createSkeletonOverlay(document.querySelector('#training-skeleton'), video);
    await openPoseCamera({
      video,
      signal: current.abort.signal,
      onFrame(points, now, aspect) {
        if (session !== current) return;
        if (tick()) return;
        skeleton.draw(points);
        const detected = counter.update(points, now, aspect, current.startedAt !== null);
        if (detected.ready && current.startedAt === null) current.startedAt = now;
        current.score = Math.min(1000, detected.score);
        document.querySelector('#score').textContent = current.score;
        const isHold = current.exercise.unit === 'seconds';
        const text = detected.ready ? (isHold ? '姿势有效 · 正在计时' : '已识别 · 做完整动作')
          : detected.pose === 'lost' ? '未识别到完整姿势，请调整机位'
          : detected.pose === 'invalid' ? (isHold ? '姿势无效 · 计时暂停' : '调整姿势，再从起始动作开始')
          : isHold ? '稳定保持，等待计时' : current.startedAt === null ? '请进入起始姿势' : '动作进行中';
        const status = document.querySelector('#pose-status');
        if (status.textContent !== text) status.textContent = text;
      },
      onError(error) { cameraInterrupted(current, error); },
    });
  } catch (error) {
    await cameraInterrupted(current, error);
  }
}
async function cameraInterrupted(current, error) {
  if (session !== current) return;
  stopSession();
  prepare(current.exercise, current.mode, current.challenge, current.target);
  const { cameraError } = await import('./camera.js').catch(() => ({}));
  notice(cameraError?.(error) || '无法加载动作识别组件，请重试。');
}
function elapsed() {
  return session.startedAt === null ? 0 : Math.max(0, Math.floor((performance.now() - session.startedAt) / 1000));
}
function tick() {
  if (!session) return true;
  const seconds = elapsed();
  const timed = session.exercise.unit === 'reps';
  const limit = timed ? ROUND_SECONDS : 7200;
  if (seconds >= limit) {
    finish(limit);
    return true;
  }
  if (timed) {
    const remaining = ROUND_SECONDS - seconds;
    document.querySelector('#clock').textContent = Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
  }
  return false;
}
function stopSession() {
  clearInterval(timer);
  session?.abort.abort();
  session = null;
}
function showSession() {
  const { exercise } = session;
  root.innerHTML = `<main class="camera-session" aria-label="${escape(exercise.name)}训练">
    <video id="training-camera" playsinline autoplay muted aria-label="实时摄像头画面"></video>
    <canvas id="training-skeleton" aria-hidden="true"></canvas>
    <div class="camera-actions">
      ${button('结束并保存', 'finish', 'camera-action')}
      ${button('放弃训练', 'cancel', 'camera-action')}
    </div>
    <div class="camera-status">
      <p id="pose-status" role="status">正在准备摄像头和动作识别…</p>
    </div>
    <div class="camera-score">
      ${exercise.unit === 'reps' ? '<span id="clock" aria-label="剩余时间">1:00</span>' : ''}
      <strong id="score">0</strong>
      <span>${exercise.unit === 'seconds' ? '有效保持秒数' : '有效次数'}</span>
    </div>
  </main>`;
  bind('finish', () => {
    if (!tick()) finish(Math.max(1, elapsed()));
  });
  bind('cancel', () => {
    stopSession();
    render();
  });
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden || !session) return;
  const video = document.querySelector('#training-camera');
  // The permission prompt can appear before the camera is attached.
  if (!video?.srcObject) return;
  const current = session;
  cameraInterrupted(current, new Error('训练已中断，摄像头已关闭。重新开启可开始新一轮。'));
});
window.addEventListener('pagehide', stopSession);
function workoutId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(18)), byte => byte.toString(16).padStart(2, '0')).join('');
}
function finish(duration) {
  const current = session;
  if (!current) return;
  stopSession();
  if (current.exercise.unit === 'seconds') current.score = Math.min(current.score, duration);
  const early = current.exercise.unit === 'reps' && duration < ROUND_SECONDS;
  const round = {
    athleteId: account.id,
    workout: { id: workoutId(), exerciseId: current.exercise.id, score: current.score, duration, source: 'camera', poseTolerance: current.poseTolerance },
    mode: early ? 'practice' : current.mode,
    message: early && current.mode !== 'practice' ? '未满 60 秒，成绩仅保存为个人训练。' : '',
    challenge: current.challenge?.code,
    targetId: current.target?.id,
    name: current.exercise.name,
    unit: current.exercise.unit,
  };
  if (!current.score) {
    result = { ...round, xp: 0, message: '本轮没有识别到有效成绩。' };
    return render();
  }
  pending = round;
  render();
  action(savePending);
}
async function savePending() {
  await Preferences.set({ key: pendingKey, value: JSON.stringify(pending) });
  const workout = await api('/player/workouts', pending.workout);
  let match;
  if (pending.mode === 'host') {
    try {
      match = await api('/player/challenges', { workoutId: workout.id, targetId: pending.targetId });
    } catch (error) {
      if (error.status !== 400 && error.status !== 409) throw error;
      result = { ...pending, xp: workout.xp, message: error.message + '。训练记录已保存。' };
    }
  }
  if (pending.mode === 'guest') {
    try {
      match = await api('/player/challenges/' + pending.challenge + '/answer', { workoutId: workout.id });
    } catch (error) {
      if (error.status !== 409 && error.status !== 404) throw error;
      result = { ...pending, xp: workout.xp, message: error.message + '。训练记录已保存。' };
    }
  }
  result ||= { ...pending, xp: workout.xp, match };
  await Preferences.remove({ key: pendingKey });
  pending = null;
  try { await loadPlayer(); } catch (error) { result.message ||= error.message; }
  render();
}
function challengeCard(match) {
  const hasGuest = match.guest_score !== null;
  const score = hasGuest ? `${match.host_score} : ${match.guest_score}` : String(match.host_score);
  const winner = !hasGuest ? '' : match.host_score === match.guest_score ? '平局' :
    (match.host_score > match.guest_score ? match.host : match.guest) + ' 获胜';
  return `<article class="panel match-card"><p class="kicker">${statusLabel(match.status)} · ${escape(match.exercise)} · 60 秒</p>
    <strong>${escape(match.host)}${hasGuest ? ' · ' + escape(match.guest) : match.target ? ' → ' + escape(match.target) : ''}</strong>
    <div class="match-score">${score}</div>
    ${winner ? `<p>${escape(winner)}</p>` : ''}
    ${match.target_id ? '' : `<p>挑战码 <code>${escape(match.code)}</code></p>`}
    ${match.status === 'open' && match.host_id !== account.id &&
      (!match.target_id || match.target_id === account.id) ? `<button class="primary" data-answer="${match.code}">应战</button>` : ''}
    </article>`;
}
function openChallenge(match) {
  const exercise = config.exercises.find(item => item.id === match.exercise_id);
  layout(`<h1>好友挑战</h1>${challengeCard(match)}${button('返回竞技场', 'back', 'outline')}`);
  bind('back', render);
  root.querySelector('[data-answer]')?.addEventListener('click', () => prepare(exercise, 'guest', match));
}
function arena() {
  layout(`<h1>竞技场</h1><p>选一个动作，邀请对手进行 60 秒异步挑战。</p>
    <section class="panel"><label for="pk-exercise">运动项目</label><select id="pk-exercise">${config.exercises.filter(e => e.unit === 'reps')
      .map(e => `<option value="${e.id}">${escape(e.name)}</option>`).join('')}</select>
      <div class="pk-options">${button('指定好友', 'friend')}${button('附近的人', 'nearby')}
      ${button('项目排行榜', 'ranking')}${button('创建分享码', 'host', 'outline')}</div>
      <div id="opponents"></div></section>
    <form id="lookup" class="panel"><label for="code">输入好友分享的挑战码</label>
      <input id="code" required minlength="8" maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="例如 AB123456">
      <button class="primary">查看挑战</button></form>
    <h2>我的挑战</h2>${challenges.map(challengeCard).join('') || '<p>收到邀请或发起挑战后，会在这里看到它。</p>'}`);

  const panel = document.querySelector('#opponents');
  const picker = document.querySelector('#pk-exercise');
  const selected = () => config.exercises.find(exercise => exercise.id === picker.value);
  let source;
  function showOpponents(entries, empty) {
    panel.querySelector('#opponent-list').innerHTML = entries.map((user, index) => `<div class="record">
      <span>${escape(user.name)}<small>${escape(user.distance || (user.score != null ? user.score + ' 次' : '好友'))}</small></span>
      ${user.id === account.id ? '<small>你</small>' : `<button class="outline" data-opponent="${index}">邀请</button>`}</div>`).join('') || `<p>${empty}</p>`;
    panel.querySelectorAll('[data-opponent]').forEach(element =>
      element.onclick = () => prepare(selected(), 'host', null, entries[Number(element.dataset.opponent)]));
  }
  async function showRanking() {
    if (!selected()) throw new Error('暂无开放项目');
    const exercise = selected();
    const entries = await api('/player/leaderboard/' + exercise.id);
    if (source !== 'ranking' || selected()?.id !== exercise.id) return;
    panel.innerHTML = '<p>近 7 天单场最佳 · 60 秒摄像头识别成绩榜</p><div id="opponent-list"></div>';
    showOpponents(entries, '该项目暂无 60 秒成绩。');
  }
  async function showNearby() {
    const nearby = await api('/player/nearby');
    if (source !== 'nearby') return;
    panel.innerHTML = `<p>开启后，你会在附近约 10 公里内被发现 24 小时。其他用户只看到距离范围。${nearby.enabled ? ' 已开启。' : ''}</p>
      ${button(nearby.enabled ? '更新粗略位置' : '开启附近发现', 'enable-location', 'outline')}
      ${nearby.enabled ? button('关闭并删除位置', 'disable-location', 'outline') : ''}
      <div id="opponent-list"></div>`;
    showOpponents(nearby.entries, nearby.enabled ? '暂时没有其他开启发现的用户。' : '开启发现后查看附近的人。');
    bind('enable-location', () => action(async () => {
      const { coords } = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 12000 });
      await api('/player/nearby', {
        latitude: Math.round(coords.latitude * 100) / 100,
        longitude: Math.round(coords.longitude * 100) / 100,
      });
      await showNearby();
    }));
    bind('disable-location', () => action(async () => { await api('/player/nearby', undefined, 'DELETE'); await showNearby(); }));
  }
  bind('host', () => prepare(selected(), 'host'));
  bind('friend', () => {
    source = 'friend';
    panel.innerHTML = `<form id="friend-lookup"><label for="friend-code">好友码（对方武士页可见）</label>
      <input id="friend-code" required maxlength="8" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="例如 AB123456">
      <button class="outline">查找好友</button></form><div id="opponent-list"></div>`;
    document.querySelector('#friend-lookup').onsubmit = event => {
      event.preventDefault();
      action(async () => {
        const code = document.querySelector('#friend-code').value.trim().toUpperCase();
        if (!/^[A-Z]{2}[0-9]{6}$/.test(code)) throw new Error('请输入两位字母和六位数字，例如 AB123456');
        const user = await api('/player/friends/' + code);
        if (source === 'friend') showOpponents([user], '');
      });
    };
  });
  bind('nearby', () => { source = 'nearby'; action(showNearby); });
  bind('ranking', () => { source = 'ranking'; action(showRanking); });
  picker.onchange = () => { if (source === 'ranking') action(showRanking); };
  root.querySelectorAll('[data-answer]').forEach(element => element.onclick = () => {
    const match = challenges.find(item => item.code === element.dataset.answer);
    prepare(config.exercises.find(exercise => exercise.id === match.exercise_id), 'guest', match);
  });
  document.querySelector('#lookup').onsubmit = event => {
    event.preventDefault();
    action(async () => {
      const code = document.querySelector('#code').value.trim().toUpperCase();
      if (!/^(?:[A-Z]{2}[0-9]{6}|[A-F0-9]{16})$/.test(code)) throw new Error('请输入两位字母和六位数字，例如 AB123456');
      openChallenge(await api('/player/challenges/' + code));
    });
  };
}
function profile() {
  layout(`<h1>我的武士</h1><section class="panel">
    <p class="kicker">训练档案</p><h2>${escape(stats.name)}</h2>
    ${stats.email ? `<p>登录邮箱：${escape(stats.email)}${stats.email_verified_at ? ' · 已验证' : ''}</p>` : button('绑定邮箱和密码', 'bind-account-email', 'outline')}
    <label for="my-friend-code">我的好友码</label><input id="my-friend-code" readonly value="${escape(stats.friend_code)}" onclick="this.select()">
    <div class="summary"><strong>Lv.${Math.floor(stats.xp / 100) + 1}</strong><strong>${stats.xp} XP</strong><strong>${stats.sessions} 场</strong></div>
    <progress max="100" value="${stats.xp % 100}" aria-label="升级进度"></progress></section>
    <h2>近期训练</h2><section class="panel">${stats.history.map(item => `<div class="record"><span>${escape(item.name)}
      <small>${new Date(item.created_at).toLocaleString('zh-CN')}</small></span><strong>${item.score} ${unit(item.unit)}</strong></div>`).join('') || '<p>还没有训练记录。</p>'}</section>
    ${stats.email ? button('退出登录', 'sign-out', 'outline') : ''}`);
  bind('bind-account-email', bindLegacyEmail);
  bind('sign-out', () => action(async () => {
    await api('/player/session', undefined, 'DELETE');
    await clearAccount();
    render();
  }));
}
async function clearAccount() {
  await Preferences.remove({ key: storageKey });
  account = null;
  stats = null;
  challenges = [];
  pending = null;
  result = null;
  tab = 'train';
  authMode = 'login';
}
function render() {
  if (session) return;
  if (!account) return login();
  if (pending) {
    layout(`<section class="panel"><h1>保存训练成绩</h1><p>${escape(pending.name)} · ${pending.workout.score} ${unit(pending.unit)}</p>
      ${button('保存或重试', 'retry')}${button('丢弃待保存成绩', 'discard', 'outline')}</section>`);
    bind('retry', () => action(savePending));
    bind('discard', () => action(async () => {
      if (!window.confirm('清除本机待处理记录？已经上传的训练将保留。')) return;
      await Preferences.remove({ key: pendingKey });
      pending = null;
      await loadPlayer();
      render();
    }));
    return;
  }
  if (result) {
    layout(`<section class="panel"><p class="kicker">训练结算</p><h1>${escape(result.name)}</h1>
      <div class="summary"><strong>${result.workout.score} ${unit(result.unit)}</strong><strong>+${result.xp} XP</strong></div>
      ${result.message ? `<p>${escape(result.message)}</p>` : ''}</section>
      ${result.match ? challengeCard(result.match) : ''}${button('完成', 'done')}`);
    bind('done', () => {
      tab = result.mode === 'practice' ? 'profile' : 'pk';
      result = null;
      render();
    });
    return;
  }
  if (!stats) return login();
  if (tab === 'pk') return arena();
  if (tab === 'profile') return profile();
  training();
}
async function init() {
  layout('<p>正在连接训练服务…</p>');
  try {
    const [stored, queued, settings] = await Promise.all([
      Preferences.get({ key: storageKey }), Preferences.get({ key: pendingKey }), api('/config'),
    ]);
    account = stored.value ? JSON.parse(stored.value) : null;
    config = settings;
    if (account) {
      const saved = queued.value && JSON.parse(queued.value);
      if (saved && (!saved.athleteId || saved.athleteId === account.id)) {
        pending = { ...saved, athleteId: account.id };
        if (!saved.athleteId) await Preferences.set({ key: pendingKey, value: JSON.stringify(pending) });
      }
      try {
        await loadPlayer();
      } catch (error) {
        if (error.status !== 401) throw error;
        await clearAccount();
      }
    }
    render();
  } catch (error) {
    layout(`<section class="panel"><h1>无法打开训练中心</h1><p>${escape(error.message)}</p>${button('重新连接', 'reconnect')}</section>`);
    bind('reconnect', init);
  }
}
init();
