// Pure game / recognition logic. No DOM, no camera: unit-testable in Node.
//
// Coordinate conventions (important, do not flip casually):
// - Landmarks come from the RAW camera frame: x grows to the right of the
//   raw image, y grows downward. The preview is mirrored with CSS only;
//   landmark coordinates are NOT mirrored.
// - The player faces the camera/screen, so the player's own left is the
//   raw image's right (+x). All directions returned here are from the
//   PLAYER's point of view (facing the screen):
//     pointing to player's left  => raw dx > 0  => player dx = -raw dx
//     turning head to player's left => nose moves toward raw +x
//   In the mirrored preview both of these appear on the left side of the
//   preview, matching what the player feels. 

export const GESTURES = ['rock', 'scissors', 'paper'];
export const DIRECTIONS = ['up', 'down', 'left', 'right'];

export const GESTURE_LABEL = { rock: '石頭', scissors: '剪刀', paper: '布' };
export const GESTURE_EMOJI = { rock: '✊', scissors: '✌️', paper: '🖐️' };
export const DIRECTION_LABEL = { up: '上', down: '下', left: '左', right: '右' };
export const DIRECTION_ARROW = { up: '⬆️', down: '⬇️', left: '⬅️', right: '➡️' };
// Computer pointing finger, drawn from the player's view of the screen:
// "left" means the player's left, i.e. screen-left.
export const POINT_EMOJI = { up: '👆', down: '👇', left: '👈', right: '👉' };

export function randomChoice(list, rng = Math.random) {
  return list[Math.floor(rng() * list.length) % list.length];
}

/** @returns {'player'|'computer'|'tie'} */
export function rpsWinner(player, computer) {
  if (player === computer) return 'tie';
  const beats = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
  return beats[player] === computer ? 'player' : 'computer';
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Finger definitions: [name, tipIndex, pipIndex] in MediaPipe hand landmarks.
const FINGERS = [
  ['index', 8, 6],
  ['middle', 12, 10],
  ['ring', 16, 14],
  ['pinky', 20, 18],
];

/**
 * Which of index/middle/ring/pinky are extended.
 * A finger counts as extended when its tip is clearly farther from the
 * wrist than its PIP joint. Distance-based, so it works at any hand angle.
 */
export function fingerStates(landmarks) {
  const wrist = landmarks[0];
  const states = {};
  for (const [name, tip, pip] of FINGERS) {
    const ratio = dist(landmarks[tip], wrist) / Math.max(dist(landmarks[pip], wrist), 1e-6);
    states[name] = { extended: ratio > 1.12, ratio: Number(ratio.toFixed(3)) };
  }
  // Thumb: tip far from pinky base means open. Only used for debug/paper tolerance.
  const thumbRatio = dist(landmarks[4], landmarks[17]) / Math.max(dist(landmarks[2], landmarks[17]), 1e-6);
  states.thumb = { extended: thumbRatio > 1.05, ratio: Number(thumbRatio.toFixed(3)) };
  return states;
}

/**
 * Classify rock / scissors / paper from 21 hand landmarks.
 * Returns null when ambiguous (better to ask again than to misjudge).
 */
export function classifyGesture(landmarks) {
  if (!landmarks || landmarks.length < 21) return null;
  const f = fingerStates(landmarks);
  const ext = ['index', 'middle', 'ring', 'pinky'].filter((n) => f[n].extended);
  if (ext.length <= 1) return 'rock'; // fist (allow one stray finger)
  if (f.index.extended && f.middle.extended && !f.ring.extended && !f.pinky.extended) {
    return 'scissors';
  }
  if (ext.length === 4) return 'paper';
  if (ext.length === 3 && f.thumb.extended) return 'paper'; // one finger slightly bent
  return null;
}

/**
 * Pointing direction from the index finger (MCP joint 5 -> tip 8).
 * Returns { direction, dx, dy, magnitude } with dx/dy in PLAYER view
 * coordinates (dx<0 = player's left, dy<0 = up), or null if too weak.
 */
export function pointDirection(landmarks, minMagnitude = 0.045) {
  if (!landmarks || landmarks.length < 21) return null;
  const base = landmarks[5];
  const tip = landmarks[8];
  const rawDx = tip.x - base.x;
  const rawDy = tip.y - base.y;
  const dx = -rawDx; // raw +x is player's left; flip to player view
  const dy = rawDy;
  const magnitude = Math.hypot(dx, dy);
  if (magnitude < minMagnitude) return null;
  const direction =
    Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'up' : 'down';
  return { direction, dx, dy, magnitude };
}

// Face landmark indices (MediaPipe FaceMesh / FaceLandmarker, 468 points).
export const FACE = {
  noseTip: 1,
  forehead: 10,
  chin: 152,
  cheekA: 234, // one side of the face
  cheekB: 454, // other side
  eyeA: 33,
  eyeB: 263,
};

/**
 * Head pose offsets from face landmarks.
 * yawOffset: nose x relative to face centre, in units of face width.
 *   Positive = nose toward raw +x = player turned to THEIR left.
 * pitchOffset: nose y below the eye line, in units of face height.
 *   Larger = looking down, smaller = looking up.
 */
export function headPose(landmarks) {
  if (!landmarks || landmarks.length < 468) return null;
  const nose = landmarks[FACE.noseTip];
  const cheekA = landmarks[FACE.cheekA];
  const cheekB = landmarks[FACE.cheekB];
  const eyeY = (landmarks[FACE.eyeA].y + landmarks[FACE.eyeB].y) / 2;
  const faceWidth = Math.max(Math.abs(cheekB.x - cheekA.x), 1e-6);
  const faceHeight = Math.max(Math.abs(landmarks[FACE.chin].y - landmarks[FACE.forehead].y), 1e-6);
  const centerX = (cheekA.x + cheekB.x) / 2;
  return {
    yawOffset: (nose.x - centerX) / faceWidth,
    pitchOffset: (nose.y - eyeY) / faceHeight,
    faceWidth,
    faceHeight,
  };
}

export const DEFAULT_HEAD = {
  yawThreshold: 0.1, // |yawOffset - neutral| needed to count as a turn
  pitchThreshold: 0.11, // |pitchOffset - neutral| needed
  neutralYaw: 0,
  neutralPitch: 0.27, // typical nose-below-eyes ratio looking straight
};

/**
 * Head-turn direction from the player's point of view, or null when the
 * head is near neutral / below threshold. Dominant axis wins, with each
 * axis normalised by its own threshold.
 */
export function headDirection(landmarks, cfg = DEFAULT_HEAD) {
  const pose = headPose(landmarks);
  if (!pose) return null;
  const yaw = pose.yawOffset - cfg.neutralYaw; // + = player's left
  const pitch = pose.pitchOffset - cfg.neutralPitch; // + = down
  const yawScore = Math.abs(yaw) / cfg.yawThreshold;
  const pitchScore = Math.abs(pitch) / cfg.pitchThreshold;
  let direction = null;
  if (Math.max(yawScore, pitchScore) >= 1) {
    direction =
      yawScore >= pitchScore ? (yaw > 0 ? 'left' : 'right') : pitch > 0 ? 'down' : 'up';
  }
  return { direction, yaw, pitch, yawScore, pitchScore, pose };
}

/**
 * Majority vote over recent samples [{value, t}] within a time window.
 * Used at the end of a countdown so one noisy frame cannot decide a round.
 * Returns { value, votes, total } or null when nothing usable.
 */
export function majorityVote(samples, now, windowMs = 700) {
  const recent = samples.filter((s) => s.value && now - s.t <= windowMs);
  if (!recent.length) return null;
  const counts = new Map();
  for (const s of recent) counts.set(s.value, (counts.get(s.value) || 0) + 1);
  let best = null;
  for (const [value, votes] of counts) {
    if (!best || votes > best.votes) best = { value, votes, total: recent.length };
  }
  return best;
}
