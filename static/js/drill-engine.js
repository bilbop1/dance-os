/**
 * DanceOS 5-Stage Evidence-Based Motor-Learning Curriculum State Machine (Browser Mirror of danceos/drill.py)
 *   1. OBSERVE          (100%): Hands-off x2 observe, pelvis/torso/shoulder CoG anchor ONLY
 *   2. BREAKDOWN_50   (50%):  Full mirror + ghost + weight-shift arrows + ONLY stage with Auto-Stop/2-Beat Rewind
 *   3. LOCK_GROOVE_75 (75%):  No mid-bar auto-stop; CHI YouMove fading ghost (75%->40%->15%->0%) + 1.5s pause -> 4s side-by-side replay
 *   4. CHAIN          (85%->100%): Interleaved A -> B -> A -> C -> A+B+C, zero skeleton default + delayed replay
 *   5. SHOOT_100      (100%): Zero crutch — clean camera framing guide + countdown + post-take Keep/Retake
 */

import { buildCalmSingleCue } from "./scoring.js";

export const FADING_GHOST_SCHEDULE = [0.75, 0.4, 0.15, 0.0];

export const STAGE_META = {
  OBSERVE: { label: "Observe", shortSpeed: "1.0×", subtitle: "Observe hips & shoulders first" },
  BREAKDOWN_50: { label: "Break Down (0.5×)", shortSpeed: "0.5×", subtitle: "Slow drill · 0.5× speed" },
  LOCK_GROOVE_75: { label: "Lock Groove (0.75×)", shortSpeed: "0.75×", subtitle: "Keep flow · guide fades out" },
  CHAIN: { label: "Chain (0.85×)", shortSpeed: "0.85×", subtitle: "Recall bars from memory" },
  SHOOT_100: { label: "Shoot (1.0×)", shortSpeed: "1.0×", subtitle: "Full speed · camera guide" },
};

export function buildInterleavedChain(barCount) {
  const letters = "ABCDEFGH";
  if (barCount <= 1) {
    return [
      { id: "step_0", label: "A", barIndices: [0], speed: 0.85 },
      { id: "step_1", label: "Full", barIndices: [0], speed: 1.0 },
    ];
  }
  if (barCount === 2) {
    return [
      { id: "step_0", label: "A", barIndices: [0], speed: 0.85 },
      { id: "step_1", label: "B", barIndices: [1], speed: 0.85 },
      { id: "step_2", label: "A", barIndices: [0], speed: 0.85 },
      { id: "step_3", label: "A+B", barIndices: [0, 1], speed: 1.0 },
    ];
  }
  const seq = [
    { id: "step_0", label: "A", barIndices: [0], speed: 0.85 },
    { id: "step_1", label: "B", barIndices: [1], speed: 0.85 },
    { id: "step_2", label: "A", barIndices: [0], speed: 0.85 },
    { id: "step_3", label: "C", barIndices: [2], speed: 0.85 },
  ];
  for (let i = 3; i < Math.min(barCount, letters.length); i++) {
    seq.push({ id: `step_${seq.length}`, label: letters[i], barIndices: [i], speed: 0.85 });
  }
  const fullLabel = Array.from({ length: Math.min(barCount, letters.length) }, (_, i) => letters[i]).join("+");
  seq.push({
    id: `step_${seq.length}`,
    label: fullLabel,
    barIndices: Array.from({ length: barCount }, (_, i) => i),
    speed: 1.0,
  });
  return seq;
}

export class MotorLearningEngine {
  constructor(bars, beatPeriodSec, { threshold = 78, missWindowSec = 0.55, rewindCuePauseSec = 1.0, selfCheckPauseSec = 1.5, terminalReplaySec = 4.0 } = {}) {
    const danceBars = bars.filter((b) => b.section === "dance");
    this.bars = danceBars.length ? danceBars : bars;
    this.beatPeriodSec = Math.max(0.2, beatPeriodSec || 0.42);
    this.missWindowSec = missWindowSec;
    this.rewindCuePauseSec = rewindCuePauseSec;
    this.selfCheckPauseSec = selfCheckPauseSec;
    this.terminalReplaySec = terminalReplaySec;

    this.state = {
      stage: "OBSERVE",
      phase: "IDLE", // IDLE | RUNNING | AUTO_PAUSED_REWIND | SELF_CHECK_PAUSE | TERMINAL_REPLAY | COMPLETED
      activeBarIndex: 0,
      speed: 1.0,
      threshold,
      overlayMode: "cog_anchor",
      ghostOpacity: 0,
      glanceGhostEnabled: false,
      autoStopRewindAllowed: false,
      autoRewindEnabled: true,
      observeCount: 0,
      observeTarget: 2,
      consecutiveCleanReps: 0,
      requiredCleanReps: 2,
      fadeStepIndex: 0,
      chainStepIndex: 0,
      chainSteps: buildInterleavedChain(this.bars.length),
      currentSeekSec: this.bars[0]?.start_sec ?? 0,
      pauseRemainingSec: 0,
      replayRemainingSec: 0,
      replayStartSec: 0,
      replayEndSec: 0,
      rewindCount: 0,
      lastBarScore: 0,
      lastWeakestLimb: null,
      singleDeltaCue: "Observe hips and shoulders first",
      lastMessage: "Observe 2× at full tempo · hips & torso",
      completedStages: [],
    };

    this._barScores = [];
    this._lowAccum = 0;
    this._barElapsed = 0;
    this._limbErrs = {};
    this._worstBeat = 2;
    this._configureStage("OBSERVE", true);
  }

  get currentBar() {
    const idx = Math.max(0, Math.min(this.state.activeBarIndex, this.bars.length - 1));
    return this.bars[idx];
  }

  get activeWindowBounds() {
    if (this.state.stage === "CHAIN" && this.state.chainSteps.length) {
      const step = this.state.chainSteps[Math.min(this.state.chainStepIndex, this.state.chainSteps.length - 1)];
      const first = this.bars[step.barIndices[0]];
      const last = this.bars[step.barIndices[step.barIndices.length - 1]];
      return [first.start_sec, last.end_sec];
    }
    if (this.state.stage === "OBSERVE" || this.state.stage === "SHOOT_100") {
      return [this.bars[0].start_sec, this.bars[this.bars.length - 1].end_sec];
    }
    return [this.currentBar.start_sec, this.currentBar.end_sec];
  }

  _resetBuffers() {
    this._barScores = [];
    this._lowAccum = 0;
    this._barElapsed = 0;
    this._limbErrs = {};
    this._worstBeat = 2;
  }

  _configureStage(stage, resetPhase = false) {
    this.state.stage = stage;
    this._resetBuffers();
    if (resetPhase) this.state.phase = "IDLE";

    if (stage === "OBSERVE") {
      this.state.speed = 1.0;
      this.state.overlayMode = "cog_anchor";
      this.state.ghostOpacity = 0;
      this.state.autoStopRewindAllowed = false;
      this.state.observeCount = 0;
      this.state.requiredCleanReps = 2;
      this.state.consecutiveCleanReps = 0;
      this.state.currentSeekSec = this.bars[0].start_sec;
      this.state.singleDeltaCue = "Anchor gaze on hips & shoulders (hands-off)";
      this.state.lastMessage = "Observe 2× at full tempo";
    } else if (stage === "BREAKDOWN_50") {
      this.state.speed = 0.5;
      this.state.overlayMode = "full_ghost_weight";
      this.state.ghostOpacity = 1.0;
      this.state.autoStopRewindAllowed = true;
      this.state.consecutiveCleanReps = 0;
      this.state.requiredCleanReps = 2;
      this.state.currentSeekSec = this.currentBar.start_sec;
      this.state.singleDeltaCue = "Match weight shift at 0.5× speed";
      this.state.lastMessage = `Break Down ${this.currentBar.label} · 0.5×`;
    } else if (stage === "LOCK_GROOVE_75") {
      this.state.speed = 0.75;
      this.state.overlayMode = "fading_ghost";
      this.state.fadeStepIndex = 0;
      this.state.ghostOpacity = FADING_GHOST_SCHEDULE[0];
      this.state.autoStopRewindAllowed = false;
      this.state.consecutiveCleanReps = 0;
      this.state.requiredCleanReps = 3;
      this.state.currentSeekSec = this.currentBar.start_sec;
      this.state.singleDeltaCue = "Keep flow — ghost fades 75% → 0%";
      this.state.lastMessage = `Lock Groove ${this.currentBar.label} · 75%`;
    } else if (stage === "CHAIN") {
      const step = this.state.chainSteps[Math.min(this.state.chainStepIndex, this.state.chainSteps.length - 1)];
      this.state.speed = step.speed;
      this.state.activeBarIndex = step.barIndices[0];
      this.state.overlayMode = "unassisted";
      this.state.ghostOpacity = this.state.glanceGhostEnabled ? 0.25 : 0.0;
      this.state.autoStopRewindAllowed = false;
      this.state.consecutiveCleanReps = 0;
      this.state.requiredCleanReps = this.state.chainSteps.length;
      this.state.currentSeekSec = this.bars[step.barIndices[0]].start_sec;
      this.state.singleDeltaCue = `Chain ${step.label} from memory`;
      this.state.lastMessage = `Chain ${step.label} · ${Math.round(step.speed * 100)}%`;
    } else if (stage === "SHOOT_100") {
      this.state.speed = 1.0;
      this.state.overlayMode = "framing_guide_only";
      this.state.ghostOpacity = 0.0;
      this.state.autoStopRewindAllowed = false;
      this.state.currentSeekSec = this.bars[0].start_sec;
      this.state.singleDeltaCue = "Zero crutch · align crown & floor line";
      this.state.lastMessage = "Shoot Mode · 100% original tempo";
    }
  }

  setStage(stage, autoStart = false) {
    this._configureStage(stage, !autoStart);
    if (autoStart) this.state.phase = "RUNNING";
    return this._ev("stage_change", this.state.currentSeekSec, 0);
  }

  start() {
    const [startSec] = this.activeWindowBounds;
    this.state.phase = "RUNNING";
    this.state.currentSeekSec = startSec;
    this._resetBuffers();
    return this._ev("start", startSec, 0);
  }

  pause() {
    this.state.phase = "IDLE";
  }

  markReadyFromObserve() {
    if (!this.state.completedStages.includes("OBSERVE")) this.state.completedStages.push("OBSERVE");
    return this.setStage("BREAKDOWN_50", true);
  }

  selectBar(idx) {
    this.state.activeBarIndex = Math.max(0, Math.min(idx, this.bars.length - 1));
    this.state.consecutiveCleanReps = 0;
    this.state.currentSeekSec = this.currentBar.start_sec;
    this._resetBuffers();
    return this._ev("select_bar", this.state.currentSeekSec, 0);
  }

  selectChainStep(stepIdx) {
    this.state.chainStepIndex = Math.max(0, Math.min(stepIdx, this.state.chainSteps.length - 1));
    if (this.state.stage === "CHAIN") {
      const step = this.state.chainSteps[this.state.chainStepIndex];
      this.state.speed = step.speed;
      this.state.activeBarIndex = step.barIndices[0];
      this.state.currentSeekSec = this.bars[step.barIndices[0]].start_sec;
      this.state.lastMessage = `Chain ${step.label} · ${Math.round(step.speed * 100)}%`;
    }
    return this._ev("chain_select", this.state.currentSeekSec, 0);
  }

  setGlanceGhost(enabled) {
    this.state.glanceGhostEnabled = Boolean(enabled);
    if (this.state.stage === "CHAIN") {
      this.state.ghostOpacity = this.state.glanceGhostEnabled ? 0.25 : 0.0;
    }
  }

  _dominantSingleDelta() {
    let bestLimb = null, bestAvg = -1;
    for (const [limb, arr] of Object.entries(this._limbErrs)) {
      const avg = arr.reduce((s, v) => s + v, 0) / arr.length;
      if (avg > bestAvg) {
        bestAvg = avg;
        bestLimb = limb;
      }
    }
    return {
      limb: bestLimb,
      err: Math.max(0, Math.round(bestAvg * 10) / 10),
      cue: buildCalmSingleCue(bestLimb, Math.max(0, bestAvg), this._worstBeat),
    };
  }

  _ev(kind, seekSec, score, weakestLimb = null) {
    return {
      kind,
      stage: this.state.stage,
      barIndex: this.state.activeBarIndex,
      speed: this.state.speed,
      seekSec,
      score: Math.round(score * 10) / 10,
      ghostOpacity: this.state.ghostOpacity,
      singleDeltaCue: this.state.singleDeltaCue,
      weakestLimb,
      message: this.state.lastMessage,
    };
  }

  triggerStage2Rewind(currentTimeSec, avgScore) {
    if (!this.state.autoStopRewindAllowed) return null;
    const [startSec] = this.activeWindowBounds;
    const rewindSec = Math.max(startSec, Math.round((currentTimeSec - 2 * this.beatPeriodSec) * 1000) / 1000);
    const delta = this._dominantSingleDelta();
    this.state.phase = "AUTO_PAUSED_REWIND";
    this.state.consecutiveCleanReps = 0;
    this.state.rewindCount += 1;
    this.state.currentSeekSec = rewindSec;
    this.state.pauseRemainingSec = this.rewindCuePauseSec;
    this.state.lastBarScore = Math.round(avgScore * 10) / 10;
    this.state.lastWeakestLimb = delta.limb;
    this.state.singleDeltaCue = delta.cue === "Groove locked" ? "Drop left hip earlier on Beat 2" : delta.cue;
    this.state.lastMessage = `${this.state.singleDeltaCue} · Rewind 2 beats`;
    this._resetBuffers();
    return this._ev("auto_rewind", rewindSec, avgScore, delta.limb);
  }

  triggerTerminalReplayNow(avgScore = 84, singleCue = "Drop left hip earlier on Beat 2") {
    const [startSec, endSec] = this.activeWindowBounds;
    this.state.phase = "TERMINAL_REPLAY";
    this.state.pauseRemainingSec = 0;
    this.state.replayRemainingSec = this.terminalReplaySec;
    this.state.replayStartSec = Math.max(startSec, endSec - this.terminalReplaySec);
    this.state.replayEndSec = endSec;
    this.state.lastBarScore = avgScore;
    this.state.singleDeltaCue = singleCue;
    this.state.lastMessage = `Side-by-Side Replay · ${singleCue}`;
    return this._ev("terminal_replay_start", this.state.replayStartSec, avgScore);
  }

  _beginSelfCheck(avg, startSec, endSec) {
    const delta = this._dominantSingleDelta();
    this.state.phase = "SELF_CHECK_PAUSE";
    this.state.pauseRemainingSec = this.selfCheckPauseSec;
    this.state.replayRemainingSec = this.terminalReplaySec;
    this.state.replayStartSec = Math.max(startSec, endSec - this.terminalReplaySec);
    this.state.replayEndSec = endSec;
    this.state.lastBarScore = Math.round(avg * 10) / 10;
    this.state.lastWeakestLimb = delta.limb;
    this.state.singleDeltaCue = delta.cue;
    this.state.lastMessage = "How did that feel? Replay in 1.5s…";
    this._resetBuffers();
    return this._ev("self_check_pause", this.state.replayStartSec, avg, delta.limb);
  }

  step(currentTimeSec, frameScore = 90, dtSec = 0.05, weakestLimb = null, weakestErrDeg = 0) {
    if (this.state.phase === "IDLE" || this.state.phase === "COMPLETED") return null;

    if (this.state.phase === "AUTO_PAUSED_REWIND") {
      this.state.pauseRemainingSec = Math.max(0, this.state.pauseRemainingSec - dtSec);
      if (this.state.pauseRemainingSec <= 0) {
        this.state.phase = "RUNNING";
        this.state.lastMessage = `Go! ${this.currentBar.label} · 50%`;
        return this._ev("rewind_resume", this.state.currentSeekSec, frameScore);
      }
      return null;
    }

    if (this.state.phase === "SELF_CHECK_PAUSE") {
      this.state.pauseRemainingSec = Math.max(0, this.state.pauseRemainingSec - dtSec);
      if (this.state.pauseRemainingSec <= 0) {
        this.state.phase = "TERMINAL_REPLAY";
        this.state.lastMessage = `Side-by-Side Replay · ${this.state.singleDeltaCue}`;
        return this._ev("terminal_replay_start", this.state.replayStartSec, this.state.lastBarScore, this.state.lastWeakestLimb);
      }
      return null;
    }

    if (this.state.phase === "TERMINAL_REPLAY") {
      this.state.replayRemainingSec = Math.max(0, this.state.replayRemainingSec - dtSec);
      if (this.state.replayRemainingSec <= 0) return this._finishTerminalReplay();
      return null;
    }

    const [startSec, endSec] = this.activeWindowBounds;
    this._barElapsed += dtSec;
    const beatInBar = Math.max(1, Math.min(8, Math.floor((currentTimeSec - startSec) / this.beatPeriodSec) + 1));

    if (this.state.stage === "OBSERVE") {
      if (currentTimeSec >= endSec - 0.05) {
        this.state.observeCount += 1;
        if (this.state.observeCount >= this.state.observeTarget) {
          if (!this.state.completedStages.includes("OBSERVE")) this.state.completedStages.push("OBSERVE");
          this._configureStage("BREAKDOWN_50", false);
          this.state.phase = "RUNNING";
          return this._ev("stage_graduate", this.state.currentSeekSec, 100);
        }
        this.state.currentSeekSec = startSec;
        this.state.lastMessage = `Observe ${this.state.observeCount + 1}/${this.state.observeTarget} · Hips & shoulders`;
        return this._ev("observe_loop", startSec, 100);
      }
      return null;
    }

    this._barScores.push(frameScore);
    if (weakestLimb && weakestErrDeg > 10) {
      if (!this._limbErrs[weakestLimb]) this._limbErrs[weakestLimb] = [];
      this._limbErrs[weakestLimb].push(weakestErrDeg);
      if (frameScore < this.state.threshold) this._worstBeat = beatInBar;
    }

    if (this.state.autoStopRewindAllowed && this.state.autoRewindEnabled && this._barElapsed >= 0.4) {
      if (frameScore < this.state.threshold) {
        this._lowAccum += dtSec;
        if (this._lowAccum >= this.missWindowSec) {
          const n = Math.max(1, Math.round(this.missWindowSec / Math.max(dtSec, 0.01)));
          const recent = this._barScores.slice(-n);
          return this.triggerStage2Rewind(currentTimeSec, recent.reduce((s, v) => s + v, 0) / recent.length);
        }
      } else {
        this._lowAccum = Math.max(0, this._lowAccum - dtSec * 0.6);
      }
    }

    if (currentTimeSec >= endSec - 0.04) {
      const avg = this._barScores.reduce((s, v) => s + v, 0) / Math.max(1, this._barScores.length);
      this.state.lastBarScore = Math.round(avg * 10) / 10;

      if (this.state.stage === "BREAKDOWN_50") {
        if (avg < this.state.threshold && this.state.autoRewindEnabled) {
          return this.triggerStage2Rewind(currentTimeSec, avg);
        }
        this.state.consecutiveCleanReps += 1;
        this._resetBuffers();
        if (this.state.consecutiveCleanReps >= this.state.requiredCleanReps) {
          if (!this.state.completedStages.includes("BREAKDOWN_50")) this.state.completedStages.push("BREAKDOWN_50");
          this._configureStage("LOCK_GROOVE_75", false);
          this.state.phase = "RUNNING";
          return this._ev("stage_graduate", this.state.currentSeekSec, avg);
        }
        this.state.currentSeekSec = startSec;
        this.state.lastMessage = `Clean ${this.state.consecutiveCleanReps}/2 at 50% · One more`;
        return this._ev("clean_rep", startSec, avg);
      }

      if (this.state.stage === "LOCK_GROOVE_75" || this.state.stage === "CHAIN") {
        return this._beginSelfCheck(avg, startSec, endSec);
      }

      if (this.state.stage === "SHOOT_100") {
        const delta = this._dominantSingleDelta();
        this.state.lastWeakestLimb = delta.limb;
        this.state.singleDeltaCue = delta.cue;
        this.state.phase = "COMPLETED";
        this.state.lastMessage = `Take done · ${Math.round(avg)}% — Keep or Retake`;
        this._resetBuffers();
        return this._ev("shoot_take_complete", startSec, avg, delta.limb);
      }
    }

    return null;
  }

  _finishTerminalReplay() {
    const avg = this.state.lastBarScore;
    if (this.state.stage === "LOCK_GROOVE_75") {
      if (avg >= this.state.threshold) {
        this.state.consecutiveCleanReps += 1;
        this.state.fadeStepIndex = Math.min(FADING_GHOST_SCHEDULE.length - 1, this.state.fadeStepIndex + 1);
        this.state.ghostOpacity = FADING_GHOST_SCHEDULE[this.state.fadeStepIndex];
      } else {
        this.state.consecutiveCleanReps = 0;
      }
      const grad = this.state.consecutiveCleanReps >= 3 || (avg >= 85 && this.state.consecutiveCleanReps >= 2);
      if (grad) {
        if (!this.state.completedStages.includes("LOCK_GROOVE_75")) this.state.completedStages.push("LOCK_GROOVE_75");
        this.state.chainStepIndex = 0;
        this._configureStage("CHAIN", false);
        this.state.phase = "RUNNING";
        return this._ev("stage_graduate", this.state.currentSeekSec, avg);
      }
      const [startSec] = this.activeWindowBounds;
      this.state.phase = "RUNNING";
      this.state.currentSeekSec = startSec;
      this.state.lastMessage = `Lock Groove 75% · Ghost ${Math.round(this.state.ghostOpacity * 100)}%`;
      return this._ev("fade_step", startSec, avg);
    }

    if (avg >= this.state.threshold - 3) {
      if (this.state.chainStepIndex + 1 < this.state.chainSteps.length) {
        this.state.chainStepIndex += 1;
        const step = this.state.chainSteps[this.state.chainStepIndex];
        this.state.speed = step.speed;
        this.state.activeBarIndex = step.barIndices[0];
        const startSec = this.bars[step.barIndices[0]].start_sec;
        this.state.currentSeekSec = startSec;
        this.state.phase = "RUNNING";
        this.state.lastMessage = `Chain ${step.label} · ${Math.round(step.speed * 100)}%`;
        return this._ev("chain_advance", startSec, avg);
      }
      if (!this.state.completedStages.includes("CHAIN")) this.state.completedStages.push("CHAIN");
      this._configureStage("SHOOT_100", false);
      this.state.phase = "IDLE";
      return this._ev("stage_graduate", this.state.currentSeekSec, avg);
    }

    const [startSec] = this.activeWindowBounds;
    this.state.phase = "RUNNING";
    this.state.currentSeekSec = startSec;
    return this._ev("chain_retry", startSec, avg);
  }
}
