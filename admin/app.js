const root = document.querySelector('#app');
let token = '';
let data;
let tab = 'exercises';
let busy = false;
const sections = { exercises: '运动项目', athletes: '用户', workouts: '训练记录', challenges: '好友挑战', settings: '运营设置' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const date = value => value ? new Date(value).toLocaleString('zh-CN') : '—';
const measure = unit => unit === 'reps' ? '次' : '秒';

async function api(route, method = 'GET', body) {
  const response = await fetch('/api/admin/' + route, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '管理操作失败');
  return result;
}
function status(message) {
  document.querySelector('#status').textContent = message;
}
async function run(operation) {
  if (busy) return;
  busy = true;
  status('');
  try { await operation(); } catch (error) { status(error.message); }
  finally { busy = false; }
}
function table(headers, rows) {
  return `<div class="panel table"><table><thead><tr>${headers.map(title => '<th>' + title + '</th>').join('')}</tr></thead><tbody>${
    rows.length ? rows.map(row => '<tr>' + row.map(cell => '<td>' + cell + '</td>').join('') + '</tr>').join('')
      : '<tr><td colspan="' + headers.length + '">暂无记录</td></tr>'
  }</tbody></table></div>`;
}
const toggle = row => `<button data-id="${row.id}" data-enabled="${!row.enabled}">${row.enabled ? '停用' : '启用'}</button>`;
function toleranceControl(row) {
  const id = escape(row.id);
  return `<form class="tolerance-form" data-tolerance="${id}">
    <input aria-label="${escape(row.name)}容错档位" type="number" inputmode="numeric" min="-5" max="5" step="1" required value="${row.pose_tolerance ?? 0}">
    <button type="submit">保存</button>
  </form>`;
}
function content() {
  switch (tab) {
    case 'exercises':
      return `<p>动作容错档位可在 −5 到 +5 之间调整。0 为标准，负数更严格，正数更宽松。每档调整 2° 或参考距离的 2%，新训练开始时生效。</p>${
        table(['项目','器械','单位','状态','动作容错档位','操作'], data.exercises.map(row =>
          [escape(row.name), escape(row.equipment || '无'), measure(row.unit), row.enabled ? '开放' : '停用', toleranceControl(row), toggle(row)]))}`;
    case 'athletes':
      return table(['用户名','邮箱','注册时间','状态','操作'], data.athletes.map(row =>
        [escape(row.username?.startsWith('~') ? row.username : row.name), row.email ? escape(row.email) + (row.email_verified_at ? ' · 已验证' : ' · 未验证') : '未绑定', date(row.created_at), row.enabled ? '正常' : '停用', toggle(row)]));
    case 'workouts':
      return table(['用户','运动','成绩','来源','记录时间'], data.workouts.map(row =>
        [escape(row.athlete), escape(row.exercise), row.score + ' ' + measure(row.unit), row.source === 'camera' ? '摄像头识别' : '手动记录', date(row.created_at)]));
    case 'challenges':
      return table(['运动','发起人','指定对手','应战人','比分','状态','创建时间'], data.challenges.map(row => [
        escape(row.exercise), escape(row.host), escape(row.target || '开放挑战'), escape(row.guest || '—'), row.host_score + ' : ' + (row.guest_score ?? '—'),
        { open: '待应战', finished: '已结算', expired: '已过期' }[row.status], date(row.created_at),
      ]));
    default:
      return `<form id="settings" class="panel form-panel"><h2>每日训练与公告</h2>
        <label for="goal">每日目标（次数，UTC）</label><input id="goal" type="number" min="1" max="1000" value="${data.settings.daily_goal}" required>
        <label for="announcement">客户端首页公告</label><textarea id="announcement" rows="4" maxlength="300">${escape(data.settings.announcement)}</textarea>
        <h2>邮箱验证</h2>
        <label class="settings-checkbox"><input type="checkbox" id="email-verification" ${data.settings.email_verification_required ? 'checked' : ''} ${!data.settings.email_delivery_configured && !data.settings.email_verification_required ? 'disabled' : ''}> 注册和绑定邮箱时要求验证码</label>
        <p>${data.settings.email_delivery_configured ? '邮件服务已配置。' : '请先配置 RESEND_API_KEY 和 EMAIL_FROM。'} 默认关闭。</p>
        <button class="primary">保存设置</button></form>`;
  }
}
function render() {
  root.innerHTML = `<header><div><strong><b>⛩</b> RONIN</strong><small>管理后台</small></div>${data ? '<div><button id="refresh">刷新</button> <button id="logout">退出</button></div>' : ''}</header>
    <main><div id="status" role="status"></div>${data ? `<h1>运营概览</h1><div class="metrics">
    ${[['用户', data.counts.athletes],['训练记录', data.counts.workouts],['好友挑战', data.counts.challenges]].map(([label,value]) => `<div class="metric"><small>${label}</small><strong>${value}</strong></div>`).join('')}</div>
    <nav class="tabs" aria-label="管理功能">${Object.entries(sections).map(([id,label]) => `<button data-tab="${id}" aria-current="${tab === id ? 'page' : 'false'}">${label}</button>`).join('')}</nav>
    ${content()}` : '<form id="login" class="panel login"><h1>管理员登录</h1><label for="key">管理密钥</label><input type="password" id="key" required autocomplete="current-password"><button class="primary">登录</button></form>'}</main>`;
  root.querySelector('#login')?.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      token = root.querySelector('#key').value;
      try { data = await api('dashboard'); } catch (error) { token = ''; throw error; }
      render();
    });
  });
  root.querySelector('#logout')?.addEventListener('click', () => { if (!busy) { token = ''; data = null; render(); } });
  root.querySelector('#refresh')?.addEventListener('click', () => run(async () => { data = await api('dashboard'); render(); }));
  root.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => { if (!busy) { tab = button.dataset.tab; render(); } });
  root.querySelectorAll('[data-id]').forEach(button => button.onclick = () => run(async () => {
    await api(tab + '/' + button.dataset.id, 'PATCH', { enabled: button.dataset.enabled === 'true' });
    data = await api('dashboard');
    render();
    status('状态已更新');
  }));
  root.querySelectorAll('form[data-tolerance]').forEach(form => form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      const input = form.querySelector('input');
      const { pose_tolerance } = await api('exercises/' + encodeURIComponent(form.dataset.tolerance), 'PATCH', {
        poseTolerance: input.valueAsNumber,
      });
      data.exercises.find(item => item.id === form.dataset.tolerance).pose_tolerance = pose_tolerance;
      input.value = pose_tolerance;
      status('动作容错档位已保存');
    });
  });
  root.querySelector('#settings')?.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const dailyGoal = root.querySelector('#goal').valueAsNumber;
      const announcement = root.querySelector('#announcement').value;
      data.settings = await api('settings', 'PATCH', { dailyGoal, announcement, emailVerificationRequired: root.querySelector('#email-verification').checked });
      render();
      status('设置已保存');
    });
  });
}
render();
