"""FastAPI server for DanceOS — gym trainer, file ingest, live pose/scoring & Shoot Mode export."""

from __future__ import annotations

import base64
import json
import subprocess
import binascii
import tempfile
from pathlib import Path
from typing import Any

import cv2
import mediapipe as mp
import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from local_server import copy_video, local_only, serve
from uuid import uuid4
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision
from pydantic import BaseModel, Field

from danceos.config import (
    DANCES_DIR,
    EXPORTS_DIR,
    MODELS_DIR,
    POSE_MODEL_LITE,
    REFERENCES_DIR,
    STATIC_DIR,
    ensure_dirs,
)
from danceos.exporter import export_shoot_bundle
from danceos.ingest import (
    ingest_video,
    list_dances,
    load_dance,
    register_recorded_take,
    save_dance_manifest,
)
from danceos.scoring import analyze_sagittal_posture, project_ghost_skeleton, score_pose_frame

ensure_dirs()

app = FastAPI(title="DanceOS", version="0.1.0")
local_only(app)

app.mount("/media", StaticFiles(directory=str(DANCES_DIR)), name="media")

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

_live_landmarker: vision.PoseLandmarker | None = None


def _get_live_landmarker() -> vision.PoseLandmarker:
    global _live_landmarker
    if _live_landmarker is None:
        base_opts = mp_python.BaseOptions(
            model_asset_path=str(POSE_MODEL_LITE),
            delegate=mp_python.BaseOptions.Delegate.CPU,
        )
        opts = vision.PoseLandmarkerOptions(
            base_options=base_opts,
            running_mode=vision.RunningMode.IMAGE,
            num_poses=1,
            min_pose_detection_confidence=0.45,
        )
        _live_landmarker = vision.PoseLandmarker.create_from_options(opts)
    return _live_landmarker


class ScoreFrameRequest(BaseModel):
    user_landmarks: list[list[float]]
    ref_landmarks: list[list[float]]
    mirror_ref: bool = True
    timing_offset_ms: float = 0.0
    side_user_landmarks: list[list[float]] | None = None


class DetectPoseRequest(BaseModel):
    image_b64: str = Field(max_length=4 * 1024 * 1024)
    side_image_b64: str | None = Field(None, max_length=4 * 1024 * 1024)
    ref_landmarks: list[list[float]] | None = None


class UpdateTakeRequest(BaseModel):
    rating: int | None = None
    pick: bool | None = None
    outfit_scene: str | None = Field(None, max_length=160)


class ExportBundleRequest(BaseModel):
    scene_label: str = Field("Studio Shoot", max_length=160)
    sync_reference_audio: bool = True


@app.get("/")
def index() -> FileResponse:
    idx_file = STATIC_DIR / "index.html"
    if not idx_file.exists():
        raise HTTPException(status_code=404, detail="UI bundle not built yet")
    return FileResponse(str(idx_file))


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "service": "DanceOS",
        "dances_count": len(list_dances()),
        "cpu_only": True,
        "models_ready": POSE_MODEL_LITE.exists() and (MODELS_DIR / "pose_landmarker_full.task").exists(),
    }


@app.get("/api/dances")
def api_list_dances() -> dict[str, Any]:
    return {"dances": list_dances()}


@app.get("/api/dances/{dance_id}")
def api_get_dance(dance_id: str) -> dict[str, Any]:
    try:
        return load_dance(dance_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


def save_video(file: UploadFile, path: Path) -> None:
    """Write a bounded upload and require a matching container with video."""
    with path.open("xb") as out:
        copy_video(file.file, out)
    with path.open("rb") as source:
        header = source.read(16)
    iso = path.suffix in {".mp4", ".mov"}
    if iso:
        valid = header[4:8] in {b"ftyp", b"moov", b"mdat", b"wide"}
    else:
        valid = header.startswith(bytes.fromhex("1a45dfa3"))
    if not valid:
        raise HTTPException(415, "Unexpected video container")
    try:
        result = subprocess.run([
            "ffprobe", "-v", "error", "-protocol_whitelist", "file",
            "-probesize", "5000000", "-analyzeduration", "5000000",
            "-select_streams", "v:0", "-show_entries", "format=format_name:stream=width,height",
            "-of", "json", str(path),
        ], capture_output=True, timeout=12, check=True)
        probe = json.loads(result.stdout)
        formats = probe["format"]["format_name"].split(",")
        stream = probe["streams"][0]
        if ("mov" if iso else "matroska") not in formats or min(stream["width"], stream["height"]) < 1:
            raise ValueError
    except (subprocess.SubprocessError, ValueError, KeyError, IndexError, TypeError) as exc:
        raise HTTPException(415, "Expected a readable video stream") from exc


@app.post("/api/ingest/upload")
def api_ingest_upload(
    file: UploadFile = File(...),
    title: str = Form(default="", max_length=120),
) -> dict[str, Any]:
    suffix = Path(file.filename or "dance.mp4").suffix or ".mp4"
    if suffix.lower() not in {".mp4", ".mov", ".webm", ".mkv"}:
        raise HTTPException(415, "Choose a video file")
    dst = REFERENCES_DIR / (uuid4().hex + suffix.lower())
    try:
        save_video(file, dst)
        manifest = ingest_video(dst, title=title.strip()[:120] or "Practice video", force=True)
    except Exception:
        dst.unlink(missing_ok=True)
        raise
    return {"ok": True, "dance": manifest}


@app.post("/api/score/frame")
def api_score_frame(req: ScoreFrameRequest) -> dict[str, Any]:
    result = score_pose_frame(
        user_landmarks=req.user_landmarks,
        ref_landmarks=req.ref_landmarks,
        mirror_ref=req.mirror_ref,
        timing_offset_ms=req.timing_offset_ms,
        side_user_landmarks=req.side_user_landmarks,
    )
    ghost = project_ghost_skeleton(
        ref_landmarks=req.ref_landmarks,
        user_landmarks=req.user_landmarks,
        mirror_ref=req.mirror_ref,
    )
    return {"score": result.to_dict(), "ghost_landmarks": ghost}


def _detect_single_b64(raw_b64_str: str) -> list[list[float]] | None:
    raw_b64 = raw_b64_str.split(",", 1)[-1]
    try:
        buf = np.frombuffer(base64.b64decode(raw_b64, validate=True), dtype=np.uint8)
        bgr = cv2.imdecode(buf, cv2.IMREAD_COLOR)
        if bgr is None:
            raise ValueError
    except (ValueError, binascii.Error, cv2.error) as exc:
        raise HTTPException(400, "Invalid image data") from exc
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
    res = _get_live_landmarker().detect(mp_img)
    if not res.pose_landmarks:
        return None
    return [
        [round(float(lm.x), 5), round(float(lm.y), 5), round(float(lm.z), 5), round(float(getattr(lm, "visibility", 1.0)), 4)]
        for lm in res.pose_landmarks[0]
    ]


@app.post("/api/pose/detect")
def api_detect_pose(req: DetectPoseRequest) -> dict[str, Any]:
    """Single or dual-angle live frame pose detector (CPU-only)."""
    lms = _detect_single_b64(req.image_b64)
    side_lms = _detect_single_b64(req.side_image_b64) if req.side_image_b64 is not None else None
    sagittal = analyze_sagittal_posture(side_lms, req.ref_landmarks) if side_lms else None
    return {
        "detected": lms is not None,
        "landmarks": lms,
        "side_detected": side_lms is not None,
        "side_landmarks": side_lms,
        "sagittal": sagittal,
    }


@app.post("/api/dances/{dance_id}/takes")
def api_upload_take(
    dance_id: str,
    file: UploadFile = File(...),
    outfit_scene: str = Form(default="Studio Shoot", max_length=160),
    rating: int = Form(default=4),
) -> dict[str, Any]:
    try:
        load_dance(dance_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    suffix = Path(file.filename or "take.webm").suffix or ".webm"
    if suffix.lower() not in {".webm", ".mp4"}:
        raise HTTPException(415, "Unsupported take")
    with tempfile.TemporaryDirectory() as folder:
        tmp_path = Path(folder) / ("take" + suffix.lower())
        save_video(file, tmp_path)
        take = register_recorded_take(dance_id, tmp_path, outfit_scene, rating)
    return {"ok": True, "take": take}


@app.patch("/api/dances/{dance_id}/takes/{take_id}")
def api_update_take(dance_id: str, take_id: str, req: UpdateTakeRequest) -> dict[str, Any]:
    try:
        manifest = load_dance(dance_id)
    except FileNotFoundError as exc:
        raise HTTPException(404, "Dance not found") from exc
    target = next((t for t in manifest.get("takes", []) if t["take_id"] == take_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="Take not found")
    if req.rating is not None:
        target["rating"] = max(1, min(5, int(req.rating)))
    if req.outfit_scene is not None:
        target["outfit_scene"] = req.outfit_scene.strip() or target["outfit_scene"]
    if req.pick is not None:
        if req.pick:
            for t in manifest["takes"]:
                t["pick"] = t["take_id"] == take_id
        else:
            target["pick"] = False
    save_dance_manifest(manifest)
    return {"ok": True, "take": target}


@app.post("/api/dances/{dance_id}/export")
def api_export_bundle(dance_id: str, req: ExportBundleRequest) -> dict[str, Any]:
    try:
        manifest = load_dance(dance_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    takes = list(manifest.get("takes", []))
    if not takes:
        raise HTTPException(400, "Record and keep a take first")

    bundle = export_shoot_bundle(
        manifest=manifest,
        takes=takes,
        scene_label=req.scene_label,
        export_root=EXPORTS_DIR,
        sync_reference_audio=req.sync_reference_audio,
    )
    return {"ok": True, "export": bundle}


@app.get("/api/exports")
def api_list_exports() -> dict[str, Any]:
    ensure_dirs()
    bundles: list[dict[str, Any]] = []
    for child in sorted(EXPORTS_DIR.iterdir(), reverse=True):
        hf = child / "take_bundle.json"
        if hf.exists():
            data = json.loads(hf.read_text(encoding="utf-8"))
            bundles.append(
                {
                    "bundle_name": child.name,
                    "bundle_dir": child.name,
                    "title": data.get("title", child.name),
                    "scene_label": data.get("scene_label", ""),
                    "exported_at": data.get("exported_at", ""),
                    "take_count": len(data.get("takes", [])),
                    "bpm": data.get("source_reference", {}).get("bpm", 0),
                }
            )
    return {"exports": bundles}


if __name__ == "__main__":
    serve(app)
