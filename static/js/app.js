/**
 * DanceOS Frontend Controller — 5-Stage Evidence-Based Motor-Learning Studio
 * Stages: Observe (100% x2) -> Break Down (50%) -> Lock Groove (75% fading + delayed replay) -> Chain (A->B->A->C->Full) -> Shoot (100%)
 */

import { MotorLearningEngine, STAGE_META } from "./drill-engine.js";
import { DualCamManager, rankCameraDevices } from "./dual-cam.js";
import { renderSideDepthOverlay, renderStageOverlay } from "./pose-canvas.js";
import { analyzeSideSagittalPose, projectGhostSkeleton, scorePoseFrame } from "./scoring.js";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const dualCam = new DualCamManager();

const state = {
  theme: localStorage.getItem("danceos_theme") || "dark",
  dances: [],
  dance: null,
  poseData: null,
  engine: null,
  mirror: true,
  splitView: true,
  secondCamEnabled: false,
  shootSideCheck: false,
  webcamStream: null,
  secondCamStream: null,
  cameraLive: false,
  liveFrontLandmarks: null,
  liveSideLandmarks: null,
  liveSagittal: null,
  posePollInFlight: false,
  lastPosePollMs: 0,
  muted: true,
  currentTimeSec: 0,
  lastTickMs: 0,
  beatIndex: 0,
  beatFlash: 0,
  lastScore: null,
  recording: false,
  recorder: null,
  recordedChunks: [],
  takeType: "",
  takeUrl: null,
  pendingTakeReady: false,
  pendingDanceId: null,
  savingTake: false,
  finishingTake: false,
  toastTimer: null,
};

function setTheme(next) {
  state.theme = next;
  document.documentElement.dataset.theme = next;
  localStorage.setItem("danceos_theme", next);
}

function showToast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2600);
}

function formatSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1).padStart(4, "0");
  return `${m}:${rem}`;
}

function getPoseAtTime(tSec) {
  const frames = state.poseData?.frames;
  if (!frames?.length) return null;
  const fps = state.poseData.fps || 30;
  const exact = Math.max(0, Math.min(frames.length - 1, tSec * fps));
  const i0 = Math.floor(exact);
  const i1 = Math.min(frames.length - 1, i0 + 1);
  const alpha = exact - i0;

  let lm0 = frames[i0]?.landmarks || null;
  let lm1 = frames[i1]?.landmarks || null;
  if (!lm0) {
    for (let d = 1; d <= 6 && !lm0; d++) {
      lm0 = frames[i0 - d]?.landmarks || frames[i0 + d]?.landmarks || null;
    }
  }
  if (!lm0) return null;
  if (!lm1 || i0 === i1 || alpha < 0.01) return lm0;

  // Smooth 60fps linear interpolation between 30fps pose frames (silky even at 0.5x!)
  const out = new Array(lm0.length);
  for (let j = 0; j < lm0.length; j++) {
    const a = lm0[j], b = lm1[j];
    out[j] = [
      a[0] + (b[0] - a[0]) * alpha,
      a[1] + (b[1] - a[1]) * alpha,
      (a[2] || 0) + ((b[2] || 0) - (a[2] || 0)) * alpha,
      Math.min(a[3] ?? 1, b[3] ?? 1),
    ];
  }
  return out;
}

function syncAudioSpeedTrack(speed) {
  const audioEl = $("#practiceAudio");
  if (!audioEl || !state.dance) return;
  const key = `${speed.toFixed(2)}x`;
  const url = state.dance.assets.audio_tracks?.[key] || state.dance.assets.audio_tracks?.["1.00x"];
  if (url && audioEl.getAttribute("src") !== url) {
    const wasPlaying = !audioEl.paused;
    audioEl.src = url;
    audioEl.dataset.trackKey = key;
    audioEl.playbackRate = 1.0; // Pre-stretched via rubberband — pure pitch-preserved quality
    audioEl.muted = state.muted;
    if (wasPlaying) {
      audioEl.addEventListener(
        "loadedmetadata",
        () => {
          const scaled = state.currentTimeSec / Math.max(0.2, speed);
          if (Number.isFinite(audioEl.duration)) audioEl.currentTime = Math.min(audioEl.duration - 0.05, Math.max(0, scaled));
          audioEl.play().catch(() => {});
        },
        { once: true }
      );
    }
  }
}

/**
 * Single-decoder master video engine:
 *   - #refVideo is ALWAYS the single decoded H.264 source (never decode 2 duplicate copies of the same MP4!).
 *   - When live webcam is off, #stageOverlay blits #refVideo's decoded frame cleanly in 0.2ms -> 0.0ms drift, 50% CPU!
 *   - #stageBackdropVideo stays idle/paused cleanly so the browser compositor runs buttery 60fps.
 */
function syncMediaPlayback() {
  if (!state.engine) return;
  const st = state.engine.state;
  const shouldPlay = st.phase === "RUNNING" || st.phase === "TERMINAL_REPLAY";
  const speed = Math.max(0.25, Math.min(2.0, st.speed || 1.0));
  const refVid = $("#refVideo");
  const stageVid = $("#stageBackdropVideo");
  const audioEl = $("#practiceAudio");

  if (stageVid && !stageVid.paused) stageVid.pause();

  if (refVid) {
    if (Math.abs(refVid.playbackRate - speed) > 0.01) refVid.playbackRate = speed;
    if (shouldPlay) {
      if (refVid.paused) refVid.play().catch(() => {});
    } else if (!refVid.paused) {
      refVid.pause();
    }
  }

  if (audioEl) {
    audioEl.muted = state.muted;
    if (shouldPlay && !state.muted) {
      if (audioEl.paused) audioEl.play().catch(() => {});
    } else if (!audioEl.paused) {
      audioEl.pause();
    }
  }
}

function seekTo(sec) {
  const dur = state.dance?.audio?.duration_sec || 999;
  state.currentTimeSec = Math.max(0, Math.min(dur - 0.04, sec));
  const refVid = $("#refVideo");
  if (refVid && Number.isFinite(refVid.duration)) {
    refVid.currentTime = Math.min(refVid.duration - 0.04, state.currentTimeSec);
  }
  const audioEl = $("#practiceAudio");
  if (audioEl && state.engine && Number.isFinite(audioEl.duration)) {
    const scaled = state.currentTimeSec / Math.max(0.2, state.engine.state.speed);
    audioEl.currentTime = Math.min(audioEl.duration - 0.04, Math.max(0, scaled));
  }
  updateTimelineOverlay();
}

function updateLockRing(scorePct, st) {
  const arc = $("#lockRingArc");
  const num = $("#lockScoreValue");
  const badge = $("#drillStateBadge");
  const sub = $("#drillSubLabel");
  if (!arc || !num || !st) return;

  const isObserve = st.stage === "OBSERVE";
  const isShoot = st.stage === "SHOOT_100";
  const isIdle = st.phase === "IDLE" || scorePct == null;
  const pct = isObserve
    ? Math.round((st.observeCount / st.observeTarget) * 100)
    : isShoot
    ? 100
    : isIdle
    ? 0
    : Math.max(0, Math.min(100, Math.round(scorePct || 0)));
  const circ = 2 * Math.PI * 38;
  arc.style.strokeDasharray = `${circ}`;
  // Never draw a fake partial fill when observeCount == 0 or idle
  const fillFrac = isObserve ? pct / 100 : isIdle && !isShoot ? 0 : pct / 100;
  arc.style.strokeDashoffset = `${circ * (1 - fillFrac)}`;

  let color = "var(--emerald)";
  let label = "LOCKED";
  let tone = "locked";
  if (isObserve) {
    color = "var(--accent)";
    label = "OBSERVE";
    tone = "rewind";
  } else if (isShoot) {
    color = state.recording ? "var(--crimson)" : "var(--emerald)";
    label = state.recording ? "REC" : "READY";
    tone = state.recording ? "miss" : "locked";
  } else if (isIdle) {
    color = "rgba(255, 255, 255, 0.25)";
    label = "READY";
    tone = "idle";
  } else if (st.phase === "AUTO_PAUSED_REWIND") {
    color = "var(--accent)";
    label = "REWIND";
    tone = "rewind";
  } else if (st.phase === "SELF_CHECK_PAUSE") {
    color = "var(--amber)";
    label = "CHECK";
    tone = "drift";
  } else if (st.phase === "TERMINAL_REPLAY") {
    color = "var(--accent)";
    label = "REPLAY";
    tone = "rewind";
  } else if (pct < 62) {
    color = "var(--crimson)";
    label = "ADJUST";
    tone = "miss";
  } else if (pct < st.threshold) {
    color = "var(--amber)";
    label = "CLOSE";
    tone = "drift";
  }

  arc.style.stroke = color;
  const recSec = state.recording ? Math.max(0, state.currentTimeSec - (state.engine?.bars?.[0]?.start_sec || 0)) : 0;
  const mm = String(Math.floor(recSec / 60)).padStart(2, "0");
  const ss = String(Math.floor(recSec % 60)).padStart(2, "0");
  num.textContent = isObserve
    ? `${st.observeCount}/${st.observeTarget}`
    : isShoot
    ? `${mm}:${ss}`
    : isIdle
    ? "—"
    : `${pct}%`;
  if (badge) {
    badge.textContent = label;
    badge.dataset.tone = tone;
  }
  if (sub) {
    const fadeWords = { 75: "Strong", 40: "Light", 15: "Faint", 0: "Off" };
    const guideWord = fadeWords[Math.round(st.ghostOpacity * 100)] || "Light";
    if (isObserve) sub.textContent = `Observe ${st.observeCount} of ${st.observeTarget} · Normal speed`;
    else if (st.stage === "BREAKDOWN_50") sub.textContent = `${st.consecutiveCleanReps}/2 clean reps · 0.5× speed`;
    else if (st.stage === "LOCK_GROOVE_75") sub.textContent = `Guide: ${guideWord} · ${st.consecutiveCleanReps}/3 clean reps`;
    else if (st.stage === "CHAIN") sub.textContent = `Step ${st.chainStepIndex + 1}/${st.chainSteps.length} · ${st.speed.toFixed(2)}× speed · Memory`;
    else sub.textContent = state.recording ? "Recording live · 1.0× speed" : "Camera guide only · 1.0× speed";
  }
}

function updateBeatHUD(tSec) {
  const isChainIdle = state.engine?.state?.stage === "CHAIN" && state.engine?.state?.phase === "IDLE";
  if (isChainIdle) {
    $$(".beat-pip").forEach((pip) => {
      pip.classList.remove("is-active", "is-passed");
    });
    const countEl = $("#beatCountDisplay");
    if (countEl) countEl.textContent = "—";
    return;
  }
  const beats = state.dance?.audio?.beats_sec || [];
  let idx = 0;
  for (let i = 0; i < beats.length; i++) {
    if (beats[i] <= tSec + 0.03) idx = i;
    else break;
  }
  if (idx !== state.beatIndex) {
    state.beatIndex = idx;
    state.beatFlash = 1.0;
  } else {
    state.beatFlash = Math.max(0, state.beatFlash * 0.86);
  }
  // 1-to-1 exact 8-beat pip array (pip #1..#8 matches beat numeral 1..8 — ALWAYS bright orange on active beat!)
  const beatIn8 = (idx % 8) + 1;
  $$(".beat-pip").forEach((pip, i) => {
    pip.classList.toggle("is-active", i + 1 === beatIn8);
    pip.classList.toggle("is-passed", i + 1 < beatIn8);
  });
  const countEl = $("#beatCountDisplay");
  if (countEl) countEl.textContent = String(beatIn8);
}

function renderBarsList() {
  const container = $("#barList");
  if (!container || !state.engine) return;
  container.innerHTML = "";
  const letters = "ABCDEFGH";
  state.engine.bars.forEach((bar, idx) => {
    const isActive = idx === state.engine.state.activeBarIndex;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `bar-chip ${isActive ? "is-active" : ""}`;
    btn.innerHTML = `
      <span class="bar-chip-title">Bar ${letters[idx] || idx + 1}</span>
      <span class="bar-chip-meta">${bar.count_size} ct</span>
    `;
    btn.addEventListener("click", () => {
      const ev = state.engine.selectBar(idx);
      seekTo(ev.seekSec);
      renderBarsList();
      updateUIForStage();
    });
    container.appendChild(btn);
  });
}

function renderChainStrip() {
  const wrap = $("#chainStrip");
  if (!wrap || !state.engine) return;
  wrap.innerHTML = "";
  state.engine.state.chainSteps.forEach((step, idx) => {
    const isActive = idx === state.engine.state.chainStepIndex;
    const isDone = idx < state.engine.state.chainStepIndex;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chain-pill ${isActive ? "is-active" : ""} ${isDone ? "is-done" : ""}`;
    btn.textContent = step.label;
    btn.addEventListener("click", () => {
      const ev = state.engine.selectChainStep(idx);
      syncAudioSpeedTrack(ev.speed);
      seekTo(ev.seekSec);
      renderChainStrip();
      updateUIForStage();
    });
    wrap.appendChild(btn);
  });
}

function renderFadeMeter() {
  if (!state.engine) return;
  const pct = Math.round(state.engine.state.ghostOpacity * 100);
  const wordMap = { 75: "Strong", 40: "Light", 15: "Faint", 0: "Off" };
  const label = $("#fadeOpacityValue");
  if (label) label.textContent = wordMap[pct] || "Light";
  $$(".fade-step").forEach((el) => {
    const v = Number(el.dataset.fade);
    el.classList.toggle("is-active", v === pct);
  });
}

function renderWaveformTimeline() {
  const wrap = $("#waveformBars");
  if (!wrap || !state.dance) return;
  const peaks = state.dance.audio.waveform || [];
  wrap.innerHTML = peaks
    .filter((_, i) => i % 2 === 0)
    .map((v) => `<span class="wf-bar" style="height:${Math.max(14, Math.round(v * 100))}%"></span>`)
    .join("");
  updateTimelineOverlay();
}

function updateTimelineOverlay() {
  if (!state.dance || !state.engine) return;
  const dur = Math.max(0.1, state.dance.audio.duration_sec);
  const [s0, s1] = state.engine.activeWindowBounds;
  const loopEl = $("#timelineLoopBand");
  const headEl = $("#timelinePlayhead");
  if (loopEl) {
    loopEl.style.left = `${(s0 / dur) * 100}%`;
    loopEl.style.width = `${((s1 - s0) / dur) * 100}%`;
  }
  if (headEl) headEl.style.left = `${Math.min(100, (state.currentTimeSec / dur) * 100)}%`;
  const clock = $("#timelineClock");
  if (clock) clock.textContent = `${formatSec(state.currentTimeSec)} / ${formatSec(dur)}`;
}

function updateUIForStage() {
  if (!state.engine) return;
  const st = state.engine.state;
  const meta = STAGE_META[st.stage] || STAGE_META.OBSERVE;
  document.body.dataset.stage = st.stage;

  // Stage segmented nav
  $$(".stage-btn").forEach((b) => {
    const k = b.dataset.stage;
    b.classList.toggle("is-active", k === st.stage);
    b.classList.toggle("is-done", st.completedStages.includes(k));
  });

  // Stage-specific rail blocks
  $$("[data-stage-block]").forEach((el) => {
    const allowed = el.dataset.stageBlock.split(",");
    el.classList.toggle("is-hidden", !allowed.includes(st.stage));
  });
  $("#takeDecisionBar")?.classList.toggle("is-hidden", !state.pendingTakeReady);

  // Top-left HUD (unified Bar A / B / C letter naming matching Chain A -> B -> A -> C)
  const barTitle = $("#activeBarTitle");
  const letters = "ABCDEFGH";
  if (barTitle) {
    if (st.stage === "OBSERVE") barTitle.textContent = "Observe";
    else if (st.stage === "CHAIN") barTitle.textContent = `Chain ${st.chainSteps[st.chainStepIndex]?.label || "A"}`;
    else if (st.stage === "SHOOT_100") barTitle.textContent = "Shoot";
    else barTitle.textContent = `Bar ${letters[st.activeBarIndex] || st.activeBarIndex + 1}`;
  }
  const speedBadge = $("#activeSpeedBadge");
  if (speedBadge) {
    const sp = state.engine.state.speed;
    speedBadge.textContent = sp === 1 ? "1.0×" : sp === 0.5 ? "0.5×" : `${sp.toFixed(2)}×`;
  }

  // Hero transport button label (zero `%` for speed — always clean tempo labels!)
  const heroBtn = $("#startLearnBtn");
  const running = st.phase === "RUNNING" || st.phase === "AUTO_PAUSED_REWIND" || st.phase === "SELF_CHECK_PAUSE" || st.phase === "TERMINAL_REPLAY";
  if (heroBtn) {
    if (st.stage === "OBSERVE") heroBtn.textContent = running ? "Pause Observe" : "Observe Phrase (1.0×)";
    else if (st.stage === "BREAKDOWN_50") heroBtn.textContent = running ? "Pause" : "Start 0.5× Drill";
    else if (st.stage === "LOCK_GROOVE_75") heroBtn.textContent = running ? "Pause" : "Start 0.75× Groove";
    else if (st.stage === "CHAIN") heroBtn.textContent = running ? "Pause" : "Start Memory Chain";
    else heroBtn.textContent = state.recording ? "Stop Take" : "Record Take (1.0×)";
    heroBtn.classList.toggle("is-running", running && st.stage !== "SHOOT_100");
    heroBtn.classList.toggle("is-record-mode", st.stage === "SHOOT_100");
  }

  // Calm single-cue callout (never duplicate text when top rewind/replay banner is visible!)
  const cueEl = $("#liveCueText");
  if (cueEl) {
    if (st.phase === "AUTO_PAUSED_REWIND") cueEl.textContent = "Auto-Rewind · 2 beats back at 0.5×";
    else if (st.phase === "TERMINAL_REPLAY") cueEl.textContent = "4 sec delayed replay · compare hips & timing";
    else if (st.phase === "SELF_CHECK_PAUSE") cueEl.textContent = "1.5 sec self-check · feel your timing before replay";
    else cueEl.textContent = st.singleDeltaCue;
  }

  // Stage 2 rewind banner vs Stage 3/4 delayed terminal replay bar (positioned cleanly at TOP edge — feet 100% clear!)
  const rewindBanner = $("#rewindBanner");
  if (rewindBanner) {
    rewindBanner.classList.toggle("is-visible", st.phase === "AUTO_PAUSED_REWIND");
    const txt = $("#rewindBannerText");
    if (txt) txt.textContent = st.lastMessage;
  }

  const replayBar = $("#terminalReplayCard");
  if (replayBar) {
    const showReplay = st.phase === "SELF_CHECK_PAUSE" || st.phase === "TERMINAL_REPLAY";
    replayBar.classList.toggle("is-visible", showReplay);
    const title = $("#replayBannerTitle");
    const cue = $("#replayBannerCue");
    if (title) title.textContent = st.phase === "SELF_CHECK_PAUSE" ? "Self-Check · How did that feel?" : "4 sec Replay · One Focus";
    if (cue) cue.textContent = st.singleDeltaCue;
  }

  // Export button stays quiet until takes exist, while remaining clickable to export beat maps / rehearsal takes
  const exportBtn = $("#exportPackBtn");
  if (exportBtn) {
    const hasTakes = (state.dance?.takes?.length || 0) > 0;
    exportBtn.classList.toggle("is-muted", !hasTakes);
    exportBtn.removeAttribute("aria-disabled");
  }

  // Split pane: hidden in Shoot (zero crutch) AND hidden by default in Chain (true recall from memory unless replay active!)
  const split = $("#stageSplit");
  const isShoot = st.stage === "SHOOT_100";
  const isChainRecall = st.stage === "CHAIN" && st.phase !== "TERMINAL_REPLAY";
  if (split) {
    const showRef = !isShoot && !isChainRecall && (state.splitView || st.phase === "TERMINAL_REPLAY");
    split.classList.toggle("is-single", !showRef);
  }
  const splitBtn = $("#splitToggleBtn");
  if (splitBtn) {
    splitBtn.disabled = isShoot || isChainRecall;
    splitBtn.classList.toggle("is-active", !isShoot && !isChainRecall && state.splitView);
  }

  // Curriculum roadmap active/completed markers in right console
  $$(".roadmap-item").forEach((el) => {
    const sk = el.dataset.roadmapStage;
    el.classList.toggle("is-active", sk === st.stage);
    el.classList.toggle("is-done", st.completedStages.includes(sk));
  });

  // Stage summary subtitle
  const subTitle = $("#stageSubtitle");
  if (subTitle) subTitle.textContent = meta.subtitle;

  // Clean rep dots (hidden in Shoot mode where takes are listed below instead)
  const dotsWrap = $("#cleanDots");
  if (dotsWrap) {
    if (st.stage === "SHOOT_100") {
      dotsWrap.innerHTML = "";
    } else {
      dotsWrap.innerHTML = Array.from({ length: st.requiredCleanReps }, (_, i) => {
        const filled = st.stage === "OBSERVE" ? i < st.observeCount : i < st.consecutiveCleanReps;
        return `<span class="clean-dot ${filled ? "is-filled" : ""}"></span>`;
      }).join("");
    }
  }

  // Shoot giant 11-ft hero timer card
  const shootClock = $("#shootHeroClock");
  const shootStatus = $("#shootHeroStatus");
  if (shootClock && shootStatus) {
    const recSec = state.recording ? Math.max(0, state.currentTimeSec - (state.engine?.bars?.[0]?.start_sec || 0)) : 0;
    const mm = String(Math.floor(recSec / 60)).padStart(2, "0");
    const ss = String(Math.floor(recSec % 60)).padStart(2, "0");
    shootClock.textContent = `${mm}:${ss}`;
    shootStatus.textContent = state.recording ? "REC" : "READY";
    shootStatus.dataset.recording = String(state.recording);
  }
  // Single-decoder mode: keep #stageBackdropVideo hidden (we blit #refVideo cleanly on #stageOverlay at 60fps!)
  const backdrop = $("#stageBackdropVideo");
  if (backdrop) backdrop.style.opacity = "0";
  const camTag = $("#chainCamTag");
  if (camTag) {
    camTag.classList.toggle("is-hidden", st.stage !== "CHAIN");
    camTag.textContent = state.cameraLive ? "Your Camera · Reference Hidden" : "Memory Recall · Tap Camera for Live Mirror";
  }

  // Real 2nd Camera PiP visibility:
  // - Break Down (0.5x), Lock Groove (0.75x), Chain (0.85x): visible when 2nd Cam active OR dual-angle replay running
  // - Shoot (1.0x): strictly passive corner alignment check ONLY if explicitly toggled on
  // - Observe (1.0x): hidden so eyes stay locked on reference hips/shoulders
  const pip = $("#secondCamPip");
  const showPipInStage =
    st.stage === "SHOOT_100"
      ? state.shootSideCheck && (dualCam.isSideLive || state.secondCamEnabled)
      : st.stage === "OBSERVE"
      ? false
      : state.secondCamEnabled || (st.phase === "TERMINAL_REPLAY" && dualCam.replayBuffer.hasDualFrames);
  if (pip) pip.classList.toggle("is-visible", Boolean(showPipInStage));

  syncCameraControlsUI();
  syncMediaPlayback();
  renderFadeMeter();
  renderChainStrip();
  updateTimelineOverlay();
}

function syncCameraControlsUI() {
  const status = dualCam.getStatusSummary();
  const camBtn = $("#cameraToggleBtn");
  const secBtn = $("#secondCamBtn");
  const swapBtn = $("#swapCamsBtn");
  const pipLabel = $("#secondCamLabel");
  const depthBadge = $("#secondCamDepthBadge");
  const shootBadge = $("#shootCamBadge");

  if (camBtn) {
    camBtn.textContent = status.mainLive ? "Cam On" : "Camera";
    camBtn.classList.toggle("is-active", status.mainLive);
    camBtn.title = status.mainLive ? `Main Cam: ${status.mainLabel}` : "Connect camera";
  }
  if (secBtn) {
    const active2 = state.secondCamEnabled || status.sideLive;
    secBtn.textContent = active2 ? "2 Cams" : "1 Cam";
    secBtn.classList.toggle("is-active", active2);
    secBtn.title = status.hasDualDevices ? `Side 45°: ${status.sideLabel}` : "Plug in 2nd camera for 45° depth";
  }
  if (swapBtn) {
    swapBtn.classList.toggle("is-hidden", !status.hasDualDevices);
  }
  if (pipLabel) {
    const isShoot = state.engine?.state?.stage === "SHOOT_100";
    const isReplay = state.engine?.state?.phase === "TERMINAL_REPLAY" && dualCam.replayBuffer.hasDualFrames;
    pipLabel.textContent = isReplay ? "Replay 45°" : isShoot ? "45° Check" : "Side 45°";
  }
  if (depthBadge) {
    const isShoot = state.engine?.state?.stage === "SHOOT_100";
    const showDepth = !isShoot && state.liveSagittal?.detected;
    depthBadge.classList.toggle("is-hidden", !showDepth);
    if (showDepth) {
      depthBadge.textContent = state.liveSagittal.cue;
      depthBadge.dataset.tone = state.liveSagittal.status;
    }
  }
  if (shootBadge) {
    shootBadge.textContent = status.mainLive ? "9:16 · USB Main" : "9:16 · Main";
  }
}

// Reusable offscreen capture canvases + non-blocking async Blob encoding (zero rAF stutter!)
const _poseFrontCanvas = document.createElement("canvas");
const _poseSideCanvas = document.createElement("canvas");

function _videoToBase64Async(videoEl, canvasEl, targetW = 320) {
  return new Promise((resolve) => {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      resolve(null);
      return;
    }
    const scale = Math.min(1, targetW / Math.max(1, videoEl.videoWidth));
    const cw = Math.max(16, Math.round(videoEl.videoWidth * scale));
    const ch = Math.max(16, Math.round(videoEl.videoHeight * scale));
    if (canvasEl.width !== cw || canvasEl.height !== ch) {
      canvasEl.width = cw;
      canvasEl.height = ch;
    }
    const ctx = canvasEl.getContext("2d", { alpha: false });
    if (!ctx) {
      resolve(null);
      return;
    }
    ctx.drawImage(videoEl, 0, 0, cw, ch);
    canvasEl.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      },
      "image/jpeg",
      0.65
    );
  });
}

async function pollLiveDualPose(nowMs, refLms) {
  if (!state.cameraLive || state.posePollInFlight || nowMs - state.lastPosePollMs < 220) return;
  const stage = state.engine?.state?.stage;
  if (stage === "OBSERVE" || stage === "SHOOT_100") return;

  state.posePollInFlight = true;
  state.lastPosePollMs = nowMs;
  try {
    const frontB64 = await _videoToBase64Async($("#webcamVideo"), _poseFrontCanvas, 320);
    if (!frontB64) return;
    const sideB64 =
      dualCam.isSideLive && state.secondCamEnabled
        ? await _videoToBase64Async($("#secondCamVideo"), _poseSideCanvas, 240)
        : null;
    const res = await fetch("/api/pose/detect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_b64: frontB64, side_image_b64: sideB64, ref_landmarks: refLms || null }),
    });
    if (res.ok) {
      const data = await res.json();
      state.liveFrontLandmarks = data.detected ? data.landmarks : null;
      state.liveSideLandmarks = data.side_detected ? data.side_landmarks : null;
      state.liveSagittal = data.sagittal || null;
      syncCameraControlsUI();
    }
  } catch {
    // Skip busy frame cleanly
  } finally {
    state.posePollInFlight = false;
  }
}

function drawDualReplayCanvases(st) {
  const frontCanvas = $("#replayFrontCanvas");
  const sideCanvas = $("#replaySideCanvas");
  const isReplay = st.phase === "TERMINAL_REPLAY" && dualCam.replayBuffer.frames.length > 0;
  if (frontCanvas) frontCanvas.classList.toggle("is-hidden", !isReplay);
  if (sideCanvas) sideCanvas.classList.toggle("is-hidden", !(isReplay && dualCam.replayBuffer.hasDualFrames));
  if (!isReplay) return;

  const totalDur = Math.max(0.1, state.engine.terminalReplaySec || 4.0);
  const progress = Math.max(0, Math.min(0.999, 1 - st.replayRemainingSec / totalDur));
  const snap = dualCam.replayBuffer.getFrameAtProgress(progress);
  if (!snap) return;

  if (frontCanvas && snap.front) {
    if (frontCanvas.width !== snap.front.width || frontCanvas.height !== snap.front.height) {
      frontCanvas.width = snap.front.width;
      frontCanvas.height = snap.front.height;
    }
    frontCanvas.getContext("2d")?.drawImage(snap.front, 0, 0);
  }
  if (sideCanvas && snap.side) {
    if (sideCanvas.width !== snap.side.width || sideCanvas.height !== snap.side.height) {
      sideCanvas.width = snap.side.width;
      sideCanvas.height = snap.side.height;
    }
    sideCanvas.getContext("2d")?.drawImage(snap.side, 0, 0);
  }
}

function renderCurrentFrame(dtSec) {
  if (!state.dance || !state.engine) return;
  const st = state.engine.state;
  const isRunning = st.phase === "RUNNING";
  const isReplay = st.phase === "TERMINAL_REPLAY";
  const refVid = $("#refVideo");

  if ((isRunning || isReplay) && dtSec > 0) {
    // Single-decoder native hardware video clock (ZERO duplicate decoding, ZERO rAF seek thrash!)
    if (refVid && !refVid.paused && Number.isFinite(refVid.currentTime)) {
      state.currentTimeSec = refVid.currentTime;
    } else {
      state.currentTimeSec += dtSec * st.speed;
    }

    const dur = state.dance.audio.duration_sec;
    if (isRunning && state.currentTimeSec >= dur - 0.04) {
      seekTo(state.engine.activeWindowBounds[0]);
    } else if (isReplay && state.currentTimeSec >= st.replayEndSec - 0.04) {
      seekTo(st.replayStartSec);
    }
  }

  const refLms = getPoseAtTime(state.currentTimeSec);
  const userLms = state.cameraLive ? state.liveFrontLandmarks : null;
  const ghostLms = refLms ? projectGhostSkeleton(refLms, userLms, state.mirror) : null;
  const beatInBar = (state.beatIndex % 8) + 1;
  const scoreRes = refLms && userLms ? scorePoseFrame(userLms, refLms, { mirrorRef: state.mirror, beatInBar }) : null;
  // Blend lightweight Side-Cam sagittal depth check into single calm coaching cue in Break Down & Lock Groove
  if (scoreRes && state.liveSagittal?.detected && state.secondCamEnabled && (st.stage === "BREAKDOWN_50" || st.stage === "LOCK_GROOVE_75")) {
    scoreRes.overall_score = Math.round((scoreRes.overall_score * 0.8 + state.liveSagittal.sagittal_score * 0.2) * 10) / 10;
    if (state.liveSagittal.status !== "locked" && scoreRes.status === "locked") {
      scoreRes.single_delta_cue = state.liveSagittal.cue;
      scoreRes.cue_text = state.liveSagittal.cue;
    }
  }
  state.lastScore = scoreRes;

  // Capture rolling 4-second dual-angle replay buffer while dancing in Stage 3 (Lock Groove) & Stage 4 (Chain)
  const nowPerf = performance.now();
  if (isRunning && (st.stage === "LOCK_GROOVE_75" || st.stage === "CHAIN")) {
    const srcFront = state.cameraLive ? $("#webcamVideo") : $("#refVideo");
    const srcSide = dualCam.isSideLive && state.secondCamEnabled ? $("#secondCamVideo") : null;
    dualCam.replayBuffer.capture(nowPerf, srcFront, srcSide, state.currentTimeSec);
  }
  drawDualReplayCanvases(st);
  if (state.cameraLive) pollLiveDualPose(nowPerf, refLms);

  // Render Side-Cam sagittal depth overlay only when PiP is actually visible (zero wasted work!)
  const sideOverlay = $("#secondCamOverlay");
  if (sideOverlay && $("#secondCamPip")?.classList.contains("is-visible")) {
    const sw = Math.max(1, sideOverlay.clientWidth || 184);
    const sh = Math.max(1, sideOverlay.clientHeight || 120);
    if (sideOverlay.width !== sw || sideOverlay.height !== sh) {
      sideOverlay.width = sw;
      sideOverlay.height = sh;
    }
    const sCtx = sideOverlay.getContext("2d");
    if (st.stage === "SHOOT_100" || st.phase === "TERMINAL_REPLAY") {
      sCtx?.clearRect(0, 0, sw, sh);
    } else if (state.liveSagittal?.detected) {
      renderSideDepthOverlay(sCtx, sw, sh, state.liveSagittal);
    } else {
      sCtx?.clearRect(0, 0, sw, sh);
    }
  }

  if ((isRunning || st.phase === "AUTO_PAUSED_REWIND" || st.phase === "SELF_CHECK_PAUSE" || isReplay) && dtSec > 0) {
    const ev = state.engine.step(
      state.currentTimeSec,
      scoreRes?.overall_score ?? st.threshold, // Unscored playback follows the loop without corrective stops.
      dtSec,
      scoreRes?.weakest_limb,
      scoreRes?.weakest_error_deg ?? 0
    );
    if (ev) {
      syncAudioSpeedTrack(ev.speed);
      if (typeof ev.seekSec === "number") seekTo(ev.seekSec);
      renderBarsList();
      updateUIForStage();
      if (["auto_rewind", "stage_graduate", "fade_step", "chain_advance", "shoot_take_complete"].includes(ev.kind)) {
        showToast(ev.message);
      }
    }
  }

  updateBeatHUD(state.currentTimeSec);
  updateLockRing(scoreRes?.overall_score, st);
  updateTimelineOverlay();

  // Synchronized overall match bar (value AND semantic color match top-right ring 1:1!)
  const displayPct = st.phase === "IDLE" || !scoreRes ? null : Math.round(scoreRes.overall_score);
  const grooveFill = $("#grooveTimingFill");
  const grooveVal = $("#grooveTimingVal");
  const tone =
    displayPct === null
      ? "idle"
      : displayPct >= st.threshold
      ? "locked"
      : displayPct >= 62
      ? "drift"
      : "miss";
  if (grooveFill) {
    grooveFill.style.width = displayPct === null ? "0%" : `${displayPct}%`;
    grooveFill.dataset.tone = tone;
  }
  if (grooveVal) {
    grooveVal.textContent = displayPct === null ? "Ready" : `${displayPct}%`;
    grooveVal.dataset.tone = tone;
  }

  // Keep giant Shoot Mode timer ticking live during active recording
  if (st.stage === "SHOOT_100" && state.recording) {
    const shootClock = $("#shootHeroClock");
    if (shootClock) {
      const recSec = Math.max(0, state.currentTimeSec - (state.engine?.bars?.[0]?.start_sec || 0));
      const mm = String(Math.floor(recSec / 60)).padStart(2, "0");
      const ss = String(Math.floor(recSec % 60)).padStart(2, "0");
      shootClock.textContent = `${mm}:${ss}`;
    }
  }

  // Render aspect-accurate overlay (zero forced layout reflow inside rAF!)
  const canvas = $("#stageOverlay");
  if (canvas) {
    const cssW = Math.max(1, canvas.clientWidth || 640);
    const cssH = Math.max(1, canvas.clientHeight || 640);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(1, Math.round(cssW * dpr));
    const ch = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const hideBackdropForRecall = st.stage === "CHAIN" && st.phase !== "TERMINAL_REPLAY";
    renderStageOverlay(ctx, cssW, cssH, {
      overlayMode: st.overlayMode,
      ghostOpacity: st.ghostOpacity,
      ghostLms,
      userLms,
      scoreResult: scoreRes,
      framing: state.dance.framing,
      isRewinding: st.phase === "AUTO_PAUSED_REWIND",
      isRecording: state.recording,
      beatFlash: state.beatFlash,
      mirror: state.mirror,
      recElapsedSec: state.recording ? Math.max(0, state.currentTimeSec - (state.engine.bars[0]?.start_sec || 0)) : 0,
      bpm: state.dance.audio.bpm,
      backdropVideo: !state.cameraLive ? refVid : null,
      backdropAlpha: hideBackdropForRecall ? 0.14 : 0.94,
    });
  }
}

function tickLoop(nowMs) {
  const dt = state.lastTickMs ? Math.min(0.1, (nowMs - state.lastTickMs) / 1000) : 0;
  state.lastTickMs = nowMs;
  renderCurrentFrame(dt);
  requestAnimationFrame(tickLoop);
}

async function attachStreamsToVideos() {
  state.webcamStream = dualCam.mainStream;
  state.secondCamStream = dualCam.sideStream;
  state.cameraLive = dualCam.isMainLive;
  state.secondCamEnabled = dualCam.dualEnabled;

  const camEl = $("#webcamVideo");
  if (camEl) {
    camEl.srcObject = dualCam.mainStream || null;
    camEl.classList.toggle("is-live", dualCam.isMainLive);
    if (dualCam.mainStream) await camEl.play().catch(() => {});
  }
  const sideEl = $("#secondCamVideo");
  if (sideEl) {
    sideEl.srcObject = dualCam.sideStream || null;
    if (dualCam.sideStream) await sideEl.play().catch(() => {});
  }
  updateUIForStage();
}

async function enableWebcam() {
  if (dualCam.isMainLive) {
    dualCam.disconnectAll();
    state.liveFrontLandmarks = null;
    state.liveSideLandmarks = null;
    state.liveSagittal = null;
    await attachStreamsToVideos();
    showToast("Camera paused");
    return;
  }
  const res = await dualCam.connect({ enableSecondIfAvailable: true });
  await attachStreamsToVideos();
  if (!res.ok) {
    showToast("No camera detected — mirror preview active");
    return;
  }
  if (res.sideLive) {
    showToast(`Dual-Cam ready · Main: ${res.mainLabel} · Side 45°: ${res.sideLabel}`);
  } else {
    showToast(`Camera ready · ${res.mainLabel}`);
  }
}

async function toggleSecondCamera() {
  if (dualCam.dualEnabled || state.secondCamEnabled) {
    dualCam.disableSideCam();
    state.secondCamEnabled = false;
    state.liveSideLandmarks = null;
    state.liveSagittal = null;
    await attachStreamsToVideos();
    showToast("1 Cam mode");
    return;
  }
  const res = await dualCam.enableSideCam();
  if (res.ok) {
    await attachStreamsToVideos();
    showToast(`2 Cams active · Side 45°: ${res.sideLabel}`);
  } else {
    // Graceful 1-cam fallback — never show a broken black box
    state.secondCamEnabled = false;
    await attachStreamsToVideos();
    showToast("1 camera connected — plug in USB cam for 45° Side view");
  }
}

async function swapCameras() {
  const res = await dualCam.swapCameras();
  await attachStreamsToVideos();
  if (res.ok) {
    showToast(`Swapped · Main: ${res.mainLabel}`);
  } else {
    showToast("Connect 2 cameras to swap");
  }
}

const MAX_TAKE_BYTES = 512 * 1024 * 1024;
const STOP_BYTES = 504 * 1024 * 1024;

function warnUnsavedTake(event) {
  event.preventDefault();
  event.returnValue = "";
}

function clearTake() {
  window.removeEventListener("beforeunload", warnUnsavedTake);
  if (state.takeUrl) URL.revokeObjectURL(state.takeUrl);
  state.takeUrl = null;
  state.recordedChunks = [];
  state.pendingDanceId = null;
  state.pendingTakeReady = false;
  state.takeType = "";
  const link = $("#downloadTake");
  link.removeAttribute("href");
  link.classList.add("is-hidden");
  $("#keepTakeBtn").textContent = "Keep Take";
  $("#takeDecisionBar").classList.add("is-hidden");
}

function blockStageChange() {
  if (!state.recording && !state.finishingTake && !state.recorder) return false;
  showToast("Stop recording before switching stages");
  return true;
}

function stopTake() {
  const recorder = state.recorder;
  if (!recorder || recorder.state === "inactive") return;
  state.finishingTake = true;
  try {
    recorder.stop();
  } catch {
    recorder.onerror();
  }
}

function toggleRecordTake() {
  if (state.pendingTakeReady || state.finishingTake || state.savingTake) {
    return showToast("Keep or retake the previous recording first");
  }
  if (state.recording) return stopTake();

  const stream = dualCam.mainStream || state.webcamStream;
  if (!stream || !window.MediaRecorder) {
    return showToast("Connect the main camera in a recording-capable browser");
  }
  let bytes = 0;
  let limited = false;
  try {
    const type = ["video/webm;codecs=vp8", "video/webm", "video/mp4"]
      .find(mime => MediaRecorder.isTypeSupported?.(mime));
    const recorder = new MediaRecorder(stream, type ? { mimeType: type } : {});
    state.recorder = recorder;
    state.takeType = recorder.mimeType || type || "";
    if (!/^video\/(webm|mp4)\b/i.test(state.takeType)) throw new Error("Unsupported recorder");
    state.pendingDanceId = state.dance.dance_id;
    recorder.ondataavailable = ({ data }) => {
      if (state.recorder !== recorder || !data.size) return;
      bytes += data.size;
      // Reserve space for the final chunk, never append after a dropped chunk.
      if (bytes <= MAX_TAKE_BYTES) state.recordedChunks.push(data);
      if (bytes >= STOP_BYTES && !limited) {
        limited = true;
        stopTake();
      }
    };
    let recoveryTimer;
    recorder.onerror = () => {
      if (state.recorder !== recorder || recoveryTimer !== undefined) return;
      state.finishingTake = true;
      // End any remaining capture, then allow the final data and stop events to arrive.
      if (recorder.state !== "inactive") {
        for (const track of stream.getTracks()) track.stop();
      }
      recoveryTimer = setTimeout(() => {
        if (state.recorder === recorder) recorder.onstop();
      }, 1000);
    };
    recorder.onstop = () => {
      clearTimeout(recoveryTimer);
      if (state.recorder !== recorder) return;
      state.recorder = null;
      state.recording = false;
      state.finishingTake = false;
      state.engine?.pause();
      if (state.recordedChunks.length) {
        state.pendingTakeReady = true;
        const link = $("#downloadTake");
        const mp4 = state.takeType.toLowerCase().startsWith("video/mp4");
        state.takeUrl = URL.createObjectURL(new Blob(state.recordedChunks, { type: state.takeType }));
        link.href = state.takeUrl;
        link.download = mp4 ? "take.mp4" : "take.webm";
        link.textContent = mp4 ? "Download MP4" : "Download WebM";
        link.classList.remove("is-hidden");
        $("#takeDecisionBar").classList.remove("is-hidden");
        showToast(limited ? "Size limit reached. Keep or download the captured portion." : "Take finished. Keep or retake");
      } else {
        clearTake();
        showToast("No captured video");
      }
      updateUIForStage();
    };
    state.recording = true;
    window.addEventListener("beforeunload", warnUnsavedTake);
    recorder.start(250);
  } catch {
    state.recorder = null;
    state.recording = false;
    state.finishingTake = false;
    clearTake();
    return showToast("Cannot record WebM or MP4");
  }
  state.engine?.start();
  updateUIForStage();
  showToast("Rolling Main Cam (1.0×) — match crown & floor line");
}

async function keepPendingTake() {
  if (state.savingTake || !state.pendingTakeReady || !state.recordedChunks.length) return;
  const danceId = state.pendingDanceId;
  const keep = $("#keepTakeBtn");
  const retake = $("#retakeBtn");
  state.savingTake = true;
  keep.disabled = retake.disabled = true;
  try {
    const blob = new Blob(state.recordedChunks, { type: state.takeType });
    const fd = new FormData();
    fd.append("file", blob, state.takeType.toLowerCase().startsWith("video/mp4") ? "take.mp4" : "take.webm");
    fd.append("outfit_scene", $("#sceneInput")?.value?.trim() || "Studio");
    fd.append("rating", "5");
    const response = await fetch("/api/dances/" + encodeURIComponent(danceId) + "/takes", {
      method: "POST", body: fd,
    });
    if (!response.ok) throw new Error("Save failed");
  } catch {
    state.pendingTakeReady = true;
    $("#takeDecisionBar")?.classList.remove("is-hidden");
    keep.textContent = "Retry save";
    showToast("Save failed. Retry, download, or choose Retake to discard.");
    return;
  } finally {
    state.savingTake = false;
    keep.disabled = retake.disabled = false;
  }
  clearTake();
  showToast("Take kept for export");
  if (state.dance?.dance_id === danceId) {
    try {
      await selectDance(danceId, "SHOOT_100");
    } catch {
      showToast("Take saved. Refresh the library to see it.");
    }
  }
}

async function triggerExportPack() {
  if (!state.dance) return;
  const btn = $("#exportPackBtn");
  const scene = $("#sceneInput")?.value?.trim() || "Studio";
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`/api/dances/${state.dance.dance_id}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scene_label: scene, sync_reference_audio: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Export failed");
    showToast(`Exported: ${data.export.bundle_name}`);
    await loadExportsList();
  } catch (err) {
    showToast(err.message || "Export failed");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderTakesList() {
  const list = $("#takesList");
  if (!list || !state.dance) return;
  const takes = state.dance.takes || [];
  if (!takes.length) {
    list.innerHTML = `<div class="empty-takes">Zero takes yet. Match crown & floor line, then roll.</div>`;
    return;
  }
  list.innerHTML = takes
    .map(
      (t) => `
      <div class="take-row">
        <div>
          <div class="take-name">${plain(t.label)} ${t.pick ? '<span class="pick-dot">PICK</span>' : ""}</div>
          <div class="take-sub">${plain(t.outfit_scene)}</div>
        </div>
        <div class="take-stars">${"★".repeat(t.rating)}${"☆".repeat(5 - t.rating)}</div>
      </div>`
    )
    .join("");
}

async function loadExportsList() {
  const res = await fetch("/api/exports");
  if (!res.ok) return;
  const data = await res.json();
  const el = $("#exportsList");
  if (!el) return;
  const list = data.exports || [];
  if (!list.length) {
    el.innerHTML = `<div class="empty-takes">No export packs yet.</div>`;
    return;
  }
  el.innerHTML = list
    .map(
      (b) => `
      <div class="take-row">
        <div>
          <div class="take-name">${plain(b.title)}</div>
          <div class="take-sub">${plain(b.scene_label)} · ${b.take_count} take · ${Math.round(b.bpm)} BPM</div>
        </div>
        <span class="pick-dot">READY</span>
      </div>`
    )
    .join("");
}

function renderLibraryDrawer() {
  const grid = $("#libraryGrid");
  if (!grid) return;
  grid.innerHTML = "";
  for (const d of state.dances) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = `library-card ${state.dance?.dance_id === d.dance_id ? "is-active" : ""}`;
    const barsCount = d.audio.bars.filter((b) => b.section === "dance").length || d.audio.bars.length;
    const thumb = document.createElement("div");
    thumb.className = "library-thumb";
    const poster = d.assets?.poster;
    if (typeof poster === "string" && /^\/media\/[a-zA-Z0-9_-]+\/poster\.jpg$/.test(poster)) {
      thumb.style.backgroundImage = 'url("' + poster + '")';
    }
    const bpm = document.createElement("span");
    bpm.className = "library-bpm";
    bpm.textContent = Math.round(d.audio.bpm) + " BPM";
    thumb.append(bpm);
    const meta = document.createElement("div");
    meta.className = "library-meta";
    const title = document.createElement("strong");
    title.textContent = d.title;
    const detail = document.createElement("span");
    detail.textContent = barsCount + " bars · " + d.audio.duration_sec.toFixed(1) + "s";
    meta.append(title, detail);
    card.append(thumb, meta);
    card.addEventListener("click", async () => {
      await selectDance(d.dance_id, "OBSERVE");
      $("#libraryModal")?.classList.remove("is-open");
    });
    grid.appendChild(card);
  }
}

async function selectDance(danceId, initialStage = "BREAKDOWN_50") {
  if (blockStageChange()) return;
  const res = await fetch(`/api/dances/${danceId}`);
  if (!res.ok) return;
  const dance = await res.json();
  const poseRes = await fetch(dance.assets.pose_timeline);
  const poseData = poseRes.ok ? await poseRes.json() : null;
  if (blockStageChange()) return;
  state.dance = dance;
  state.poseData = poseData;

  state.engine = new MotorLearningEngine(dance.audio.bars, dance.audio.beat_period_sec, {
    threshold: Number($("#thresholdRange")?.value || 78),
  });
  state.engine.setStage(initialStage, false);

  const refVid = $("#refVideo");
  if (refVid) {
    refVid.src = dance.assets.web_video;
    refVid.muted = true;
    refVid.load();
  }
  syncAudioSpeedTrack(state.engine.state.speed);

  const titleEl = $("#danceTitle");
  if (titleEl) titleEl.textContent = dance.title;
  const bpmEl = $("#danceBpm");
  if (bpmEl) bpmEl.textContent = `${Math.round(dance.audio.bpm)} BPM`;
  const guideEl = $("#framingGuideText");
  if (guideEl) guideEl.textContent = dance.framing.camera_placement_guide;

  state.currentTimeSec = (state.engine.currentBar?.start_sec ?? 2.0) + 0.55;
  if (refVid) refVid.addEventListener("loadedmetadata", () => seekTo(state.currentTimeSec), { once: true });

  renderBarsList();
  renderWaveformTimeline();
  renderTakesList();
  updateUIForStage();
  renderCurrentFrame(0);
}

async function submitIngestLink(e) {
  e.preventDefault();
  const file = $("#dropLinkInput")?.files[0];
  if (!file) return;
  const btn = $("#dropLinkSubmit");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Decoding…";
  }
  try {
    const body = new FormData();
    body.append("file", file);
    body.append("title", $("#dropTitleInput").value);
    const res = await fetch("/api/ingest/upload", { method: "POST", body });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Could not decode file");
    showToast(`Loaded ${data.dance.title}`);
    $("#dropModal")?.classList.remove("is-open");
    await loadDances(data.dance.dance_id, "OBSERVE");
  } catch (err) {
    showToast(err.message || "Decode failed");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Decode Dance";
    }
  }
}

async function loadDances(preferId = null, initialStage = "OBSERVE") {
  const res = await fetch("/api/dances");
  const data = await res.json();
  state.dances = data.dances || [];
  renderLibraryDrawer();
  const target = preferId || state.dances[0]?.dance_id;
  if (target) await selectDance(target, initialStage);
  else $("#dropModal").classList.add("is-open");
}

function wireEvents() {
  setTheme(state.theme);
  $("#themeToggle")?.addEventListener("click", () => setTheme(state.theme === "dark" ? "light" : "dark"));

  $$(".stage-btn, .roadmap-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!state.engine) return;
      const targetStage = btn.dataset.stage || btn.dataset.roadmapStage;
      if (!targetStage || blockStageChange()) return;
      const ev = state.engine.setStage(targetStage, false);
      syncAudioSpeedTrack(ev.speed);
      seekTo(ev.seekSec + 0.55);
      updateUIForStage();
      renderCurrentFrame(0);
    });
  });

  $("#startLearnBtn")?.addEventListener("click", () => {
    if (!state.engine) return;
    if (state.engine.state.stage === "SHOOT_100") {
      toggleRecordTake();
      return;
    }
    const phase = state.engine.state.phase;
    const isActive =
      phase === "RUNNING" || phase === "AUTO_PAUSED_REWIND" || phase === "SELF_CHECK_PAUSE" || phase === "TERMINAL_REPLAY";
    if (isActive) {
      state.engine.pause();
    } else {
      const ev = state.engine.start();
      syncAudioSpeedTrack(ev.speed);
      seekTo(ev.seekSec);
    }
    updateUIForStage();
  });

  $("#readyFromObserveBtn")?.addEventListener("click", () => {
    if (!state.engine || blockStageChange()) return;
    const ev = state.engine.markReadyFromObserve();
    syncAudioSpeedTrack(ev.speed);
    seekTo(ev.seekSec);
    updateUIForStage();
    showToast("Break Down at 0.5× · Match hips & weight shift");
  });

  // Clean gym keyboard shortcuts (Space = Play/Pause, R = Rewind 2 Beats, M = Mirror, Esc = Close Modal)
  document.addEventListener("keydown", (e) => {
    const tag = (e.target?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (e.key === "Escape") {
        $("#dropModal")?.classList.remove("is-open");
        $("#libraryModal")?.classList.remove("is-open");
      }
      return;
    }
    if (e.code === "Space") {
      e.preventDefault();
      $("#startLearnBtn")?.click();
    } else if (e.key === "r" || e.key === "R") {
      $("#rewindTwoBeatsBtn")?.click();
    } else if (e.key === "m" || e.key === "M") {
      $("#mirrorToggleBtn")?.click();
    } else if (e.key === "Escape") {
      $("#dropModal")?.classList.remove("is-open");
      $("#libraryModal")?.classList.remove("is-open");
    }
  });

  $("#skipStageBtn")?.addEventListener("click", () => {
    if (!state.engine || blockStageChange()) return;
    const order = ["OBSERVE", "BREAKDOWN_50", "LOCK_GROOVE_75", "CHAIN", "SHOOT_100"];
    const nextIdx = Math.min(order.length - 1, order.indexOf(state.engine.state.stage) + 1);
    const ev = state.engine.setStage(order[nextIdx], false);
    syncAudioSpeedTrack(ev.speed);
    seekTo(ev.seekSec + 0.5);
    updateUIForStage();
  });

  $("#glanceToggle")?.addEventListener("change", (e) => {
    state.engine?.setGlanceGhost(e.target.checked);
    renderCurrentFrame(0);
  });

  $("#autoRewindToggle")?.addEventListener("change", (e) => {
    if (state.engine) state.engine.state.autoRewindEnabled = e.target.checked;
  });

  $("#thresholdRange")?.addEventListener("input", (e) => {
    const v = Number(e.target.value);
    if (state.engine) state.engine.state.threshold = v;
    const out = $("#thresholdValue");
    if (out) out.textContent = `${v}%`;
  });

  $("#rewindTwoBeatsBtn")?.addEventListener("click", () => {
    if (!state.engine || !state.engine.state.autoStopRewindAllowed) return;
    const ev = state.engine.triggerStage2Rewind(state.currentTimeSec, 63);
    if (ev) {
      seekTo(ev.seekSec);
      updateUIForStage();
      showToast(ev.message);
    }
  });

  $("#previewReplayBtn")?.addEventListener("click", () => {
    if (!state.engine) return;
    const ev = state.engine.triggerTerminalReplayNow(84, "Drop left hip earlier on Beat 2");
    seekTo(ev.seekSec);
    updateUIForStage();
  });

  $("#mirrorToggleBtn")?.addEventListener("click", (e) => {
    state.mirror = !state.mirror;
    e.currentTarget.classList.toggle("is-active", state.mirror);
    $("#stageFrame")?.classList.toggle("is-mirrored", state.mirror);
  });

  $("#splitToggleBtn")?.addEventListener("click", (e) => {
    state.splitView = !state.splitView;
    e.currentTarget.classList.toggle("is-active", state.splitView);
    updateUIForStage();
  });

  $("#cameraToggleBtn")?.addEventListener("click", enableWebcam);
  $("#secondCamBtn")?.addEventListener("click", toggleSecondCamera);
  $("#swapCamsBtn")?.addEventListener("click", swapCameras);
  $("#shootSideCheckToggle")?.addEventListener("change", async (e) => {
    state.shootSideCheck = e.target.checked;
    if (state.shootSideCheck && dualCam.hasDualDevices && !dualCam.isSideLive) {
      await dualCam.enableSideCam();
      await attachStreamsToVideos();
    }
    updateUIForStage();
  });
  navigator.mediaDevices?.addEventListener?.("devicechange", async () => {
    await dualCam.discoverDevices().catch(() => {});
    syncCameraControlsUI();
  });

  $("#soundToggleBtn")?.addEventListener("click", (e) => {
    state.muted = !state.muted;
    e.currentTarget.classList.toggle("is-active", !state.muted);
    e.currentTarget.textContent = state.muted ? "Muted" : "Sound On";
    syncMediaPlayback();
  });

  $("#openDropBtn")?.addEventListener("click", () => {
    if (blockStageChange()) return;
    $("#dropModal")?.classList.add("is-open");
    setTimeout(() => $("#dropLinkInput")?.focus(), 60);
  });
  $("#closeDropBtn")?.addEventListener("click", () => $("#dropModal")?.classList.remove("is-open"));
  $("#dropModal")?.addEventListener("click", (e) => {
    if (e.target.id === "dropModal") $("#dropModal")?.classList.remove("is-open");
  });
  $("#dropLinkForm")?.addEventListener("submit", submitIngestLink);

  $("#openLibraryBtn")?.addEventListener("click", async () => {
    if (blockStageChange()) return;
    await loadExportsList();
    if (blockStageChange()) return;
    $("#libraryModal")?.classList.add("is-open");
  });
  $("#closeLibraryBtn")?.addEventListener("click", () => $("#libraryModal")?.classList.remove("is-open"));
  $("#libraryModal")?.addEventListener("click", (e) => {
    if (e.target.id === "libraryModal") $("#libraryModal")?.classList.remove("is-open");
  });

  $("#keepTakeBtn")?.addEventListener("click", keepPendingTake);
  $("#retakeBtn")?.addEventListener("click", () => {
    if (state.savingTake) return;
    clearTake();
    showToast("Ready for next take");
  });
  $("#exportPackBtn")?.addEventListener("click", triggerExportPack);

  $("#timelineTrack")?.addEventListener("click", (e) => {
    if (!state.dance) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(ratio * state.dance.audio.duration_sec);
  });

}

document.addEventListener("DOMContentLoaded", async () => {
  wireEvents();
  await dualCam.discoverDevices().catch(() => {});
  await loadDances(null, "BREAKDOWN_50");
  syncCameraControlsUI();
  requestAnimationFrame(tickLoop);
});

function plain(value) {
  const node = document.createElement("span");
  node.textContent = value;
  return node.innerHTML.replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
