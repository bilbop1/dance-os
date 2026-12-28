"""Scale-, clothing-, and lighting-invariant biomechanics scoring:
pelvis/torso CoG weight-shift, limb vector angles, hip-aligned Ghost projection, and single-delta coaching.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Any

# Primary kinetic segments with pelvis/torso groove weighted prominently
LIMB_SEGMENTS: dict[str, tuple[int, int, str, float]] = {
    "torso": (23, 11, "torso_groove", 1.60),       # mid-hip -> mid-shoulder
    "pelvis_tilt": (23, 24, "pelvis_shift", 1.50), # left hip -> right hip tilt & weight transfer
    "left_upper_arm": (11, 13, "left_arm", 1.05),
    "left_forearm": (13, 15, "left_arm", 0.95),
    "right_upper_arm": (12, 14, "right_arm", 1.05),
    "right_forearm": (14, 16, "right_arm", 0.95),
    "left_thigh": (23, 25, "left_leg", 1.25),
    "left_shin": (25, 27, "left_leg", 1.20),
    "right_thigh": (24, 26, "right_leg", 1.25),
    "right_shin": (26, 28, "right_leg", 1.20),
}

LIMB_GROUPS: tuple[str, ...] = ("pelvis_shift", "torso_groove", "left_arm", "right_arm", "left_leg", "right_leg")
LIMB_LABELS: dict[str, str] = {
    "pelvis_shift": "Hip Weight",
    "torso_groove": "Torso Groove",
    "left_arm": "Left Arm",
    "right_arm": "Right Arm",
    "left_leg": "Left Leg",
    "right_leg": "Right Leg",
}

MIRROR_SWAP_PAIRS: tuple[tuple[int, int], ...] = (
    (1, 4), (2, 5), (3, 6), (7, 8), (9, 10),
    (11, 12), (13, 14), (15, 16), (17, 18), (19, 20), (21, 22),
    (23, 24), (25, 26), (27, 28), (29, 30), (31, 32),
)


@dataclass
class LimbScore:
    group: str
    label: str
    score: float
    angle_error_deg: float
    status: str  # locked | drift | miss

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class FrameScoreResult:
    overall_score: float
    pose_score: float
    groove_score: float
    timing_score: float
    depth_score: float | None
    status: str  # locked | drift | miss
    limbs: dict[str, dict[str, Any]]
    weakest_limb: str | None
    weakest_error_deg: float
    single_delta_cue: str
    cue_text: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _lm_xy(lm: list[float] | tuple[float, ...]) -> tuple[float, float]:
    return float(lm[0]), float(lm[1])


def _lm_vis(lm: list[float] | tuple[float, ...]) -> float:
    return float(lm[3]) if len(lm) >= 4 else 1.0


def mirror_landmarks(landmarks: list[list[float]]) -> list[list[float]]:
    """Mirror pose horizontally (gym mirror) with anatomically swapped left/right indices."""
    out = [[round(1.0 - float(lm[0]), 5), float(lm[1]), float(lm[2]) if len(lm) > 2 else 0.0, _lm_vis(lm)] for lm in landmarks]
    for a, b in MIRROR_SWAP_PAIRS:
        if a < len(out) and b < len(out):
            out[a], out[b] = out[b], out[a]
    return out


def _torso_metrics(landmarks: list[list[float]]) -> tuple[tuple[float, float], float]:
    lh_x, lh_y = _lm_xy(landmarks[23])
    rh_x, rh_y = _lm_xy(landmarks[24])
    ls_x, ls_y = _lm_xy(landmarks[11])
    rs_x, rs_y = _lm_xy(landmarks[12])
    hip = (0.5 * (lh_x + rh_x), 0.5 * (lh_y + rh_y))
    sh = (0.5 * (ls_x + rs_x), 0.5 * (ls_y + rs_y))
    torso_len = math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    hip_w = math.hypot(rh_x - lh_x, rh_y - lh_y)
    sh_w = math.hypot(rs_x - ls_x, rs_y - ls_y)
    scale = max(0.04, 0.72 * torso_len + 0.28 * max(sh_w, hip_w))
    return hip, scale


def compute_cog_and_weight_shift(
    landmarks: list[list[float]],
    prev_landmarks: list[list[float]] | None = None,
) -> dict[str, Any]:
    """Compute pelvis/torso/shoulder Center-of-Gravity anchor and horizontal weight-shift vector."""
    lh = _lm_xy(landmarks[23])
    rh = _lm_xy(landmarks[24])
    ls = _lm_xy(landmarks[11])
    rs = _lm_xy(landmarks[12])
    la = _lm_xy(landmarks[27])
    ra = _lm_xy(landmarks[28])

    pelvis = (0.5 * (lh[0] + rh[0]), 0.5 * (lh[1] + rh[1]))
    shoulders = (0.5 * (ls[0] + rs[0]), 0.5 * (ls[1] + rs[1]))
    feet_mid_x = 0.5 * (la[0] + ra[0])
    stance_w = max(0.05, abs(ra[0] - la[0]))

    # CoG sits ~38% up from pelvis toward shoulder center
    cog = (pelvis[0] * 0.62 + shoulders[0] * 0.38, pelvis[1] * 0.62 + shoulders[1] * 0.38)
    # Weight bias relative to base of support (-1 = full left foot, +1 = full right foot)
    weight_bias = max(-1.0, min(1.0, (pelvis[0] - feet_mid_x) / (stance_w * 0.65)))

    vel_x = 0.0
    if prev_landmarks is not None and len(prev_landmarks) >= 25:
        prev_px = 0.5 * (float(prev_landmarks[23][0]) + float(prev_landmarks[24][0]))
        vel_x = pelvis[0] - prev_px

    direction = "center"
    if weight_bias <= -0.18 or vel_x < -0.008:
        direction = "left"
    elif weight_bias >= 0.18 or vel_x > 0.008:
        direction = "right"

    return {
        "pelvis": [round(pelvis[0], 4), round(pelvis[1], 4)],
        "shoulders": [round(shoulders[0], 4), round(shoulders[1], 4)],
        "cog": [round(cog[0], 4), round(cog[1], 4)],
        "weight_bias": round(weight_bias, 3),
        "direction": direction,
        "velocity_x": round(vel_x, 4),
    }


def project_ghost_skeleton(
    ref_landmarks: list[list[float]],
    user_landmarks: list[list[float]] | None = None,
    mirror_ref: bool = True,
    target_hip: tuple[float, float] = (0.5, 0.56),
    target_scale: float = 0.22,
) -> list[list[float]]:
    """Scale-normalize and hip-align the Pro Reference Ghost Skeleton directly onto the dancer."""
    src = mirror_landmarks(ref_landmarks) if mirror_ref else ref_landmarks
    ref_hip, ref_scale = _torso_metrics(src)
    if user_landmarks is not None and len(user_landmarks) >= 29:
        u_hip, u_scale = _torso_metrics(user_landmarks)
    else:
        u_hip, u_scale = target_hip, target_scale

    ratio = u_scale / max(ref_scale, 1e-4)
    projected: list[list[float]] = []
    for lm in src:
        x = u_hip[0] + (float(lm[0]) - ref_hip[0]) * ratio
        y = u_hip[1] + (float(lm[1]) - ref_hip[1]) * ratio
        z = (float(lm[2]) if len(lm) > 2 else 0.0) * ratio
        vis = _lm_vis(lm)
        projected.append([round(x, 5), round(y, 5), round(z, 5), round(vis, 4)])
    return projected


def _segment_vector(landmarks: list[list[float]], seg_name: str, a_idx: int, b_idx: int) -> tuple[float, float, float]:
    if seg_name == "torso":
        hip_x = 0.5 * (landmarks[23][0] + landmarks[24][0])
        hip_y = 0.5 * (landmarks[23][1] + landmarks[24][1])
        sh_x = 0.5 * (landmarks[11][0] + landmarks[12][0])
        sh_y = 0.5 * (landmarks[11][1] + landmarks[12][1])
        vis = min(_lm_vis(landmarks[11]), _lm_vis(landmarks[12]), _lm_vis(landmarks[23]), _lm_vis(landmarks[24]))
        return sh_x - hip_x, sh_y - hip_y, vis
    ax, ay = _lm_xy(landmarks[a_idx])
    bx, by = _lm_xy(landmarks[b_idx])
    vis = min(_lm_vis(landmarks[a_idx]), _lm_vis(landmarks[b_idx]))
    return bx - ax, by - ay, vis


def _vector_angle_deg(v1: tuple[float, float], v2: tuple[float, float]) -> float:
    n1 = math.hypot(v1[0], v1[1])
    n2 = math.hypot(v2[0], v2[1])
    if n1 < 1e-5 or n2 < 1e-5:
        return 0.0
    cos_t = max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)))
    return math.degrees(math.acos(cos_t))


def _angle_error_to_score(err_deg: float) -> float:
    if err_deg <= 6.0:
        return 100.0
    effective = err_deg - 6.0
    score = 100.0 * math.exp(-((effective / 32.0) ** 1.35))
    return round(max(0.0, min(100.0, score)), 1)


def _status_from_score(score: float) -> str:
    if score >= 82.0:
        return "locked"
    if score >= 62.0:
        return "drift"
    return "miss"


def build_calm_single_cue(weakest_limb: str | None, err_deg: float, beat_in_bar: int = 2) -> str:
    """Return ONE calm, studio-grade physical coaching cue (never 15-joint red error spam)."""
    if not weakest_limb or err_deg < 14.0:
        return "Groove locked"
    beat = max(1, min(8, int(beat_in_bar)))
    cue_map = {
        "pelvis_shift": f"Drop hip weight earlier on Beat {beat}",
        "torso_groove": f"Lean torso into the groove on Beat {beat}",
        "left_arm": f"Swing left arm cleaner on Beat {beat}",
        "right_arm": f"Snap right arm higher on Beat {beat}",
        "left_leg": f"Plant left step wider on Beat {beat}",
        "right_leg": f"Drive right footwork earlier on Beat {beat}",
    }
    return cue_map.get(weakest_limb, f"Match {LIMB_LABELS.get(weakest_limb, 'timing')} on Beat {beat}")


def score_pose_frame(
    user_landmarks: list[list[float]],
    ref_landmarks: list[list[float]],
    mirror_ref: bool = True,
    timing_offset_ms: float = 0.0,
    side_user_landmarks: list[list[float]] | None = None,
    beat_in_bar: int = 2,
) -> FrameScoreResult:
    """Compare live user pose against reference pose using scale/lighting-invariant limb & groove angles."""
    ref = mirror_landmarks(ref_landmarks) if mirror_ref else ref_landmarks

    group_errors: dict[str, list[float]] = {g: [] for g in LIMB_GROUPS}
    weighted_score_sum = 0.0
    weight_total = 0.0

    for seg_name, (a_idx, b_idx, group, weight) in LIMB_SEGMENTS.items():
        ux, uy, u_vis = _segment_vector(user_landmarks, seg_name, a_idx, b_idx)
        rx, ry, r_vis = _segment_vector(ref, seg_name, a_idx, b_idx)
        if u_vis < 0.25 or r_vis < 0.25:
            continue
        err = _vector_angle_deg((ux, uy), (rx, ry))
        seg_score = _angle_error_to_score(err)
        weighted_score_sum += seg_score * weight
        weight_total += weight
        if group in group_errors:
            group_errors[group].append(err)

    pose_score = round(weighted_score_sum / weight_total, 1) if weight_total > 0 else 0.0

    # Dedicated center-of-gravity groove score (pelvis weight transfer + torso lean)
    core_errs = group_errors["pelvis_shift"] + group_errors["torso_groove"]
    groove_score = _angle_error_to_score(sum(core_errs) / len(core_errs)) if core_errs else pose_score

    abs_ms = abs(timing_offset_ms)
    if abs_ms <= 80.0:
        timing_score = 100.0
    else:
        timing_score = round(max(35.0, 100.0 - ((abs_ms - 80.0) * 0.22)), 1)

    depth_score: float | None = None
    if side_user_landmarks is not None and len(side_user_landmarks) >= 29:
        depth_errs = []
        for a_idx, b_idx in ((11, 13), (13, 15), (23, 25), (25, 27), (24, 26), (26, 28)):
            sx = float(side_user_landmarks[b_idx][0]) - float(side_user_landmarks[a_idx][0])
            sy = float(side_user_landmarks[b_idx][1]) - float(side_user_landmarks[a_idx][1])
            rz = float(ref[b_idx][2]) - float(ref[a_idx][2])
            ry = float(ref[b_idx][1]) - float(ref[a_idx][1])
            depth_errs.append(_vector_angle_deg((sx, sy), (rz, ry)))
        depth_score = _angle_error_to_score(sum(depth_errs) / max(1, len(depth_errs)))

    if depth_score is not None:
        overall = round(pose_score * 0.55 + groove_score * 0.15 + depth_score * 0.15 + timing_score * 0.15, 1)
    else:
        overall = round(pose_score * 0.70 + groove_score * 0.15 + timing_score * 0.15, 1)

    limbs_out: dict[str, dict[str, Any]] = {}
    weakest_limb: str | None = None
    weakest_err = -1.0
    worst_limb_score = 100.0
    for grp in LIMB_GROUPS:
        errs = group_errors[grp]
        mean_err = round(sum(errs) / len(errs), 1) if errs else 0.0
        sc = _angle_error_to_score(mean_err) if errs else 100.0
        st = _status_from_score(sc)
        limbs_out[grp] = LimbScore(
            group=grp,
            label=LIMB_LABELS[grp],
            score=sc,
            angle_error_deg=mean_err,
            status=st,
        ).to_dict()
        if errs:
            worst_limb_score = min(worst_limb_score, sc)
            if mean_err > weakest_err:
                weakest_err = mean_err
                weakest_limb = grp

    # Prevent a single blown move (e.g. 60+ deg leg/hip miss) from hiding behind standing segments
    if worst_limb_score < 60.0:
        overall = round(min(overall, overall * 0.72 + worst_limb_score * 0.28), 1)

    status = _status_from_score(overall)
    single_cue = build_calm_single_cue(weakest_limb, max(0.0, weakest_err), beat_in_bar=beat_in_bar)

    return FrameScoreResult(
        overall_score=overall,
        pose_score=pose_score,
        groove_score=groove_score,
        timing_score=timing_score,
        depth_score=depth_score,
        status=status,
        limbs=limbs_out,
        weakest_limb=weakest_limb,
        weakest_error_deg=round(max(0.0, weakest_err), 1),
        single_delta_cue=single_cue,
        cue_text=single_cue,
    )


def analyze_sagittal_posture(
    side_landmarks: list[list[float]],
    ref_landmarks: list[list[float]] | None = None,
) -> dict[str, Any]:
    """
    Lightweight side-angle (45°-60°) sagittal depth check:
      - Forward/back torso lean (degrees from vertical)
      - Knee-bend depth (hip-knee-ankle flexion angle)
      - Hip pop / plane shift relative to shoulder-ankle vertical line
    """
    if not side_landmarks or len(side_landmarks) < 29:
        return {
            "detected": False,
            "sagittal_score": 0.0,
            "status": "drift",
            "torso_lean_deg": 0.0,
            "knee_bend_deg": 0.0,
            "hip_plane_offset": 0.0,
            "cue": "Step into side view",
        }

    # Pick whichever anatomical side is more visible to the side camera (left=11,23,25,27 vs right=12,24,26,28)
    l_vis = sum(_lm_vis(side_landmarks[i]) for i in (11, 23, 25, 27))
    r_vis = sum(_lm_vis(side_landmarks[i]) for i in (12, 24, 26, 28))
    sh_i, hp_i, kn_i, an_i = (11, 23, 25, 27) if l_vis >= r_vis else (12, 24, 26, 28)

    sh = _lm_xy(side_landmarks[sh_i])
    hp = _lm_xy(side_landmarks[hp_i])
    kn = _lm_xy(side_landmarks[kn_i])
    an = _lm_xy(side_landmarks[an_i])

    # 1. Torso forward/back lean relative to vertical up (0, -1)
    torso_vec = (sh[0] - hp[0], sh[1] - hp[1])
    lean_deg = _vector_angle_deg(torso_vec, (0.0, -1.0))

    # 2. Knee flexion depth (angle between thigh hp->kn and shin kn->an; 0 = straight leg, 35-65 = athletic bounce)
    thigh_v = (kn[0] - hp[0], kn[1] - hp[1])
    shin_v = (an[0] - kn[0], an[1] - kn[1])
    knee_bend_deg = _vector_angle_deg(thigh_v, shin_v)

    # 3. Hip horizontal pop offset from shoulder-ankle line
    torso_h = max(0.06, math.hypot(torso_vec[0], torso_vec[1]))
    hip_offset = round((hp[0] - 0.5 * (sh[0] + an[0])) / torso_h, 3)

    # Compare against reference sagittal depth if available, else athletic dance posture envelope
    target_lean = 10.0
    target_knee = 24.0
    if ref_landmarks is not None and len(ref_landmarks) >= 29:
        rz_sh = float(ref_landmarks[sh_i][2])
        ry_sh = float(ref_landmarks[sh_i][1])
        rz_hp = float(ref_landmarks[hp_i][2])
        ry_hp = float(ref_landmarks[hp_i][1])
        target_lean = min(28.0, _vector_angle_deg((rz_sh - rz_hp, ry_sh - ry_hp), (0.0, -1.0)))

    lean_err = max(0.0, abs(lean_deg - target_lean) - 6.0)
    knee_err = max(0.0, (target_knee - knee_bend_deg) - 8.0) if knee_bend_deg < target_knee else 0.0
    sagittal_score = round(max(0.0, min(100.0, 100.0 - lean_err * 2.1 - knee_err * 1.4)), 1)
    status = _status_from_score(sagittal_score)

    if status == "locked":
        cue = "Depth locked"
    elif lean_deg > target_lean + 14.0:
        cue = f"Keep chest tall · {int(round(lean_deg))}° lean"
    elif knee_bend_deg < 12.0:
        cue = "Soften knees for bounce"
    else:
        cue = f"Hold hip plane · {int(round(sagittal_score))}%"

    return {
        "detected": True,
        "sagittal_score": sagittal_score,
        "status": status,
        "torso_lean_deg": round(lean_deg, 1),
        "knee_bend_deg": round(knee_bend_deg, 1),
        "hip_plane_offset": hip_offset,
        "cue": cue,
    }


def score_with_temporal_window(
    user_landmarks: list[list[float]],
    pose_frames: list[dict[str, Any]],
    current_time_sec: float,
    window_sec: float = 0.12,
    mirror_ref: bool = True,
    side_user_landmarks: list[list[float]] | None = None,
) -> FrameScoreResult:
    candidates = [
        f for f in pose_frames if f.get("landmarks") and abs(float(f["t"]) - current_time_sec) <= window_sec
    ]
    if not candidates:
        valid = [f for f in pose_frames if f.get("landmarks")]
        if not valid:
            return FrameScoreResult(0.0, 0.0, 0.0, 0.0, None, "miss", {}, None, 0.0, "Step into frame", "Step into frame")
        candidates = [min(valid, key=lambda f: abs(float(f["t"]) - current_time_sec))]

    best: FrameScoreResult | None = None
    for cand in candidates:
        offset_ms = (current_time_sec - float(cand["t"])) * 1000.0
        res = score_pose_frame(
            user_landmarks=user_landmarks,
            ref_landmarks=cand["landmarks"],
            mirror_ref=mirror_ref,
            timing_offset_ms=offset_ms,
            side_user_landmarks=side_user_landmarks,
        )
        if best is None or res.overall_score > best.overall_score:
            best = res

    assert best is not None
    return best
