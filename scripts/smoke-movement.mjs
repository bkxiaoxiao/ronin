import assert from 'node:assert/strict';
import { createMovementCounter } from '../mobile/movement.js';

const pose = entries => Array.from({ length: 33 }, (_, index) => {
  const point = entries[index];
  return point ? { x: point[0], y: point[1], visibility: 1 } : { x: 0, y: 0, visibility: 0 };
});
const side = (shoulder, elbow, wrist, hip, knee, ankle, ear) =>
  pose({ 11: shoulder, 13: elbow, 15: wrist, 23: hip, 25: knee, 27: ankle, 7: ear });
const plank = side([.25,.50],[.25,.64],[.35,.64],[.50,.52],[.65,.535],[.79,.55]);
const sag = side([.25,.50],[.25,.64],[.35,.64],[.50,.69],[.65,.61],[.79,.55]);
const counter = createMovementCounter('plank');
let at = 0;
function feed(detector, sample, ms, active = true) {
  let result;
  for (let n = 0; n < ms; n += 70) {
    result = detector.update(sample, at, 1, active);
    at += 70;
  }
  return result;
}
assert.equal(feed(counter, sag, 2100).score, 0);
assert.equal(feed(counter, plank, 350).ready, false);
assert.equal(feed(counter, plank, 1330).score, 1);
const stopped = feed(counter, sag, 2100).heldMs;
assert.equal(feed(counter, undefined, 1400).heldMs, stopped);
assert.equal(feed(counter, plank, 1400).score, 2);
const pausedAt = feed(counter, plank, 70).heldMs;
at += 4000;
assert.equal(feed(counter, plank, 70).heldMs, pausedAt);

const examples = {
  pushup: [
    side([.24,.40],[.24,.51],[.24,.62],[.49,.42],[.64,.44],[.80,.46]),
    side([.19,.58],[.30,.56],[.24,.69],[.46,.58],[.64,.58],[.80,.58]),
  ],
  squat: [
    side([.45,.22],null,null,[.45,.44],[.45,.64],[.45,.84]),
    side([.35,.35],null,null,[.44,.59],[.61,.60],[.58,.84]),
  ],
  situp: [
    side([.28,.64],null,null,[.54,.66],[.67,.49],[.80,.66]),
    side([.53,.39],null,null,[.54,.66],[.67,.49],[.80,.66]),
  ],
  pullup: [
    side([.45,.43],[.45,.31],[.45,.17],[.45,.64],null,[.45,.89],[.45,.32]),
    side([.44,.30],[.55,.31],[.45,.20],[.44,.55],null,[.44,.86],[.44,.14]),
  ],
  jumpingjack: [
    pose({0:[.50,.24],11:[.40,.33],12:[.60,.33],15:[.36,.56],16:[.64,.56],23:[.44,.55],24:[.56,.55],27:[.46,.85],28:[.54,.85]}),
    pose({0:[.50,.24],11:[.40,.33],12:[.60,.33],15:[.23,.15],16:[.77,.15],23:[.44,.55],24:[.56,.55],27:[.28,.85],28:[.72,.85]}),
  ],
};
for (const [exercise, [home, away]] of Object.entries(examples)) {
  const detector = createMovementCounter(exercise);
  assert.equal(feed(detector, away, 350).score, 0, exercise);
  assert.equal(feed(detector, home, 350, false).ready, true, exercise);
  assert.equal(feed(detector, away, 350).phase, 'away', exercise);
  assert.equal(feed(detector, home, 350).score, 1, exercise);
  assert.equal(feed(detector, home, 900).score, 1, exercise);
  feed(detector, away, 350);
  feed(detector, undefined, 350);
  assert.equal(feed(detector, home, 350).score, 1, exercise);
}
console.log('PASS: five full rep cycles, no duplicates or lost-tracking reps, plank posture gating and pause/resume');

const borderlineJack = pose({
  0: [.50,.24], 11: [.40,.33], 12: [.60,.33], 15: [.23,.25], 16: [.77,.25],
  23: [.44,.55], 24: [.56,.55], 27: [.28,.85], 28: [.72,.85],
});
for (const level of [-5, 0, 5]) {
  const jack = createMovementCounter('jumpingjack', level);
  feed(jack, examples.jumpingjack[0], 350);
  feed(jack, borderlineJack, 350);
  assert.equal(feed(jack, examples.jumpingjack[0], 350).score, level === 5 ? 1 : 0);

  const hold = createMovementCounter('plank', level);
  const shoulderOffset = side([.25,.50], [.39,.64], [.45,.70], [.50,.52], [.65,.535], [.79,.55]);
  assert.equal(feed(hold, shoulderOffset, 1750).score, level === 5 ? 1 : 0);
  assert.equal(feed(hold, undefined, 1400).pose, 'lost');
}
console.log('PASS: tolerance changes borderline classification without weakening landmark loss gating');
