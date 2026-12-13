// Hand + face landmark detection, fully on-device.
//
// Primary: MediaPipe Tasks Vision (HandLandmarker + FaceLandmarker) via CDN.
// Fallback: legacy @mediapipe/hands + @mediapipe/face_mesh, used only if
// Tasks Vision fails to load/run (e.g. an older in-car Chromium without the
// WASM/WebGL features Tasks Vision needs). Both produce the same landmark
// layout (21 hand points, 468 face points), so the game logic is identical.
//
// Nothing is recorded or uploaded: frames never leave this page.

const TASKS_VERSION = '0.10.14';
const TASKS_BUNDLE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VERSION}/vision_bundle.mjs`;
const TASKS_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VERSION}/wasm`;
const HAND_MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const FACE_MODEL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 載入逾時`)), ms)),
  ]);
}

async function createTasksDetector(video, onResult, onStatus) {
  onStatus('正在載入辨識模型（MediaPipe Tasks Vision）…');
  const vision = await withTimeout(import(/* @vite-ignore */ TASKS_BUNDLE), 25000, 'Tasks Vision');
  const fileset = await withTimeout(vision.FilesetResolver.forVisionTasks(TASKS_WASM), 25000, 'WASM');
  const make = async (Landmarker, modelPath, extra) => {
    for (const delegate of ['GPU', 'CPU']) {
      try {
        return await Landmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: modelPath, delegate },
          runningMode: 'VIDEO',
          ...extra,
        });
      } catch (e) {
        if (delegate === 'CPU') throw e;
      }
    }
    throw new Error('unreachable');
  };
  const hand = await withTimeout(make(vision.HandLandmarker, HAND_MODEL, { numHands: 1 }), 30000, '手部模型');
  const face = await withTimeout(make(vision.FaceLandmarker, FACE_MODEL, { numFaces: 1 }), 30000, '臉部模型');

  let running = true;
  let lastVideoTime = -1;
  let frame = 0;
  let lastHand = null;
  let lastFace = null;
  const loop = () => {
    if (!running) return;
    if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      const now = performance.now();
      try {
        // Hand every frame, face every other frame: plenty for this game
        // and much kinder to the in-car GPU.
        const h = hand.detectForVideo(video, now);
        lastHand = h?.landmarks?.[0] || null;
        if (frame % 2 === 0) {
          const f = face.detectForVideo(video, now);
          lastFace = f?.faceLandmarks?.[0] || null;
        }
        frame += 1;
        onResult({ handLandmarks: lastHand, faceLandmarks: lastFace, t: Date.now() });
      } catch (e) {
        onStatus(`辨識暫時中斷：${e.message || e}`);
      }
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return {
    kind: 'MediaPipe Tasks Vision（HandLandmarker + FaceLandmarker）',
    stop() {
      running = false;
      try { hand.close(); } catch { /* ignore */ }
      try { face.close(); } catch { /* ignore */ }
    },
  };
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`無法載入 ${src}`));
    document.head.appendChild(s);
  });
}

async function createLegacyDetector(video, onResult, onStatus) {
  onStatus('Tasks Vision 無法使用，改用相容模式（@mediapipe/hands + face_mesh）…');
  await withTimeout(loadScript('https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js'), 25000, 'hands');
  await withTimeout(loadScript('https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/face_mesh.js'), 25000, 'face_mesh');
  if (!window.Hands || !window.FaceMesh) throw new Error('相容模式模型載入失敗');

  const hands = new window.Hands({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
  });
  hands.setOptions({ maxNumHands: 1, modelComplexity: 0, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
  const faceMesh = new window.FaceMesh({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`,
  });
  faceMesh.setOptions({ maxNumFaces: 1, refineLandmarks: false, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });

  let lastHand = null;
  let lastFace = null;
  const emit = () => onResult({ handLandmarks: lastHand, faceLandmarks: lastFace, t: Date.now() });
  hands.onResults((r) => { lastHand = r.multiHandLandmarks?.[0] || null; emit(); });
  faceMesh.onResults((r) => { lastFace = r.multiFaceLandmarks?.[0] || null; emit(); });

  let running = true;
  let busy = false;
  let frame = 0;
  const loop = async () => {
    if (!running) return;
    if (!busy && video.readyState >= 2) {
      busy = true;
      try {
        // Alternate hand/face to keep the legacy pipeline responsive.
        if (frame % 2 === 0) await hands.send({ image: video });
        else await faceMesh.send({ image: video });
        frame += 1;
      } catch (e) {
        onStatus(`辨識暫時中斷：${e.message || e}`);
      } finally {
        busy = false;
      }
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return {
    kind: '相容模式（@mediapipe/hands + @mediapipe/face_mesh）',
    stop() {
      running = false;
      try { hands.close(); } catch { /* ignore */ }
      try { faceMesh.close(); } catch { /* ignore */ }
    },
  };
}

/**
 * Start detection on a playing <video>. Tries Tasks Vision first, then the
 * legacy pipeline. Throws only if both fail (caller shows manual mode).
 */
export async function createDetector(video, onResult, onStatus) {
  try {
    return await createTasksDetector(video, onResult, onStatus);
  } catch (tasksError) {
    console.warn('Tasks Vision failed, falling back:', tasksError);
    try {
      const detector = await createLegacyDetector(video, onResult, onStatus);
      detector.fallbackReason = String(tasksError?.message || tasksError);
      return detector;
    } catch (legacyError) {
      throw new Error(
        `辨識模型載入失敗（Tasks Vision：${tasksError?.message || tasksError}；相容模式：${legacyError?.message || legacyError}）`,
      );
    }
  }
}
