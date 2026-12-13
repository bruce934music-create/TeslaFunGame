import {
  GESTURES, DIRECTIONS, GESTURE_LABEL, GESTURE_EMOJI, DIRECTION_LABEL,
  DIRECTION_ARROW, POINT_EMOJI, randomChoice, rpsWinner, classifyGesture,
  fingerStates, pointDirection, headDirection, headPose, majorityVote,
  DEFAULT_HEAD,
} from './logic.js';
import { createDetector } from './detector.js';

const $ = (id) => document.getElementById(id);
const els = {
  phase: $('phase-label'), character: $('character'), arrow: $('character-arrow'),
  countdown: $('countdown'), message: $('message'),
  scorePlayer: $('score-player'), scoreComputer: $('score-computer'),
  startPanel: $('start-panel'), errorPanel: $('error-panel'), errorText: $('error-text'),
  gameoverPanel: $('gameover-panel'), gameoverText: $('gameover-text'),
  manualPanel: $('manual-panel'), manualSelected: $('manual-selected'),
  preview: $('preview'), overlay: $('overlay'), detectorStatus: $('detector-status'),
  liveGesture: $('live-gesture'), livePoint: $('live-point'), liveHead: $('live-head'),
  debugPanel: $('debug-panel'), debugText: $('debug-text'),
  btnMute: $('btn-mute'), btnStartCamera: $('btn-start-camera'),
};
const WIN_SCORE = 5;
const debugMode = new URLSearchParams(location.search).get('debug') === '1';
if (debugMode) els.debugPanel.hidden = false;

const state = {
  mode: null, // 'camera' | 'manual'
  phase: 'idle',
  scores: { player: 0, computer: 0 },
  runId: 0,
  muted: false,
  detector: null,
  stream: null,
  manual: { gesture: null, direction: null },
  headCfg: { ...DEFAULT_HEAD },
  buffers: { gesture: [], point: [], head: [] },
  latest: { gesture: null, point: null, head: null, fingers: null, headDetail: null, hand: null, face: null },
  fps: 0,
};
let lastFrameT = 0;
let audioCtx = null;

// ---------- speech & sound (never allowed to block the game) ----------
function speak(text) {
  if (state.muted) return;
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-TW';
    u.rate = 1.15;
    synth.speak(u);
  } catch { /* ignore */ }
}
function beep(freq = 880, ms = 120) {
  if (state.muted) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + ms / 1000);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + ms / 1000);
  } catch { /* ignore */ }
}
els.btnMute.addEventListener('click', () => {
  state.muted = !state.muted;
  els.btnMute.textContent = state.muted ? '🔇 已靜音' : '🔊 語音開';
  if (state.muted) { try { window.speechSynthesis?.cancel(); } catch { /* ignore */ } }
});

// ---------- small helpers ----------
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function setMessage(html) { els.message.innerHTML = html; }
function setPhase(text) { els.phase.textContent = text; }
function setCharacter(emoji, { shake = false, transform = '' } = {}) {
  els.character.textContent = emoji;
  els.character.classList.toggle('shake', shake);
  els.character.style.transform = transform;
  els.arrow.style.opacity = '0';
}
function showArrow(direction) {
  const pos = {
    up: 'translate(-50%, -190%)', down: 'translate(-50%, 90%)',
    left: 'translate(-230%, -50%)', right: 'translate(130%, -50%)',
  }[direction];
  els.arrow.textContent = DIRECTION_ARROW[direction];
  els.arrow.style.left = '50%';
  els.arrow.style.top = '50%';
  els.arrow.style.transform = pos;
  els.arrow.style.opacity = '1';
}
const HEAD_TRANSFORM = {
  left: 'translateX(-110px) rotate(-16deg)',
  right: 'translateX(110px) rotate(16deg)',
  up: 'translateY(-80px) scale(1.05)',
  down: 'translateY(80px) scale(0.95)',
};
function updateScores() {
  els.scorePlayer.textContent = state.scores.player;
  els.scoreComputer.textContent = state.scores.computer;
}
function clearManualSelection() {
  state.manual = { gesture: null, direction: null };
  document.querySelectorAll('#manual-panel button.selected').forEach((b) => b.classList.remove('selected'));
  els.manualSelected.textContent = '尚未選擇（倒數結束前點選即可）';
}
function clearBuffers() {
  state.buffers = { gesture: [], point: [], head: [] };
}

async function countdown(numbers, runId, spokenPrefix = '') {
  for (const n of numbers) {
    if (runId !== state.runId) return false;
    els.countdown.textContent = n;
    els.countdown.classList.remove('pop');
    void els.countdown.offsetWidth; // restart animation
    els.countdown.classList.add('pop');
    speak(String(n));
    beep(n === numbers[numbers.length - 1] ? 1320 : 880);
    await wait(820);
  }
  els.countdown.textContent = '';
  if (spokenPrefix) speak(spokenPrefix);
  return runId === state.runId;
}

/** Sample a buffered recognition result at the end of a countdown. */
function sampleBuffer(kind) {
  const vote = majorityVote(state.buffers[kind], Date.now(), 650);
  if (!vote) return null;
  // Too split to trust -> treat as "not seen clearly" and retry the phase.
  if (vote.total >= 4 && vote.votes / vote.total < 0.4) return null;
  return vote.value;
}

// ---------- game flow ----------
// Fairness: the computer's gesture/direction is decided BEFORE each
// countdown starts and only revealed afterwards. It never reads the
// player's input first.
async function startGame() {
  const runId = ++state.runId;
  state.scores = { player: 0, computer: 0 };
  updateScores();
  els.startPanel.hidden = true;
  els.errorPanel.hidden = true;
  els.gameoverPanel.hidden = true;
  if (state.mode === 'manual') els.manualPanel.hidden = false;
  setMessage('新的一局開始！先猜拳，贏的人指方向。');
  speak('開始遊戲，先猜拳');
  await wait(900);
  if (runId === state.runId) rpsPhase(runId);
}

async function rpsPhase(runId) {
  if (runId !== state.runId) return;
  state.phase = 'rps';
  const computerGesture = randomChoice(GESTURES); // decided before countdown
  clearManualSelection();
  clearBuffers();
  setPhase('✊✌️🖐️ 猜拳階段');
  setCharacter('✊', { shake: true });
  setMessage(state.mode === 'manual'
    ? '在下方點選你的出拳，倒數 3、2、1！'
    : '對著鏡頭出拳：剪刀、石頭或布。倒數 3、2、1！');
  if (!(await countdown([3, 2, 1], runId))) return;

  const playerGesture = state.manual.gesture || sampleBuffer('gesture');
  if (!playerGesture) {
    setCharacter('🤔');
    setMessage('沒看清楚你的出拳，請把手舉到鏡頭前，我們再猜一次。');
    speak('沒看清楚，再一次');
    await wait(1700);
    return rpsPhase(runId);
  }
  setCharacter(GESTURE_EMOJI[computerGesture]);
  els.character.classList.add('bounce');
  setTimeout(() => els.character.classList.remove('bounce'), 650);
  const result = rpsWinner(playerGesture, computerGesture);
  const reveal = `你出 ${GESTURE_EMOJI[playerGesture]} ${GESTURE_LABEL[playerGesture]}，特斯拉出 ${GESTURE_EMOJI[computerGesture]} ${GESTURE_LABEL[computerGesture]}。`;
  if (result === 'tie') {
    setMessage(`${reveal}<br>平手，再猜一次！`);
    speak('平手，再猜一次');
    await wait(1900);
    return rpsPhase(runId);
  }
  const attacker = result === 'player' ? 'player' : 'computer';
  setMessage(result === 'player'
    ? `${reveal}<br><span class="win">你猜贏了！換你指方向 👉</span>`
    : `${reveal}<br><span class="lose">特斯拉猜贏了！準備轉頭閃躲 🙂</span>`);
  speak(result === 'player' ? '你贏了，換你指方向' : '特斯拉贏了，準備轉頭');
  await wait(2100);
  directionPhase(runId, attacker);
}

async function directionPhase(runId, attacker) {
  if (runId !== state.runId) return;
  state.phase = attacker === 'player' ? 'player-points' : 'computer-points';
  const computerDirection = randomChoice(DIRECTIONS); // decided before countdown
  clearManualSelection();
  clearBuffers();

  if (attacker === 'player') {
    setPhase('👉 你指方向，特斯拉轉頭');
    setCharacter('🙂', { shake: true });
    setMessage(state.mode === 'manual'
      ? '在下方點選方向。數 1、2、3，特斯拉會同時轉頭！'
      : '用食指比上／下／左／右。數 1、2、3，特斯拉會同時轉頭！');
  } else {
    setPhase('🙂 特斯拉指方向，你轉頭閃躲');
    setCharacter('🖐️', { shake: true });
    setMessage(state.mode === 'manual'
      ? '在下方點選你要轉頭的方向。數 1、2、3，特斯拉會同時指方向！'
      : '把頭轉向上／下／左／右閃躲。數 1、2、3，特斯拉會同時指方向！');
  }
  if (!(await countdown([1, 2, 3], runId))) return;

  const sampled = state.manual.direction
    || sampleBuffer(attacker === 'player' ? 'point' : 'head');
  if (!sampled) {
    setCharacter('🤔');
    setMessage(attacker === 'player'
      ? '沒看清楚你指的方向，請把食指舉到鏡頭前，我們再來一次。'
      : '沒看清楚你轉頭的方向，請把臉對著鏡頭、轉得明顯一點，我們再來一次。');
    speak('沒看清楚，再一次');
    await wait(1800);
    return directionPhase(runId, attacker);
  }

  // Reveal the computer's pre-decided direction.
  if (attacker === 'player') {
    setCharacter('🙂', { transform: HEAD_TRANSFORM[computerDirection] });
  } else {
    setCharacter(POINT_EMOJI[computerDirection]);
  }
  showArrow(computerDirection);
  els.character.classList.add('bounce');
  setTimeout(() => els.character.classList.remove('bounce'), 650);

  const matched = sampled === computerDirection;
  if (matched) state.scores[attacker] += 1;
  updateScores();

  const playerAction = attacker === 'player'
    ? `你指 ${DIRECTION_ARROW[sampled]} ${DIRECTION_LABEL[sampled]}，特斯拉的頭轉向 ${DIRECTION_ARROW[computerDirection]} ${DIRECTION_LABEL[computerDirection]}`
    : `特斯拉指 ${DIRECTION_ARROW[computerDirection]} ${DIRECTION_LABEL[computerDirection]}，你的頭轉向 ${DIRECTION_ARROW[sampled]} ${DIRECTION_LABEL[sampled]}`;
  if (matched && attacker === 'player') {
    setMessage(`${playerAction}。<br><span class="win">方向相同，你得 1 分！🎉</span>`);
    speak('方向相同，你得一分');
    beep(1560, 220);
  } else if (matched) {
    setMessage(`${playerAction}。<br><span class="lose">方向相同，特斯拉得 1 分。</span>`);
    speak('方向相同，特斯拉得一分');
    beep(420, 220);
  } else {
    setMessage(`${playerAction}。<br>方向不同，沒有人得分。`);
    speak('方向不同，沒有得分');
  }
  await wait(2600);
  if (runId !== state.runId) return;

  const winner = state.scores.player >= WIN_SCORE ? 'player'
    : state.scores.computer >= WIN_SCORE ? 'computer' : null;
  if (winner) return gameOver(runId, winner);
  rpsPhase(runId);
}

function gameOver(runId, winner) {
  if (runId !== state.runId) return;
  state.phase = 'gameover';
  setPhase('🏁 比賽結束');
  setCharacter(winner === 'player' ? '🏆' : '🤖');
  els.gameoverText.textContent = winner === 'player'
    ? `🎉 你獲勝！${state.scores.player}：${state.scores.computer}`
    : `特斯拉獲勝 ${state.scores.computer}：${state.scores.player}，再挑戰一次吧！`;
  setMessage(winner === 'player' ? '太厲害了，駕駛座冠軍！' : '差一點點，下一局討回來！');
  speak(winner === 'player' ? '你獲勝了' : '特斯拉獲勝');
  els.gameoverPanel.hidden = false;
}

// ---------- camera & detection ----------
function cameraErrorMessage(err) {
  if (!window.isSecureContext) {
    return '這個頁面不是安全連線（HTTPS），瀏覽器不允許開啟鏡頭。請用部署的 HTTPS 網址開啟。';
  }
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '鏡頭權限被拒絕了。請在瀏覽器的網站設定中允許這個網站使用攝影機，然後按重試。在特斯拉上，請確認車輛停放狀態並允許鏡頭權限。';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '找不到可用的攝影機。請確認車內攝影機可用（特斯拉需軟體 2026.26.6 之後、AMD Ryzen 車機、停放狀態），或先用手動測試模式玩。';
    case 'NotReadableError':
      return '攝影機正被其他程式占用，或暫時無法讀取。請稍等一下再重試。';
    default:
      return `開啟鏡頭失敗：${err?.message || err}。你可以重試，或先用手動測試模式。`;
  }
}

function showError(text) {
  els.startPanel.hidden = true;
  els.errorText.textContent = text;
  els.errorPanel.hidden = false;
  setPhase('⚠️ 需要處理');
  setCharacter('📷');
  setMessage('鏡頭還沒準備好，處理好再開始。');
}

async function startCameraGame() {
  els.btnStartCamera.disabled = true;
  els.errorPanel.hidden = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw Object.assign(new Error('此瀏覽器不支援 getUserMedia'), { name: 'NotSupportedError' });
    }
    els.detectorStatus.textContent = '正在要求鏡頭權限…';
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
      audio: false,
    });
    els.preview.srcObject = state.stream;
    await els.preview.play();
    els.detectorStatus.textContent = '鏡頭已開啟，正在載入辨識模型…';
    state.detector = await createDetector(els.preview, onDetection, (s) => {
      els.detectorStatus.textContent = s;
    });
    els.detectorStatus.textContent = `辨識中：${state.detector.kind}`
      + (state.detector.fallbackReason ? `（Tasks Vision 失敗原因：${state.detector.fallbackReason}）` : '');
    state.mode = 'camera';
    startGame();
  } catch (err) {
    console.error(err);
    els.detectorStatus.textContent = '鏡頭／辨識尚未就緒';
    showError(err?.message?.includes('辨識模型')
      ? `${err.message}。請確認網路可連到 CDN 後重試，或先用手動測試模式。`
      : cameraErrorMessage(err));
  } finally {
    els.btnStartCamera.disabled = false;
  }
}

function startManualGame() {
  state.mode = 'manual';
  els.detectorStatus.textContent = '手動測試模式（沒有使用鏡頭）';
  els.manualPanel.hidden = false;
  startGame();
}

function onDetection({ handLandmarks, faceLandmarks, t }) {
  if (lastFrameT) state.fps = Math.round(1000 / Math.max(t - lastFrameT, 1) * 0.2 + state.fps * 0.8);
  lastFrameT = t;

  const gesture = handLandmarks ? classifyGesture(handLandmarks) : null;
  const point = handLandmarks ? pointDirection(handLandmarks) : null;
  const head = faceLandmarks ? headDirection(faceLandmarks, state.headCfg) : null;

  state.latest = {
    gesture,
    point: point?.direction || null,
    pointDetail: point,
    head: head?.direction || null,
    headDetail: head,
    fingers: handLandmarks ? fingerStates(handLandmarks) : null,
    hand: handLandmarks,
    face: faceLandmarks,
  };
  const push = (kind, value) => {
    if (!value) return;
    const buf = state.buffers[kind];
    buf.push({ value, t });
    while (buf.length && t - buf[0].t > 1500) buf.shift();
  };
  push('gesture', gesture);
  push('point', point?.direction);
  push('head', head?.direction);

  els.liveGesture.textContent = gesture ? `${GESTURE_EMOJI[gesture]} ${GESTURE_LABEL[gesture]}` : '—';
  els.livePoint.textContent = point ? `${DIRECTION_ARROW[point.direction]} ${DIRECTION_LABEL[point.direction]}` : '—';
  els.liveHead.textContent = head?.direction
    ? `${DIRECTION_ARROW[head.direction]} ${DIRECTION_LABEL[head.direction]}` : '正臉／—';

  drawOverlay(handLandmarks, faceLandmarks);
  if (debugMode) updateDebug();
}

function drawOverlay(hand, face) {
  const canvas = els.overlay;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  // Preview is mirrored via CSS; flip x here so boxes line up with it.
  const X = (p) => (1 - p.x) * w;
  const Y = (p) => p.y * h;
  const box = (points, color, label) => {
    if (!points?.length) return;
    const xs = points.map(X);
    const ys = points.map(Y);
    const x0 = Math.min(...xs); const x1 = Math.max(...xs);
    const y0 = Math.min(...ys); const y1 = Math.max(...ys);
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.fillStyle = color;
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(label, x0 + 4, Math.max(y0 - 8, 22));
  };
  box(face, '#8fd3ff', '臉');
  box(hand, '#ffd94d', '手');
  if (hand) {
    ctx.fillStyle = '#ffd94d';
    for (const p of hand) { ctx.beginPath(); ctx.arc(X(p), Y(p), 3.5, 0, Math.PI * 2); ctx.fill(); }
    // Index-finger direction line.
    ctx.strokeStyle = '#7dff9a';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(X(hand[5]), Y(hand[5]));
    ctx.lineTo(X(hand[8]), Y(hand[8]));
    ctx.stroke();
  }
  if (face) {
    ctx.fillStyle = '#ff8f8f';
    ctx.beginPath(); ctx.arc(X(face[1]), Y(face[1]), 6, 0, Math.PI * 2); ctx.fill();
  }
}

// ---------- debug ----------
function updateDebug() {
  const L = state.latest;
  const f = L.fingers;
  const fingerLine = f
    ? ['thumb', 'index', 'middle', 'ring', 'pinky']
      .map((n) => `${n}:${f[n].extended ? '伸' : '彎'}(${f[n].ratio})`).join(' ')
    : '無手部';
  const pointLine = L.pointDetail
    ? `dx=${L.pointDetail.dx.toFixed(3)} dy=${L.pointDetail.dy.toFixed(3)} |v|=${L.pointDetail.magnitude.toFixed(3)} -> ${L.point}`
    : '無';
  const headLine = L.headDetail
    ? `yaw=${L.headDetail.yaw.toFixed(3)} (score ${L.headDetail.yawScore.toFixed(2)}) `
      + `pitch=${L.headDetail.pitch.toFixed(3)} (score ${L.headDetail.pitchScore.toFixed(2)}) -> ${L.head || '正臉'}`
    : '無臉部';
  els.debugText.textContent =
    `階段: ${state.phase} 模式: ${state.mode || '-'} fps~${state.fps}\n`
    + `手勢: ${L.gesture || '—'}\n手指: ${fingerLine}\n`
    + `指方向(玩家視角): ${pointLine}\n`
    + `轉頭: ${headLine}\n`
    + `門檻: yaw=${state.headCfg.yawThreshold} pitch=${state.headCfg.pitchThreshold} `
    + `neutralYaw=${state.headCfg.neutralYaw.toFixed(3)} neutralPitch=${state.headCfg.neutralPitch.toFixed(3)}\n`
    + `偵測器: ${state.detector?.kind || '尚未啟動'}`;
}
function bindThreshold(inputId, labelId, key) {
  const input = $(inputId);
  const label = $(labelId);
  input.value = state.headCfg[key];
  label.textContent = `= ${state.headCfg[key]}`;
  input.addEventListener('input', () => {
    state.headCfg[key] = Number(input.value);
    label.textContent = `= ${input.value}`;
  });
}
bindThreshold('yaw-threshold', 'yaw-threshold-val', 'yawThreshold');
bindThreshold('pitch-threshold', 'pitch-threshold-val', 'pitchThreshold');
$('btn-calibrate').addEventListener('click', () => {
  const pose = state.latest.face ? headPose(state.latest.face) : null;
  if (!pose) {
    $('calibrate-note').textContent = '目前偵測不到臉，請先對著鏡頭再校正。';
    return;
  }
  state.headCfg.neutralYaw = pose.yawOffset;
  state.headCfg.neutralPitch = pose.pitchOffset;
  $('calibrate-note').textContent =
    `已校正：neutralYaw=${pose.yawOffset.toFixed(3)}，neutralPitch=${pose.pitchOffset.toFixed(3)}`;
});

// ---------- controls ----------
els.btnStartCamera.addEventListener('click', startCameraGame);
$('btn-retry-camera').addEventListener('click', startCameraGame);
$('btn-start-manual').addEventListener('click', startManualGame);
$('btn-error-manual').addEventListener('click', startManualGame);
$('btn-again').addEventListener('click', () => startGame());
$('btn-manual-toggle').addEventListener('click', () => {
  els.manualPanel.hidden = !els.manualPanel.hidden;
});
document.querySelectorAll('[data-manual-gesture]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.manual.gesture = btn.dataset.manualGesture;
    document.querySelectorAll('[data-manual-gesture]').forEach((b) => b.classList.toggle('selected', b === btn));
    els.manualSelected.textContent = `已選出拳：${GESTURE_EMOJI[state.manual.gesture]} ${GESTURE_LABEL[state.manual.gesture]}`;
    beep(990, 80);
  });
});
document.querySelectorAll('[data-manual-direction]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.manual.direction = btn.dataset.manualDirection;
    document.querySelectorAll('[data-manual-direction]').forEach((b) => b.classList.toggle('selected', b === btn));
    els.manualSelected.textContent = `已選方向：${DIRECTION_ARROW[state.manual.direction]} ${DIRECTION_LABEL[state.manual.direction]}`;
    beep(990, 80);
  });
});
// Keyboard shortcuts for desktop testing: R/S/P gestures, arrow keys direction.
window.addEventListener('keydown', (e) => {
  const gestureKeys = { r: 'rock', s: 'scissors', p: 'paper' };
  const dirKeys = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  if (gestureKeys[e.key?.toLowerCase()]) {
    document.querySelector(`[data-manual-gesture="${gestureKeys[e.key.toLowerCase()]}"]`)?.click();
  } else if (dirKeys[e.key]) {
    document.querySelector(`[data-manual-direction="${dirKeys[e.key]}"]`)?.click();
  }
});

updateScores();
// Handy for automated checks / debugging in the console.
window.__teslaGame = { state, startManualGame, startCameraGame };
if (new URLSearchParams(location.search).get('manual') === '1') startManualGame();
