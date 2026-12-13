// Run: node tests/logic.test.mjs
import assert from 'node:assert';
import {
  rpsWinner, classifyGesture, pointDirection, headDirection, majorityVote,
} from '../js/logic.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

// --- RPS rules ---
check('rps winner/tie', () => {
  assert.equal(rpsWinner('rock', 'scissors'), 'player');
  assert.equal(rpsWinner('scissors', 'rock'), 'computer');
  assert.equal(rpsWinner('paper', 'paper'), 'tie');
  assert.equal(rpsWinner('paper', 'rock'), 'player');
});

// --- synthetic hand builder ---
// Wrist at (0.5, 0.9). Each finger: mcp/pip/dip/tip along a direction;
// "extended" fingers reach far, "folded" tips curl back near the palm.
function makeHand(extended) {
  const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.9 }));
  const bases = { index: [5, 0.42], middle: [9, 0.48], ring: [13, 0.54], pinky: [17, 0.6] };
  for (const [name, [mcp, bx]] of Object.entries(bases)) {
    lm[mcp] = { x: bx, y: 0.65 };
    lm[mcp + 1] = { x: bx, y: 0.52 }; // pip
    lm[mcp + 2] = { x: bx, y: 0.44 }; // dip
    lm[mcp + 3] = extended.includes(name) ? { x: bx, y: 0.3 } : { x: bx, y: 0.62 }; // tip
  }
  lm[0] = { x: 0.5, y: 0.9 }; // wrist
  lm[2] = { x: 0.38, y: 0.72 };
  lm[4] = extended.includes('thumb') ? { x: 0.28, y: 0.55 } : { x: 0.44, y: 0.68 };
  return lm;
}

check('gesture: rock (fist)', () => {
  assert.equal(classifyGesture(makeHand([])), 'rock');
});
check('gesture: scissors (index+middle)', () => {
  assert.equal(classifyGesture(makeHand(['index', 'middle'])), 'scissors');
});
check('gesture: paper (all open)', () => {
  assert.equal(classifyGesture(makeHand(['index', 'middle', 'ring', 'pinky', 'thumb'])), 'paper');
});
check('gesture: ambiguous 3 fingers, thumb closed -> null', () => {
  assert.equal(classifyGesture(makeHand(['index', 'middle', 'ring'])), null);
});

// --- pointing direction, PLAYER view (raw +x = player's left) ---
function pointingHand(tip) {
  const lm = makeHand(['index']);
  lm[5] = { x: 0.5, y: 0.5 };
  lm[8] = tip;
  return lm;
}
check('point up', () => assert.equal(pointDirection(pointingHand({ x: 0.5, y: 0.25 })).direction, 'up'));
check('point down', () => assert.equal(pointDirection(pointingHand({ x: 0.5, y: 0.75 })).direction, 'down'));
check('point player-left = raw +x', () => assert.equal(pointDirection(pointingHand({ x: 0.75, y: 0.5 })).direction, 'left'));
check('point player-right = raw -x', () => assert.equal(pointDirection(pointingHand({ x: 0.25, y: 0.5 })).direction, 'right'));
check('point dominant axis wins on diagonal', () => {
  assert.equal(pointDirection(pointingHand({ x: 0.72, y: 0.38 })).direction, 'left');
  assert.equal(pointDirection(pointingHand({ x: 0.58, y: 0.2 })).direction, 'up');
});
check('point too weak -> null', () => assert.equal(pointDirection(pointingHand({ x: 0.51, y: 0.49 })), null));

// --- synthetic face builder ---
function makeFace({ noseX = 0.5, noseY = 0.5 } = {}) {
  const lm = Array.from({ length: 468 }, () => ({ x: 0.5, y: 0.5 }));
  lm[1] = { x: noseX, y: noseY }; // nose tip
  lm[10] = { x: 0.5, y: 0.15 }; // forehead
  lm[152] = { x: 0.5, y: 0.85 }; // chin (face height 0.7)
  lm[234] = { x: 0.3, y: 0.5 }; // cheek A
  lm[454] = { x: 0.7, y: 0.5 }; // cheek B (face width 0.4)
  lm[33] = { x: 0.42, y: 0.4 }; // eye
  lm[263] = { x: 0.58, y: 0.4 }; // eye; neutral nose y = 0.4 + 0.27*0.7 ~= 0.589
  return lm;
}
const neutralNoseY = 0.4 + 0.27 * 0.7;
check('head neutral -> null', () => {
  assert.equal(headDirection(makeFace({ noseY: neutralNoseY })).direction, null);
});
check('head player-left = nose toward raw +x', () => {
  assert.equal(headDirection(makeFace({ noseX: 0.56, noseY: neutralNoseY })).direction, 'left');
});
check('head player-right = nose toward raw -x', () => {
  assert.equal(headDirection(makeFace({ noseX: 0.44, noseY: neutralNoseY })).direction, 'right');
});
check('head up / down', () => {
  assert.equal(headDirection(makeFace({ noseY: neutralNoseY - 0.12 })).direction, 'up');
  assert.equal(headDirection(makeFace({ noseY: neutralNoseY + 0.12 })).direction, 'down');
});
check('head small movement below threshold -> null', () => {
  assert.equal(headDirection(makeFace({ noseX: 0.515, noseY: neutralNoseY })).direction, null);
});

// --- majority vote ---
check('majority vote picks stable value, ignores stale', () => {
  const now = 10000;
  const samples = [
    { value: 'rock', t: now - 5000 }, // stale
    { value: 'paper', t: now - 300 },
    { value: 'scissors', t: now - 200 },
    { value: 'paper', t: now - 100 },
    { value: 'paper', t: now },
  ];
  const vote = majorityVote(samples, now, 650);
  assert.equal(vote.value, 'paper');
  assert.equal(vote.votes, 3);
  assert.equal(majorityVote([], now), null);
});

console.log(`\nAll ${passed} tests passed.`);
