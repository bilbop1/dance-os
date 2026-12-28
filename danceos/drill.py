"""Evidence-Based 5-Stage Motor-Learning Curriculum State Machine.

Stages:
  1. OBSERVE          (100% speed): Hands-off observe x2 with pelvis/torso/shoulder CoG anchor ONLY.
  2. BREAKDOWN_50   (50% speed):  Live mirror + full ghost + weight-shift arrows. ONLY stage with Auto-Stop + 2-beat rewind.
                                  Graduates bar after 2 consecutive clean reps at 50%.
  3. LOCK_GROOVE_75 (75% speed):  NO mid-bar auto-stop! Progressive CHI YouMove ghost fade (75% -> 40% -> 15% -> 0%)
                                  + 1.5s self-check pause -> 4s synced side-by-side terminal replay (single biggest delta).
                                  Graduates at 3 consecutive clean reps (or >=85% groove lock).
  4. CHAIN          (85% -> 100%): Interleaved contextual-interference chaining (A -> B -> A -> C -> A+B+C),
                                   zero live skeleton by default (optional glance toggle) + delayed terminal replay.
  5. SHOOT_100      (100% speed): Unassisted retention & vertical clip capture — ZERO live mirror skeleton,
                                  strictly optical camera framing guide + countdown + Keep/Retake.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from danceos.config import DEFAULT_DRILL_THRESHOLD, FADING_GHOST_SCHEDULE
from danceos.scoring import build_calm_single_cue

STAGE_ORDER: tuple[str, ...] = ("OBSERVE", "BREAKDOWN_50", "LOCK_GROOVE_75", "CHAIN", "SHOOT_100")

STAGE_LABELS: dict[str, str] = {
    "OBSERVE": "Observe",
    "BREAKDOWN_50": "Break Down (50%)",
    "LOCK_GROOVE_75": "Lock Groove (75%)",
    "CHAIN": "Chain",
    "SHOOT_100": "Shoot (100%)",
}


def build_interleaved_chain(bar_count: int) -> list[dict[str, Any]]:
    """Build contextual-interference interleaved sequence (e.g. A -> B -> A -> C -> A+B+C)."""
    letters = "ABCDEFGH"
    if bar_count <= 1:
        return [
            {"id": "step_0", "label": "A", "bar_indices": [0], "speed": 0.85},
            {"id": "step_1", "label": "Full", "bar_indices": [0], "speed": 1.00},
        ]
    if bar_count == 2:
        return [
            {"id": "step_0", "label": "A", "bar_indices": [0], "speed": 0.85},
            {"id": "step_1", "label": "B", "bar_indices": [1], "speed": 0.85},
            {"id": "step_2", "label": "A", "bar_indices": [0], "speed": 0.85},
            {"id": "step_3", "label": "A+B", "bar_indices": [0, 1], "speed": 1.00},
        ]
    # 3+ bars: A -> B -> A -> C -> (D...) -> A+B+C...
    seq: list[dict[str, Any]] = [
        {"id": "step_0", "label": letters[0], "bar_indices": [0], "speed": 0.85},
        {"id": "step_1", "label": letters[1], "bar_indices": [1], "speed": 0.85},
        {"id": "step_2", "label": letters[0], "bar_indices": [0], "speed": 0.85},
        {"id": "step_3", "label": letters[2], "bar_indices": [2], "speed": 0.85},
    ]
    for extra in range(3, min(bar_count, len(letters))):
        seq.append({"id": f"step_{len(seq)}", "label": letters[extra], "bar_indices": [extra], "speed": 0.85})
    full_label = "+".join(letters[i] for i in range(min(bar_count, len(letters))))
    seq.append(
        {
            "id": f"step_{len(seq)}",
            "label": full_label,
            "bar_indices": list(range(bar_count)),
            "speed": 1.00,
        }
    )
    return seq


@dataclass
class DrillEvent:
    kind: str
    stage: str
    bar_index: int
    speed: float
    seek_sec: float
    score: float
    message: str
    ghost_opacity: float
    single_delta_cue: str | None = None
    weakest_limb: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class CurriculumState:
    stage: str = "OBSERVE"  # OBSERVE | BREAKDOWN_50 | LOCK_GROOVE_75 | CHAIN | SHOOT_100
    phase: str = "IDLE"   # IDLE | RUNNING | AUTO_PAUSED_REWIND | SELF_CHECK_PAUSE | TERMINAL_REPLAY | COMPLETED
    active_bar_index: int = 0
    speed: float = 1.00
    threshold: float = DEFAULT_DRILL_THRESHOLD
    overlay_mode: str = "cog_anchor"  # cog_anchor | full_ghost_weight | fading_ghost | unassisted | framing_guide_only
    ghost_opacity: float = 0.0
    glance_ghost_enabled: bool = False
    auto_stop_rewind_allowed: bool = False
    auto_rewind_enabled: bool = True

    # Stage 1: Observe x2
    observe_count: int = 0
    observe_target: int = 2

    # Stage 2 & 3: Consecutive clean reps
    consecutive_clean_reps: int = 0
    required_clean_reps: int = 2
    fade_step_index: int = 0

    # Stage 4: Interleaved chain progress
    chain_step_index: int = 0
    chain_steps: list[dict[str, Any]] = field(default_factory=list)

    # Timers & terminal replay
    current_seek_sec: float = 0.0
    pause_remaining_sec: float = 0.0
    replay_remaining_sec: float = 0.0
    replay_start_sec: float = 0.0
    replay_end_sec: float = 0.0
    rewind_count: int = 0

    last_bar_score: float = 0.0
    last_weakest_limb: str | None = None
    single_delta_cue: str = "Observe hips and shoulders first"
    last_message: str = "Observe 2× at full tempo"
    completed_stages: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class MotorLearningEngine:
    """Deterministic 5-stage motor-learning state machine for DanceOS."""

    def __init__(
        self,
        bars: list[dict[str, Any]],
        beat_period_sec: float,
        threshold: float = DEFAULT_DRILL_THRESHOLD,
        miss_window_sec: float = 0.55,
        rewind_cue_pause_sec: float = 1.0,
        self_check_pause_sec: float = 1.5,
        terminal_replay_sec: float = 4.0,
    ) -> None:
        dance_bars = [b for b in bars if b.get("section") == "dance"]
        self.bars = dance_bars if dance_bars else list(bars)
        if not self.bars:
            raise ValueError("MotorLearningEngine requires at least one phrase bar")
        self.beat_period_sec = max(0.2, float(beat_period_sec))
        self.miss_window_sec = float(miss_window_sec)
        self.rewind_cue_pause_sec = float(rewind_cue_pause_sec)
        self.self_check_pause_sec = float(self_check_pause_sec)
        self.terminal_replay_sec = float(terminal_replay_sec)

        chain = build_interleaved_chain(len(self.bars))
        self.state = CurriculumState(
            threshold=float(threshold),
            chain_steps=chain,
            current_seek_sec=float(self.bars[0]["start_sec"]),
        )
        self._bar_scores: list[float] = []
        self._low_score_accum_sec: float = 0.0
        self._bar_elapsed_sec: float = 0.0
        self._limb_err_accum: dict[str, list[float]] = {}
        self._worst_beat_in_bar: int = 2
        self._configure_stage("OBSERVE", reset_phase=True)

    @property
    def current_bar(self) -> dict[str, Any]:
        idx = max(0, min(self.state.active_bar_index, len(self.bars) - 1))
        return self.bars[idx]

    @property
    def active_window_bounds(self) -> tuple[float, float]:
        if self.state.stage == "CHAIN" and self.state.chain_steps:
            step = self.state.chain_steps[min(self.state.chain_step_index, len(self.state.chain_steps) - 1)]
            b_indices = step["bar_indices"]
            return float(self.bars[b_indices[0]]["start_sec"]), float(self.bars[b_indices[-1]]["end_sec"])
        if self.state.stage in ("OBSERVE", "SHOOT_100"):
            return float(self.bars[0]["start_sec"]), float(self.bars[-1]["end_sec"])
        bar = self.current_bar
        return float(bar["start_sec"]), float(bar["end_sec"])

    def _reset_buffers(self) -> None:
        self._bar_scores.clear()
        self._low_score_accum_sec = 0.0
        self._bar_elapsed_sec = 0.0
        self._limb_err_accum.clear()
        self._worst_beat_in_bar = 2

    def _configure_stage(self, stage: str, reset_phase: bool = False) -> None:
        if stage not in STAGE_ORDER:
            raise ValueError(f"Unknown stage: {stage}")
        self.state.stage = stage
        self._reset_buffers()
        if reset_phase:
            self.state.phase = "IDLE"

        if stage == "OBSERVE":
            self.state.speed = 1.00
            self.state.overlay_mode = "cog_anchor"
            self.state.ghost_opacity = 0.0
            self.state.auto_stop_rewind_allowed = False
            self.state.observe_count = 0
            self.state.required_clean_reps = 2
            self.state.consecutive_clean_reps = 0
            self.state.current_seek_sec = float(self.bars[0]["start_sec"])
            self.state.single_delta_cue = "Observe hips & shoulders first (hands-off)"
            self.state.last_message = "Observe 2× at full tempo · hips & torso"
        elif stage == "BREAKDOWN_50":
            self.state.speed = 0.50
            self.state.overlay_mode = "full_ghost_weight"
            self.state.ghost_opacity = 1.00
            self.state.auto_stop_rewind_allowed = True
            self.state.consecutive_clean_reps = 0
            self.state.required_clean_reps = 2
            self.state.current_seek_sec = float(self.current_bar["start_sec"])
            self.state.single_delta_cue = "Follow weight-shift arrows at 50%"
            self.state.last_message = f"Break Down {self.current_bar['label']} · 50%"
        elif stage == "LOCK_GROOVE_75":
            self.state.speed = 0.75
            self.state.overlay_mode = "fading_ghost"
            self.state.fade_step_index = 0
            self.state.ghost_opacity = FADING_GHOST_SCHEDULE[0]  # 0.75 -> 0.40 -> 0.15 -> 0.00
            self.state.auto_stop_rewind_allowed = False
            self.state.consecutive_clean_reps = 0
            self.state.required_clean_reps = 3
            self.state.current_seek_sec = float(self.current_bar["start_sec"])
            self.state.single_delta_cue = "Keep musical flow — ghost fades as you lock"
            self.state.last_message = f"Lock Groove {self.current_bar['label']} · 75% (Ghost 75%)"
        elif stage == "CHAIN":
            step = self.state.chain_steps[min(self.state.chain_step_index, len(self.state.chain_steps) - 1)]
            self.state.speed = float(step["speed"])
            self.state.active_bar_index = int(step["bar_indices"][0])
            self.state.overlay_mode = "unassisted"
            self.state.ghost_opacity = 0.25 if self.state.glance_ghost_enabled else 0.0
            self.state.auto_stop_rewind_allowed = False
            self.state.consecutive_clean_reps = 0
            self.state.required_clean_reps = len(self.state.chain_steps)
            self.state.current_seek_sec = float(self.bars[step["bar_indices"][0]]["start_sec"])
            self.state.single_delta_cue = f"Chain {step['label']} from memory"
            self.state.last_message = f"Chain {step['label']} · {int(self.state.speed * 100)}%"
        elif stage == "SHOOT_100":
            self.state.speed = 1.00
            self.state.overlay_mode = "framing_guide_only"
            self.state.ghost_opacity = 0.0
            self.state.auto_stop_rewind_allowed = False
            self.state.current_seek_sec = float(self.bars[0]["start_sec"])
            self.state.single_delta_cue = "Zero crutch — match crown & floor line"
            self.state.last_message = "Shoot Mode · 100% tempo · framing guide only"

    def set_stage(self, stage: str, auto_start: bool = False) -> DrillEvent:
        self._configure_stage(stage, reset_phase=not auto_start)
        if auto_start:
            self.state.phase = "RUNNING"
        return self._make_event("stage_change", self.state.current_seek_sec, 0.0)

    def start(self) -> DrillEvent:
        start_sec, _ = self.active_window_bounds
        self.state.phase = "RUNNING"
        self.state.current_seek_sec = start_sec
        self._reset_buffers()
        return self._make_event("start", start_sec, 0.0)

    def pause(self) -> None:
        self.state.phase = "IDLE"

    def mark_ready_from_observe(self) -> DrillEvent:
        """1-tap Ready button in Stage 1 Observe -> immediately graduate to Stage 2 Break Down (50%)."""
        if "OBSERVE" not in self.state.completed_stages:
            self.state.completed_stages.append("OBSERVE")
        return self.set_stage("BREAKDOWN_50", auto_start=True)

    def select_bar(self, bar_index: int) -> DrillEvent:
        self.state.active_bar_index = max(0, min(bar_index, len(self.bars) - 1))
        self.state.consecutive_clean_reps = 0
        self.state.current_seek_sec = float(self.current_bar["start_sec"])
        self._reset_buffers()
        return self._make_event("select_bar", self.state.current_seek_sec, 0.0)

    def set_glance_ghost(self, enabled: bool) -> None:
        self.state.glance_ghost_enabled = bool(enabled)
        if self.state.stage == "CHAIN":
            self.state.ghost_opacity = 0.25 if enabled else 0.0

    def _dominant_single_delta(self) -> tuple[str | None, float, str]:
        if not self._limb_err_accum:
            return None, 0.0, "Groove locked"
        worst_limb = None
        worst_avg = -1.0
        for limb, errs in self._limb_err_accum.items():
            avg = sum(errs) / len(errs)
            if avg > worst_avg:
                worst_avg = avg
                worst_limb = limb
        cue = build_calm_single_cue(worst_limb, worst_avg, beat_in_bar=self._worst_beat_in_bar)
        return worst_limb, round(worst_avg, 1), cue

    def _make_event(
        self,
        kind: str,
        seek_sec: float,
        score: float,
        weakest_limb: str | None = None,
    ) -> DrillEvent:
        return DrillEvent(
            kind=kind,
            stage=self.state.stage,
            bar_index=self.state.active_bar_index,
            speed=self.state.speed,
            seek_sec=seek_sec,
            score=round(score, 1),
            message=self.state.last_message,
            ghost_opacity=self.state.ghost_opacity,
            single_delta_cue=self.state.single_delta_cue,
            weakest_limb=weakest_limb,
        )

    def trigger_stage2_rewind(self, current_time_sec: float, avg_score: float) -> DrillEvent:
        """ONLY permitted in Stage 2 (Break Down 50%). Pause 1s with single calm cue, rewind 2 beats."""
        if not self.state.auto_stop_rewind_allowed:
            raise RuntimeError(f"Auto-stop rewind is forbidden in stage {self.state.stage}")
        start_sec, _ = self.active_window_bounds
        rewind_sec = max(start_sec, round(current_time_sec - 2.0 * self.beat_period_sec, 4))
        weak, _, cue = self._dominant_single_delta()

        self.state.phase = "AUTO_PAUSED_REWIND"
        self.state.consecutive_clean_reps = 0
        self.state.rewind_count += 1
        self.state.current_seek_sec = rewind_sec
        self.state.pause_remaining_sec = self.rewind_cue_pause_sec
        self.state.last_bar_score = round(avg_score, 1)
        self.state.last_weakest_limb = weak
        self.state.single_delta_cue = cue
        self.state.last_message = f"{cue} · Rewind 2 beats"
        self._reset_buffers()
        return self._make_event("auto_rewind", rewind_sec, avg_score, weakest_limb=weak)

    def _begin_terminal_self_check(self, avg_score: float, start_sec: float, end_sec: float) -> DrillEvent:
        """Start the 1.5s internal self-evaluation beat before 4s delayed side-by-side self-replay."""
        weak, _, cue = self._dominant_single_delta()
        self.state.phase = "SELF_CHECK_PAUSE"
        self.state.pause_remaining_sec = self.self_check_pause_sec
        self.state.replay_remaining_sec = self.terminal_replay_sec
        self.state.replay_start_sec = max(start_sec, end_sec - self.terminal_replay_sec)
        self.state.replay_end_sec = end_sec
        self.state.last_bar_score = round(avg_score, 1)
        self.state.last_weakest_limb = weak
        self.state.single_delta_cue = cue
        self.state.last_message = "Check how that felt… replay in 1.5s"
        self._reset_buffers()
        return self._make_event("self_check_pause", self.state.replay_start_sec, avg_score, weakest_limb=weak)

    def step(
        self,
        current_time_sec: float,
        frame_score: float = 90.0,
        dt_sec: float = 0.05,
        weakest_limb: str | None = None,
        weakest_error_deg: float = 0.0,
    ) -> DrillEvent | None:
        """Advance curriculum by one frame tick."""
        if self.state.phase in ("IDLE", "COMPLETED"):
            return None

        # Handle Stage 2 1.0s calm correction pause -> resume at rewind_sec
        if self.state.phase == "AUTO_PAUSED_REWIND":
            self.state.pause_remaining_sec = max(0.0, self.state.pause_remaining_sec - dt_sec)
            if self.state.pause_remaining_sec <= 0.0:
                self.state.phase = "RUNNING"
                self.state.last_message = f"Go! {self.current_bar['label']} · 50%"
                return self._make_event("rewind_resume", self.state.current_seek_sec, frame_score)
            return None

        # Handle Stage 3 & 4 1.5s internal self-check pause -> 4s delayed side-by-side terminal replay
        if self.state.phase == "SELF_CHECK_PAUSE":
            self.state.pause_remaining_sec = max(0.0, self.state.pause_remaining_sec - dt_sec)
            if self.state.pause_remaining_sec <= 0.0:
                self.state.phase = "TERMINAL_REPLAY"
                self.state.last_message = f"Replay · {self.state.single_delta_cue}"
                return self._make_event(
                    "terminal_replay_start",
                    self.state.replay_start_sec,
                    self.state.last_bar_score,
                    weakest_limb=self.state.last_weakest_limb,
                )
            return None

        # Handle 4s delayed terminal replay completion -> advance rep / fade / chain / stage
        if self.state.phase == "TERMINAL_REPLAY":
            self.state.replay_remaining_sec = max(0.0, self.state.replay_remaining_sec - dt_sec)
            if self.state.replay_remaining_sec <= 0.0:
                return self._finish_terminal_replay()
            return None

        # RUNNING state
        start_sec, end_sec = self.active_window_bounds
        self._bar_elapsed_sec += dt_sec
        beat_in_bar = max(1, min(8, int((current_time_sec - start_sec) / self.beat_period_sec) + 1))

        # Stage 1: Observe x2 at 100% hands-off
        if self.state.stage == "OBSERVE":
            if current_time_sec >= end_sec - 0.05:
                self.state.observe_count += 1
                if self.state.observe_count >= self.state.observe_target:
                    if "OBSERVE" not in self.state.completed_stages:
                        self.state.completed_stages.append("OBSERVE")
                    self._configure_stage("BREAKDOWN_50", reset_phase=False)
                    self.state.phase = "RUNNING"
                    return self._make_event("stage_graduate", self.state.current_seek_sec, 100.0)
                self.state.current_seek_sec = start_sec
                self.state.last_message = f"Observe {self.state.observe_count + 1}/{self.state.observe_target} · Lock onto hips & shoulders"
                return self._make_event("observe_loop", start_sec, 100.0)
            return None

        # Record frame metrics for active movement stages (2, 3, 4, 5)
        self._bar_scores.append(float(frame_score))
        if weakest_limb and weakest_error_deg > 10.0:
            self._limb_err_accum.setdefault(weakest_limb, []).append(float(weakest_error_deg))
            if frame_score < self.state.threshold:
                self._worst_beat_in_bar = beat_in_bar

        # Stage 2 ONLY: mid-bar Auto-Stop + 2-Beat Rewind on sustained core miss
        if self.state.auto_stop_rewind_allowed and self.state.auto_rewind_enabled and self._bar_elapsed_sec >= 0.4:
            if frame_score < self.state.threshold:
                self._low_score_accum_sec += dt_sec
                if self._low_score_accum_sec >= self.miss_window_sec:
                    n = max(1, int(self.miss_window_sec / max(dt_sec, 0.01)))
                    recent = self._bar_scores[-n:]
                    return self.trigger_stage2_rewind(current_time_sec, sum(recent) / len(recent))
            else:
                self._low_score_accum_sec = max(0.0, self._low_score_accum_sec - dt_sec * 0.6)

        # End of active bar / phrase window
        if current_time_sec >= end_sec - 0.04:
            avg = sum(self._bar_scores) / max(1, len(self._bar_scores))
            self.state.last_bar_score = round(avg, 1)

            if self.state.stage == "BREAKDOWN_50":
                if avg < self.state.threshold and self.state.auto_rewind_enabled:
                    return self.trigger_stage2_rewind(current_time_sec, avg)
                self.state.consecutive_clean_reps += 1
                self._reset_buffers()
                if self.state.consecutive_clean_reps >= self.state.required_clean_reps:
                    if "BREAKDOWN_50" not in self.state.completed_stages:
                        self.state.completed_stages.append("BREAKDOWN_50")
                    self._configure_stage("LOCK_GROOVE_75", reset_phase=False)
                    self.state.phase = "RUNNING"
                    return self._make_event("stage_graduate", self.state.current_seek_sec, avg)
                self.state.current_seek_sec = start_sec
                self.state.last_message = f"Clean {self.state.consecutive_clean_reps}/2 at 50% · One more"
                return self._make_event("clean_rep", start_sec, avg)

            if self.state.stage in ("LOCK_GROOVE_75", "CHAIN"):
                # Never auto-stop mid-bar; enter 1.5s self-check -> 4s delayed side-by-side replay
                return self._begin_terminal_self_check(avg, start_sec, end_sec)

            if self.state.stage == "SHOOT_100":
                weak, _, cue = self._dominant_single_delta()
                self.state.last_weakest_limb = weak
                self.state.single_delta_cue = cue
                self.state.phase = "COMPLETED"
                self.state.last_message = f"Take complete · {avg:.0f}% lock — Keep or Retake"
                self._reset_buffers()
                return self._make_event("shoot_take_complete", start_sec, avg, weakest_limb=weak)

        return None

    def _finish_terminal_replay(self) -> DrillEvent:
        """Advance CHI YouMove ghost fade (Stage 3) or interleaved chain step (Stage 4) after terminal replay."""
        avg = self.state.last_bar_score
        if self.state.stage == "LOCK_GROOVE_75":
            if avg >= self.state.threshold:
                self.state.consecutive_clean_reps += 1
                # CHI YouMove progressive ghost fade: 75% -> 40% -> 15% -> 0%
                self.state.fade_step_index = min(
                    len(FADING_GHOST_SCHEDULE) - 1,
                    self.state.fade_step_index + 1,
                )
                self.state.ghost_opacity = FADING_GHOST_SCHEDULE[self.state.fade_step_index]
            else:
                self.state.consecutive_clean_reps = 0

            graduated = (self.state.consecutive_clean_reps >= 3) or (
                avg >= 85.0 and self.state.consecutive_clean_reps >= 2
            )
            if graduated:
                if "LOCK_GROOVE_75" not in self.state.completed_stages:
                    self.state.completed_stages.append("LOCK_GROOVE_75")
                self.state.chain_step_index = 0
                self._configure_stage("CHAIN", reset_phase=False)
                self.state.phase = "RUNNING"
                return self._make_event("stage_graduate", self.state.current_seek_sec, avg)

            start_sec, _ = self.active_window_bounds
            self.state.phase = "RUNNING"
            self.state.current_seek_sec = start_sec
            ghost_pct = int(round(self.state.ghost_opacity * 100))
            self.state.last_message = (
                f"Lock Groove 75% · {self.state.consecutive_clean_reps}/3 clean · Ghost {ghost_pct}%"
            )
            return self._make_event("fade_step", start_sec, avg)

        # Stage 4: Interleaved Phrase Chaining (A -> B -> A -> C -> A+B+C)
        if avg >= self.state.threshold - 3.0:
            if self.state.chain_step_index + 1 < len(self.state.chain_steps):
                self.state.chain_step_index += 1
                step = self.state.chain_steps[self.state.chain_step_index]
                self.state.speed = float(step["speed"])
                self.state.active_bar_index = int(step["bar_indices"][0])
                start_sec = float(self.bars[step["bar_indices"][0]]["start_sec"])
                self.state.current_seek_sec = start_sec
                self.state.phase = "RUNNING"
                self.state.last_message = f"Chain {step['label']} · {int(self.state.speed * 100)}%"
                return self._make_event("chain_advance", start_sec, avg)

            if "CHAIN" not in self.state.completed_stages:
                self.state.completed_stages.append("CHAIN")
            self._configure_stage("SHOOT_100", reset_phase=False)
            self.state.phase = "IDLE"
            return self._make_event("stage_graduate", self.state.current_seek_sec, avg)

        # Repeat current chain step cleanly
        start_sec, _ = self.active_window_bounds
        self.state.phase = "RUNNING"
        self.state.current_seek_sec = start_sec
        step = self.state.chain_steps[self.state.chain_step_index]
        self.state.last_message = f"Retry Chain {step['label']} · {self.state.single_delta_cue}"
        return self._make_event("chain_retry", start_sec, avg)


# Backwards-compatible alias
MasteryDrillEngine = MotorLearningEngine
