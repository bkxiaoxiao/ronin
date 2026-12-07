// Side views use six joints ordered from shoulder to ankle.
// The front view draws both sides so the open/close motion is visible.
const guideFrames = {
  pushup: {
    labels: ['撑直手臂', '屈肘下降'], note: '身体保持直线，下放后撑回起点。',
    frames: [
      [[51,44],[49,62],[46,82],[82,55],[106,65],[127,76]],
      [[44,68],[60,66],[46,82],[79,70],[104,72],[127,76]],
    ],
  },
  pullup: {
    labels: ['伸直悬垂', '下巴过杠'], note: '从悬垂上拉，到顶后控制下放。',
    bar: true,
    frames: [
      [[76,50],[69,37],[61,24],[78,70],[79,86],[80,101]],
      [[76,29],[61,45],[61,24],[78,54],[79,77],[80,101]],
    ],
  },
  squat: {
    labels: ['站直', '髋部向后下蹲'], note: '脚掌踩稳，蹲下后站直。',
    frames: [
      [[70,27],[58,39],[46,41],[71,51],[72,69],[72,83]],
      [[61,44],[47,47],[37,44],[75,67],[55,67],[72,83]],
    ],
  },
  situp: {
    labels: ['躺下准备', '抬起躯干'], note: '肩部离地坐起，再缓慢回落。',
    frames: [
      [[44,78],[57,64],[54,73],[79,82],[104,61],[126,82]],
      [[60,55],[71,66],[67,61],[79,82],[104,61],[126,82]],
    ],
  },
  plank: {
    labels: ['摆好肘撑姿势', '保持身体成一直线'], note: '肘在肩下。髋部下沉或抬高时暂停计时。',
    frames: [
      [[44,54],[44,82],[28,82],[79,60],[105,67],[127,76]],
      [[44,54],[44,82],[28,82],[79,63],[105,70],[127,76]],
    ],
  },
  jumpingjack: {
    labels: ['并脚，手臂下垂', '开脚，双手举过头'], note: '打开再合拢，完成一次。',
    front: true,
    frames: [
      [[64,38],[59,51],[57,64],[66,61],[65,73],[64,84]],
      [[64,36],[55,25],[52,13],[66,57],[55,69],[44,84]],
    ],
  },
};
const gold = '#e3ba72';
const ivory = '#f0ebdd';

export function movementGuide(exercise) {
  const demo = guideFrames[exercise];
  if (!demo) return '';
  const angle = demo.front ? '正面' : exercise === 'pullup' ? '侧前方' : '侧面';
  return `<details class="movement-guide" open>
    <summary>动作示范 <span>${angle}机位</span></summary>
    <div class="movement-guide-body">
      <canvas id="movement-guide-canvas" width="288" height="196" aria-hidden="true"></canvas>
      <div><strong id="movement-guide-phase">${demo.labels[0]}</strong><p>${demo.note}</p>
        <button type="button" class="guide-playback" id="movement-guide-playback">暂停示范</button></div>
    </div></details>`;
}

function drawDemo(ctx, demo, progress) {
  const a = demo.frames[0];
  const b = demo.frames[1];
  const joints = a.map(([x, y], i) => [x + (b[i][0] - x) * progress, y + (b[i][1] - y) * progress]);
  const [shoulder, elbow, wrist, hip, knee, ankle] = joints;
  const mirror = ([x, y]) => [144 - x, y];
  const stroke = (points, color, width) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.stroke();
  };
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.clearRect(0, 0, 144, 98);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (demo.bar) {
    ctx.translate(0, -8);
    stroke([[26,24],[117,24]], '#666354', 2);
  } else stroke([[12,87],[133,87]], '#55514a', 1);
  stroke([wrist, elbow, shoulder, hip, knee, ankle], ivory, 3.1);
  if (demo.front) {
    stroke([wrist, elbow, shoulder].map(mirror), ivory, 3.1);
    stroke([hip, knee, ankle].map(mirror), ivory, 3.1);
    stroke([shoulder, mirror(shoulder)], ivory, 3.1);
    stroke([hip, mirror(hip)], ivory, 3.1);
  }
  const head = demo.front ? [72, shoulder[1] - 9] : demo.bar ? [shoulder[0]-2,shoulder[1]-10] :
    [shoulder[0] + (shoulder[0] - hip[0]) * .28, shoulder[1] - 8];
  ctx.strokeStyle = ivory;
  ctx.lineWidth = 2.3;
  ctx.beginPath();
  ctx.arc(...head, 5.8, 0, Math.PI * 2);
  ctx.stroke();
  for (const [x, y] of demo.front ? [...joints, ...joints.map(mirror)] : joints) {
    ctx.fillStyle = gold;
    ctx.beginPath();
    ctx.arc(x, y, 2.1, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function playMovementGuide(exercise, root) {
  const demo = guideFrames[exercise];
  const canvas = root.querySelector('#movement-guide-canvas');
  if (!demo || !canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const label = root.querySelector('#movement-guide-phase');
  const playback = root.querySelector('#movement-guide-playback');
  const details = canvas.closest('details');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let running = !reduceMotion;
  let frame;
  let base = performance.now();
  let pausedAt = base;
  let lastDraw = -Infinity;
  let phase;

  function paint(now) {
    const cycle = ((now - base) % 3200) / 3200;
    const progress = (1 - Math.cos(cycle * 2 * Math.PI)) / 2;
    const nextPhase = progress >= .5 ? 1 : 0;
    if (nextPhase !== phase) {
      phase = nextPhase;
      label.textContent = demo.labels[phase];
    }
    drawDemo(ctx, demo, progress);
  }
  function loop(now) {
    if (!running || !details.open) return;
    if (now - lastDraw >= 42) {
      lastDraw = now;
      paint(now);
    }
    frame = requestAnimationFrame(loop);
  }
  function sync() {
    playback.textContent = running ? '暂停示范' : '播放示范';
    cancelAnimationFrame(frame);
    if (running && details.open) frame = requestAnimationFrame(loop);
  }
  playback.onclick = () => {
    const now = performance.now();
    if (running) pausedAt = now;
    else base += now - pausedAt;
    running = !running;
    sync();
  };
  details.addEventListener('toggle', sync);
  paint(base);
  sync();
  return () => {
    running = false;
    cancelAnimationFrame(frame);
    details.removeEventListener('toggle', sync);
  };
}
