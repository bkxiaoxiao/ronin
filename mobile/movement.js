const left = { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27, ear: 7 };
const right = { shoulder: 12, elbow: 14, wrist: 16, hip: 24, knee: 26, ankle: 28, ear: 8 };
const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function angle(a, b, c) {
  const scale = gap(a, b) * gap(b, c);
  if (!scale) return 0;
  const dot = (a.x - b.x) * (c.x - b.x) + (a.y - b.y) * (c.y - b.y);
  return Math.acos(Math.min(1, Math.max(-1, dot / scale))) * 180 / Math.PI;
}

function observable(p) {
  return p && (p.visibility ?? 1) >= 0.55 && p.nx >= 0.025 && p.nx <= 0.975 && p.y >= 0.025 && p.y <= 0.975;
}

export const cameraTips = {
  pushup: '从侧面拍摄，将肩、手和脚完整收入画面。先撑直，再下降和撑起。',
  pullup: '从侧前方拍摄，确保单杠、头和全身入镜。每次从手臂伸直开始。',
  squat: '从侧面拍摄，全身入镜。先站直，再下蹲和站起。',
  situp: '从侧面拍摄，将肩、髋和膝完整收入画面。先躺下，再坐起和放下。',
  jumpingjack: '正面拍摄，让双手举过头时、双脚打开时都留在画面内。',
  plank: '从侧面拍摄。肩、髋、踝接近直线，肘或手位于肩下。保持稳定后开始计时。',
};

function evaluate(id, points, aspect, angleMargin, distanceMargin) {
  if (!points) return 'lost';
  const pts = points.map(p => ({ ...p, nx: p.x, x: p.x * aspect }));
  const requirements = {
    pushup: ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle'],
    pullup: ['shoulder', 'elbow', 'wrist', 'ear', 'hip', 'ankle'],
    squat: ['shoulder', 'hip', 'knee', 'ankle'],
    situp: ['shoulder', 'hip', 'knee', 'ankle'],
    plank: ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle'],
  };
  if (id === 'jumpingjack') {
    const [head, ls, rs, lw, rw, lh, rh, la, ra] = [0, 11, 12, 15, 16, 23, 24, 27, 28].map(i => pts[i]);
    if (![head, ls, rs, lw, rw, lh, rh, la, ra].every(observable)) return 'lost';
    const shoulders = gap(ls, rs);
    if (shoulders < 0.08 || (lh.y + rh.y) / 2 <= (ls.y + rs.y) / 2 || (la.y + ra.y) / 2 <= (lh.y + rh.y) / 2) return 'invalid';
    if (Math.max(lw.y, rw.y) < head.y + shoulders * distanceMargin && gap(la, ra) > shoulders * (1.45 - distanceMargin)) return 'away';
    if (lw.y > ls.y - shoulders * distanceMargin && rw.y > rs.y - shoulders * distanceMargin && gap(la, ra) < shoulders * (0.9 + distanceMargin)) return 'home';
    return 'between';
  }
  const required = requirements[id];
  if (!required) return 'invalid';
  const candidates = [left, right].filter(side => required.every(k => observable(pts[side[k]])));
  if (!candidates.length) return 'lost';
  candidates.sort((a, b) => required.reduce((sum, k) => sum + (pts[b[k]].visibility ?? 1) - (pts[a[k]].visibility ?? 1), 0));
  const { shoulder, elbow, wrist, hip, knee, ankle, ear } = Object.fromEntries(
    Object.entries(candidates[0]).map(([key, index]) => [key, pts[index]]),
  );
  const torso = gap(shoulder, hip);
  if (torso < 0.09) return 'invalid';
  const horizontal = Math.abs(shoulder.y - hip.y) < torso * (0.45 + distanceMargin);
  const aligned = angle(shoulder, hip, ankle) >= 155 - angleMargin && (!knee || angle(hip, knee, ankle) >= 155 - angleMargin);
  if (id === 'plank' || id === 'pushup') {
    const elbowAngle = angle(shoulder, elbow, wrist);
    const straightSupport = elbowAngle >= 150 - angleMargin && wrist.y > shoulder.y && Math.abs(wrist.x - shoulder.x) <= torso * (0.75 + distanceMargin);
    const forearmSupport = elbowAngle >= 65 - angleMargin && elbowAngle <= 120 + angleMargin && elbow.y > shoulder.y &&
      Math.abs(elbow.x - shoulder.x) <= torso * (0.5 + distanceMargin) && Math.abs(wrist.y - elbow.y) <= torso * (0.25 + distanceMargin);
    if (id === 'plank') return horizontal && aligned && (straightSupport || forearmSupport) ? 'hold' : 'invalid';
    if (!horizontal || !aligned || wrist.y < shoulder.y) return 'invalid';
    if (straightSupport) return 'home';
    return elbowAngle <= 105 + angleMargin ? 'away' : 'between';
  }
  if (id === 'squat') {
    const kneeAngle = angle(hip, knee, ankle);
    if (angle(shoulder, hip, knee) > 150 - angleMargin && kneeAngle >= 155 - angleMargin && hip.y > shoulder.y && ankle.y > knee.y) return 'home';
    return kneeAngle <= 110 + angleMargin && Math.abs(hip.y - knee.y) <= torso * (0.5 + distanceMargin) && ankle.y > knee.y ? 'away' : 'between';
  }
  if (id === 'situp') {
    if (horizontal && angle(shoulder, hip, knee) >= 120 - angleMargin) return 'home';
    return hip.y - shoulder.y > torso * (0.55 - distanceMargin) && angle(shoulder, hip, knee) <= 95 + angleMargin ? 'away' : 'between';
  }
  if (hip.y <= shoulder.y || ankle.y <= hip.y || wrist.y >= elbow.y) return 'invalid';
  const elbowAngle = angle(shoulder, elbow, wrist);
  if (elbowAngle >= 150 - angleMargin && wrist.y < ear.y) return 'home';
  const approximateChin = ear.y + torso * 0.15;
  return elbowAngle <= 95 + angleMargin && approximateChin <= wrist.y + torso * (0.05 + distanceMargin) ? 'away' : 'between';
}

export function createMovementCounter(exercise, toleranceLevel = 0) {
  const level = Number.isInteger(toleranceLevel) ? Math.max(-5, Math.min(5, toleranceLevel)) : 0;
  // Geometry can vary. Visibility, motion completeness, and timing rules stay fixed.
  const angleMargin = level * 2;
  const distanceMargin = level * 0.02;
  let phase = 'waiting';
  let pose;
  let since = 0;
  let previous;
  let lastRep = -Infinity;
  let score = 0;
  let heldMs = 0;
  let armed = false;
  return {
    update(points, timestamp, aspect = 1, active = true) {
      const observed = evaluate(exercise, points, aspect, angleMargin, distanceMargin);
      const delta = previous == null ? 0 : timestamp - previous;
      if (delta > 300 || delta < 0) {
        phase = 'waiting';
        pose = undefined;
        armed = false;
      }
      previous = timestamp;
      if (pose !== observed) {
        pose = observed;
        since = timestamp;
      }
      const stable = timestamp - since >= (exercise === 'plank' ? 400 : 110);
      if (exercise === 'plank') {
        if (pose !== 'hold') armed = false;
        if (active && armed && pose === 'hold' && delta <= 300) heldMs += delta;
        if (stable && pose === 'hold') armed = true;
        return { score: Math.floor(heldMs / 1000), ready: armed, pose, phase, heldMs };
      }
      if (pose === 'lost' || pose === 'invalid') phase = 'waiting';
      if (stable && pose === 'home') {
        if (active && phase === 'away' && timestamp - lastRep >= 400) {
          score++;
          lastRep = timestamp;
        }
        phase = 'home';
      }
      if (active && stable && pose === 'away' && phase === 'home') phase = 'away';
      return { score, ready: phase === 'home', pose, phase };
    },
  };
}
