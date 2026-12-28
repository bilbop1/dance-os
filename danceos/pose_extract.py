"""CPU-only 33-joint MediaPipe Pose Landmarker extraction, primary-subject tracking & framing geometry."""

from __future__ import annotations

import json
import math
from danceos.audio_beats import run_media
from pathlib import Path
from typing import Any

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

from danceos.config import POSE_MODEL_FULL, POSE_MODEL_LITE

# Standard MediaPipe 33-landmark names (subset of key joints + full index mapping)
LANDMARK_NAMES: tuple[str, ...] = (
    "nose",
    "left_eye_inner",
    "left_eye",
    "left_eye_outer",
    "right_eye_inner",
    "right_eye",
    "right_eye_outer",
    "left_ear",
    "right_ear",
    "mouth_left",
    "mouth_right",
    "left_shoulder",
    "right_shoulder",
    "left_elbow",
    "right_elbow",
    "left_wrist",
    "right_wrist",
    "left_pinky",
    "right_pinky",
    "left_index",
    "right_index",
    "left_thumb",
    "right_thumb",
    "left_hip",
    "right_hip",
    "left_knee",
    "right_knee",
    "left_ankle",
    "right_ankle",
    "left_heel",
    "right_heel",
    "left_foot_index",
    "right_foot_index",
)


def _pose_bbox_and_hip(landmarks: list[Any]) -> tuple[tuple[float, float, float, float], tuple[float, float], float]:
    xs = [lm.x for lm in landmarks]
    ys = [lm.y for lm in landmarks]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    hip_x = 0.5 * (landmarks[23].x + landmarks[24].x)
    hip_y = 0.5 * (landmarks[23].y + landmarks[24].y)
    # Full-body visibility check across shoulders, hips, knees, ankles
    core_idx = (11, 12, 23, 24, 25, 26, 27, 28)
    vis = float(np.mean([getattr(landmarks[i], "visibility", 0.0) for i in core_idx]))
    return (min_x, min_y, max_x, max_y), (hip_x, hip_y), vis


def _select_primary_pose(
    pose_list: list[list[Any]],
    prev_hip: tuple[float, float] | None,
    prev_height: float | None,
) -> tuple[list[Any], tuple[float, float], float, float]:
    """Select the foreground primary dancer while ignoring background passersby."""
    best_score = -1e9
    best_tuple = None
    for lms in pose_list:
        (x0, y0, x1, y1), hip, vis = _pose_bbox_and_hip(lms)
        height = max(0.01, y1 - y0)
        area = max(0.001, (x1 - x0) * height)
        center_bias = 1.0 - min(1.0, abs(hip[0] - 0.5) * 1.8)

        continuity = 0.0
        if prev_hip is not None:
            dist = math.hypot(hip[0] - prev_hip[0], hip[1] - prev_hip[1])
            continuity = max(0.0, 1.0 - dist * 2.5)
        height_match = 0.0
        if prev_height is not None:
            height_match = max(0.0, 1.0 - abs(height - prev_height) * 2.0)

        # Foreground dancer has largest height/area + temporal hip continuity + center framing
        score = (height * 2.4) + (area * 1.4) + (vis * 0.9) + (center_bias * 0.5) + (continuity * 1.6) + (height_match * 0.6)
        if score > best_score:
            best_score = score
            best_tuple = (lms, hip, height, vis)

    assert best_tuple is not None
    return best_tuple


def _smooth_landmarks(frames: list[dict[str, Any]], alpha: float = 0.58) -> None:
    """Light exponential temporal filter on detected 33-joint frames (preserves crisp footwork)."""
    prev: np.ndarray | None = None
    for frame in frames:
        lms = frame.get("landmarks")
        if not lms:
            prev = None
            continue
        arr = np.asarray(lms, dtype=np.float32)  # (33, 4): x, y, z, vis
        if prev is not None:
            smoothed = alpha * arr[:, :3] + (1.0 - alpha) * prev[:, :3]
            arr[:, :3] = smoothed
        prev = arr.copy()
        frame["landmarks"] = [[round(float(v), 5) for v in row] for row in arr.tolist()]


def _compute_framing_geometry(
    frames: list[dict[str, Any]],
    width: int,
    height: int,
) -> dict[str, Any]:
    """Compute reference camera framing geometry & Shoot Mode silhouette from full-body dance frames."""
    full_body_frames = [
        f
        for f in frames
        if f.get("landmarks")
        and f.get("full_body_visible")
        and 0.30 <= f.get("subject_height_ratio", 0.0) <= 0.85
    ]
    sample_frames = full_body_frames if len(full_body_frames) >= 10 else [f for f in frames if f.get("landmarks")]
    if not sample_frames:
        return {
            "width": width,
            "height": height,
            "aspect_ratio": round(width / max(height, 1), 4),
            "orientation": "portrait" if height >= width else "landscape",
            "subject_height_ratio": 0.56,
            "head_top_y": 0.30,
            "shoulder_y": 0.41,
            "hip_y": 0.60,
            "floor_line_y": 0.88,
            "center_x": 0.50,
            "active_dance_start_sec": 0.0,
            "active_dance_end_sec": 0.0,
            "camera_placement_guide": "Stand back until head sits inside the crown arc and shoes touch the floor line.",
            "silhouette_joints": [],
        }

    # Active dance time window (contiguous full-body zone)
    active_times = [f["t"] for f in sample_frames]
    active_start = round(float(min(active_times)), 3)
    active_end = round(float(max(active_times)), 3)

    head_tops, shoulder_ys, hip_ys, floor_ys, center_xs, heights = [], [], [], [], [], []
    all_lms = []
    for f in sample_frames:
        lms = f["landmarks"]
        all_lms.append(lms)
        nose_y = lms[0][1]
        sh_y = 0.5 * (lms[11][1] + lms[12][1])
        hp_y = 0.5 * (lms[23][1] + lms[24][1])
        feet_y = max(lms[27][1], lms[28][1], lms[29][1], lms[30][1], lms[31][1], lms[32][1])
        # Estimate crown of head above nose (~0.42 of shoulder-to-nose vertical gap)
        head_top = max(0.02, nose_y - max(0.03, (sh_y - nose_y) * 0.55))
        head_tops.append(head_top)
        shoulder_ys.append(sh_y)
        hip_ys.append(hp_y)
        floor_ys.append(min(0.98, feet_y + 0.015))
        center_xs.append(0.5 * (lms[23][0] + lms[24][0]))
        heights.append(max(0.1, feet_y - head_top))

    med_head = round(float(np.median(head_tops)), 4)
    med_sh = round(float(np.median(shoulder_ys)), 4)
    med_hip = round(float(np.median(hip_ys)), 4)
    med_floor = round(float(np.median(floor_ys)), 4)
    med_cx = round(float(np.median(center_xs)), 4)
    med_h = round(float(np.median(heights)), 4)

    # Canonical neutral framing skeleton (median pose across active dance frames)
    median_pose = np.median(np.asarray(all_lms, dtype=np.float32), axis=0)
    silhouette_joints = [[round(float(r[0]), 4), round(float(r[1]), 4)] for r in median_pose.tolist()]

    orientation = "portrait" if height >= width else "landscape"
    aspect_label = "9:16 vertical" if height > width else "16:9 horizontal"
    est_feet = round(max(6.0, min(14.0, 5.2 / max(med_h, 0.25))), 1)
    guide = (
        f"{aspect_label} · Place camera ~{est_feet:.0f} ft back at waist height · "
        f"Top of head under orange crown arc · Shoes flush on green floor line"
    )

    return {
        "width": width,
        "height": height,
        "aspect_ratio": round(width / max(height, 1), 4),
        "orientation": orientation,
        "subject_height_ratio": med_h,
        "head_top_y": med_head,
        "head_center_x": round(float(np.median([f["landmarks"][0][0] for f in sample_frames])), 4),
        "shoulder_y": med_sh,
        "hip_y": med_hip,
        "floor_line_y": med_floor,
        "center_x": med_cx,
        "active_dance_start_sec": active_start,
        "active_dance_end_sec": active_end,
        "estimated_distance_ft": est_feet,
        "camera_placement_guide": guide,
        "silhouette_joints": silhouette_joints,
    }


def transcode_web_proxy(video_path: Path, out_mp4: Path, poster_jpg: Path) -> dict[str, Any]:
    """Create a silky short-GOP (keyframe every 10 frames, zero B-frames) CPU H.264/AAC fast-start proxy."""
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist", "file",
        "-i",
        str(video_path),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-tune",
        "fastdecode",
        "-crf",
        "21",
        "-g",
        "10",
        "-keyint_min",
        "10",
        "-sc_threshold",
        "0",
        "-bf",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-vf",
        "scale='min(720,iw)':-2",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        str(out_mp4),
    ]
    run_media(cmd, timeout=900)

    # Extract crisp mid-dance poster frame
    cap = cv2.VideoCapture(str(out_mp4))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
    cap.set(cv2.CAP_PROP_POS_FRAMES, min(total - 1, max(0, int(total * 0.45))))
    ok, frame = cap.read()
    cap.release()
    if ok:
        cv2.imwrite(str(poster_jpg), frame, [int(cv2.IMWRITE_JPEG_QUALITY), 88])

    return {
        "web_video": out_mp4.name,
        "poster": poster_jpg.name if poster_jpg.exists() else "",
    }


def extract_pose_timeline(
    video_path: Path,
    out_dir: Path,
    use_lite: bool = False,
) -> dict[str, Any]:
    """Run CPU-only MediaPipe 33-joint PoseLandmarker across all video frames."""
    model_path = POSE_MODEL_LITE if use_lite else POSE_MODEL_FULL
    if not model_path.exists():
        raise FileNotFoundError("Pose model missing. Run models.py first.")

    base_opts = mp_python.BaseOptions(
        model_asset_path=str(model_path),
        delegate=mp_python.BaseOptions.Delegate.CPU,
    )
    options = vision.PoseLandmarkerOptions(
        base_options=base_opts,
        running_mode=vision.RunningMode.VIDEO,
        num_poses=3,
        min_pose_detection_confidence=0.45,
        min_pose_presence_confidence=0.45,
        min_tracking_confidence=0.45,
    )

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise RuntimeError("Could not open video")

    fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    frames: list[dict[str, Any]] = []
    prev_hip: tuple[float, float] | None = None
    prev_height: float | None = None
    detected_count = 0
    multi_person_frames = 0

    with vision.PoseLandmarker.create_from_options(options) as landmarker:
        frame_idx = 0
        while True:
            ok, bgr = cap.read()
            if not ok:
                break
            timestamp_ms = int(round((frame_idx / fps) * 1000.0))
            t_sec = round(frame_idx / fps, 4)

            # Downscale wide/tall 1080p frames slightly for fast crisp CPU pose inference
            h, w = bgr.shape[:2]
            if max(h, w) > 960:
                scale = 960.0 / max(h, w)
                resized = cv2.resize(bgr, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
            else:
                resized = bgr

            rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
            mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            result = landmarker.detect_for_video(mp_img, timestamp_ms)

            if result.pose_landmarks:
                if len(result.pose_landmarks) > 1:
                    multi_person_frames += 1
                primary, hip, subj_h, vis = _select_primary_pose(result.pose_landmarks, prev_hip, prev_height)
                prev_hip = hip
                prev_height = subj_h
                detected_count += 1

                ankle_vis = min(
                    getattr(primary[27], "visibility", 0.0),
                    getattr(primary[28], "visibility", 0.0),
                )
                shoulder_vis = min(
                    getattr(primary[11], "visibility", 0.0),
                    getattr(primary[12], "visibility", 0.0),
                )
                ankle_in_frame = (0.05 < primary[27].y < 0.98) and (0.05 < primary[28].y < 0.98)
                full_body = bool(ankle_vis > 0.45 and shoulder_vis > 0.6 and ankle_in_frame and subj_h <= 0.85)

                lm_rows = [
                    [
                        round(float(lm.x), 5),
                        round(float(lm.y), 5),
                        round(float(lm.z), 5),
                        round(float(getattr(lm, "visibility", 1.0)), 4),
                    ]
                    for lm in primary
                ]
                frames.append(
                    {
                        "frame": frame_idx,
                        "t": t_sec,
                        "detected": True,
                        "full_body_visible": full_body,
                        "subject_height_ratio": round(float(subj_h), 4),
                        "hip_center": [round(float(hip[0]), 4), round(float(hip[1]), 4)],
                        "visibility": round(float(vis), 4),
                        "landmarks": lm_rows,
                    }
                )
            else:
                frames.append(
                    {
                        "frame": frame_idx,
                        "t": t_sec,
                        "detected": False,
                        "full_body_visible": False,
                        "subject_height_ratio": 0.0,
                        "hip_center": None,
                        "visibility": 0.0,
                        "landmarks": None,
                    }
                )
            frame_idx += 1

    cap.release()
    _smooth_landmarks(frames)
    framing = _compute_framing_geometry(frames, width, height)

    pose_payload = {
        "fps": round(fps, 4),
        "frame_count": len(frames),
        "detected_frames": detected_count,
        "detection_rate": round(detected_count / max(1, len(frames)), 4),
        "multi_person_frames_filtered": multi_person_frames,
        "landmark_names": list(LANDMARK_NAMES),
        "framing": framing,
        "frames": frames,
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    pose_file = out_dir / "pose_timeline.json"
    pose_file.write_text(json.dumps(pose_payload, separators=(",", ":")), encoding="utf-8")
    return pose_payload
