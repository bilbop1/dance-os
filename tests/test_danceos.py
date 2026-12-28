"""Comprehensive unit & integration tests for DanceOS backend & 5-stage motor-learning engine."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from danceos.config import DANCES_DIR, EXPORTS_DIR, FADING_GHOST_SCHEDULE, SPEED_TIERS
from danceos.drill import MotorLearningEngine, build_interleaved_chain
from danceos.exporter import export_shoot_bundle
from danceos.ingest import load_dance
from danceos.scoring import (
    analyze_sagittal_posture,
    compute_cog_and_weight_shift,
    mirror_landmarks,
    project_ghost_skeleton,
    score_pose_frame,
)
from danceos.server import app



def _make_sample_bars():
    return [
        {"index": 0, "label": "Setup", "start_sec": 0.0, "end_sec": 1.8, "count_size": 4, "section": "intro"},
        {"index": 1, "label": "Bar 1", "start_sec": 1.8, "end_sec": 5.2, "count_size": 8, "section": "dance"},
        {"index": 2, "label": "Bar 2", "start_sec": 5.2, "end_sec": 8.6, "count_size": 8, "section": "dance"},
        {"index": 3, "label": "Bar 3", "start_sec": 8.6, "end_sec": 12.0, "count_size": 8, "section": "dance"},
        {"index": 4, "label": "Outro", "start_sec": 12.0, "end_sec": 13.2, "count_size": 4, "section": "outro"},
    ]


def _make_neutral_pose(hip_x: float = 0.5, hip_y: float = 0.6, scale: float = 0.2):
    lms = [[hip_x, hip_y, 0.0, 0.99] for _ in range(33)]
    lms[0] = [hip_x, hip_y - scale * 1.45, 0.0, 0.99]
    lms[11] = [hip_x - scale * 0.45, hip_y - scale * 0.95, 0.0, 0.99]
    lms[12] = [hip_x + scale * 0.45, hip_y - scale * 0.95, 0.0, 0.99]
    lms[13] = [hip_x - scale * 0.65, hip_y - scale * 0.45, 0.0, 0.99]
    lms[14] = [hip_x + scale * 0.65, hip_y - scale * 0.45, 0.0, 0.99]
    lms[15] = [hip_x - scale * 0.72, hip_y + scale * 0.05, 0.0, 0.99]
    lms[16] = [hip_x + scale * 0.72, hip_y + scale * 0.05, 0.0, 0.99]
    lms[23] = [hip_x - scale * 0.3, hip_y, 0.0, 0.99]
    lms[24] = [hip_x + scale * 0.3, hip_y, 0.0, 0.99]
    lms[25] = [hip_x - scale * 0.32, hip_y + scale * 0.85, 0.0, 0.99]
    lms[26] = [hip_x + scale * 0.32, hip_y + scale * 0.85, 0.0, 0.99]
    lms[27] = [hip_x - scale * 0.35, hip_y + scale * 1.65, 0.0, 0.99]
    lms[28] = [hip_x + scale * 0.35, hip_y + scale * 1.65, 0.0, 0.99]
    return lms


def test_scale_invariant_scoring_and_cog_weight_shift():
    ref = _make_neutral_pose(hip_x=0.32, hip_y=0.62, scale=0.14)
    # Taller, centered user mimicking exact mirrored angles should score ~100%
    mirrored_ref = mirror_landmarks(ref)
    user_scaled = project_ghost_skeleton(ref, _make_neutral_pose(hip_x=0.52, hip_y=0.54, scale=0.28), mirror_ref=True)
    res_good = score_pose_frame(user_scaled, ref, mirror_ref=True)
    assert res_good.overall_score >= 98.0
    assert res_good.status == "locked"

    # Perturb right leg & hip significantly -> single calm cue identifies weakest limb
    user_bad = [list(p) for p in mirrored_ref]
    user_bad[26] = [user_bad[24][0] + 0.25, user_bad[24][1] + 0.02, 0.0, 0.99]
    user_bad[28] = [user_bad[24][0] + 0.35, user_bad[24][1] + 0.12, 0.0, 0.99]
    res_bad = score_pose_frame(user_bad, ref, mirror_ref=True, beat_in_bar=2)
    assert res_bad.overall_score < 85.0
    assert res_bad.weakest_limb == "right_leg"
    assert "Beat 2" in res_bad.single_delta_cue

    cog = compute_cog_and_weight_shift(ref)
    assert "cog" in cog and "weight_bias" in cog and cog["direction"] in ("left", "right", "center")


def test_stage1_observe_x2_and_ready_graduation():
    eng = MotorLearningEngine(_make_sample_bars(), beat_period_sec=0.42)
    assert eng.state.stage == "OBSERVE"
    assert eng.state.speed == 1.0
    assert eng.state.overlay_mode == "cog_anchor"
    assert eng.state.auto_stop_rewind_allowed is False

    eng.start()
    # Complete Observe 1 -> loops to Observe 2
    ev1 = eng.step(12.0, frame_score=0.0, dt_sec=0.05)
    assert ev1 is not None and ev1.kind == "observe_loop"
    assert eng.state.observe_count == 1
    # Complete Observe 2 -> auto-graduates to Stage 2 Break Down (50%)
    ev2 = eng.step(12.0, frame_score=0.0, dt_sec=0.05)
    assert ev2 is not None and ev2.kind == "stage_graduate"
    assert eng.state.stage == "BREAKDOWN_50"
    assert eng.state.speed == 0.50
    assert eng.state.auto_stop_rewind_allowed is True


def test_stage2_auto_stop_rewind_and_2x_graduation():
    eng = MotorLearningEngine(_make_sample_bars(), beat_period_sec=0.42, miss_window_sec=0.3, rewind_cue_pause_sec=1.0)
    eng.set_stage("BREAKDOWN_50", auto_start=True)
    assert eng.state.speed == 0.50
    assert eng.state.auto_stop_rewind_allowed is True

    # Grace period 0.4s then sustained low score -> Auto-Stop + 2-beat rewind
    t = 1.85
    ev = None
    for _ in range(18):
        t += 0.05
        ev = eng.step(t, frame_score=58.0, dt_sec=0.05, weakest_limb="pelvis_shift", weakest_error_deg=26.0)
        if ev is not None:
            break
    assert ev is not None and ev.kind == "auto_rewind"
    assert eng.state.phase == "AUTO_PAUSED_REWIND"
    assert eng.state.rewind_count == 1
    assert ev.seek_sec <= t - 0.80 or ev.seek_sec == 1.8  # snapped back 2 beats (clamped to bar start)
    assert "hip" in ev.single_delta_cue.lower()

    # After 1.0s calm pause -> resumes running
    for _ in range(21):
        ev_res = eng.step(ev.seek_sec, frame_score=90.0, dt_sec=0.05)
        if ev_res and ev_res.kind == "rewind_resume":
            break
    assert eng.state.phase == "RUNNING"

    # Two consecutive clean reps at 50% -> graduates to Stage 3 Lock Groove (75%)
    eng.step(3.0, frame_score=92.0, dt_sec=0.05)
    c1 = eng.step(5.18, frame_score=92.0, dt_sec=0.05)
    assert c1 is not None and c1.kind == "clean_rep" and eng.state.consecutive_clean_reps == 1
    eng.step(3.0, frame_score=91.0, dt_sec=0.05)
    c2 = eng.step(5.18, frame_score=91.0, dt_sec=0.05)
    assert c2 is not None and c2.kind == "stage_graduate"
    assert eng.state.stage == "LOCK_GROOVE_75"
    assert eng.state.speed == 0.75


def test_stage3_no_midbar_autostop_fading_ghost_and_delayed_replay():
    eng = MotorLearningEngine(_make_sample_bars(), beat_period_sec=0.42, self_check_pause_sec=1.5, terminal_replay_sec=4.0)
    eng.set_stage("LOCK_GROOVE_75", auto_start=True)
    assert eng.state.auto_stop_rewind_allowed is False
    assert eng.state.ghost_opacity == FADING_GHOST_SCHEDULE[0]  # 0.75

    # Sustained low score mid-bar MUST NOT trigger auto-stop (preserves musical flow!)
    t = 1.9
    for _ in range(20):
        t += 0.05
        ev = eng.step(t, frame_score=55.0, dt_sec=0.05, weakest_limb="pelvis_shift", weakest_error_deg=24.0)
        assert ev is None

    # Finish bar cleanly -> 1.5s SELF_CHECK_PAUSE -> 4.0s TERMINAL_REPLAY -> Ghost fades 75% -> 40%
    eng.set_stage("LOCK_GROOVE_75", auto_start=True)
    eng.step(3.5, frame_score=82.0, dt_sec=0.05)
    ev_sc = eng.step(5.18, frame_score=82.0, dt_sec=0.05)
    assert ev_sc is not None and ev_sc.kind == "self_check_pause"
    assert eng.state.phase == "SELF_CHECK_PAUSE"

    ev_rp = None
    for _ in range(32):
        ev_rp = eng.step(3.5, frame_score=82.0, dt_sec=0.05)
        if ev_rp:
            break
    assert ev_rp is not None and ev_rp.kind == "terminal_replay_start"
    assert eng.state.phase == "TERMINAL_REPLAY"

    ev_done = None
    for _ in range(85):
        ev_done = eng.step(3.5, frame_score=82.0, dt_sec=0.05)
        if ev_done:
            break
    assert ev_done is not None and ev_done.kind == "fade_step"
    assert eng.state.ghost_opacity == FADING_GHOST_SCHEDULE[1]  # 0.40


def test_stage4_interleaved_chain_and_stage5_zero_crutch():
    seq = build_interleaved_chain(3)
    assert [s["label"] for s in seq] == ["A", "B", "A", "C", "A+B+C"]
    assert seq[0]["speed"] == 0.85 and seq[-1]["speed"] == 1.00

    eng = MotorLearningEngine(_make_sample_bars(), beat_period_sec=0.42)
    eng.set_stage("CHAIN", auto_start=True)
    assert eng.state.ghost_opacity == 0.0
    assert eng.state.auto_stop_rewind_allowed is False
    eng.set_glance_ghost(True)
    assert eng.state.ghost_opacity == 0.25

    eng.set_stage("SHOOT_100", auto_start=False)
    assert eng.state.speed == 1.0
    assert eng.state.ghost_opacity == 0.0
    assert eng.state.overlay_mode == "framing_guide_only"


def test_sagittal_posture_analysis_and_dual_pose_endpoint():
    # 1. Athletic dance posture seen from 45-60 deg side cam: upright torso (~8 deg lean) + soft knee bounce (~28 deg)
    side_good = [[0.5, 0.5, 0.0, 0.99] for _ in range(33)]
    side_good[11] = [0.52, 0.30, 0.0, 0.99]  # shoulder
    side_good[23] = [0.49, 0.56, 0.0, 0.99]  # hip
    side_good[25] = [0.55, 0.74, 0.0, 0.99]  # knee slightly forward (athletic bounce)
    side_good[27] = [0.48, 0.92, 0.0, 0.99]  # ankle
    res_good = analyze_sagittal_posture(side_good)
    assert res_good["detected"] is True
    assert res_good["status"] == "locked"
    assert res_good["sagittal_score"] >= 85.0

    # 2. Excessive forward torso lean (~38 deg) -> calm chest-tall cue
    side_lean = [list(p) for p in side_good]
    side_lean[11] = [0.70, 0.36, 0.0, 0.99]
    res_lean = analyze_sagittal_posture(side_lean)
    assert res_lean["torso_lean_deg"] > 28.0
    assert res_lean["sagittal_score"] < 80.0
    assert "chest tall" in res_lean["cue"].lower()
