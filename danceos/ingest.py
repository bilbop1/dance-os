"""Unified DanceOS file ingest pipeline (strictly CPU-only)."""

from __future__ import annotations

import json
import re
import shutil
from tempfile import TemporaryDirectory
from datetime import datetime
from pathlib import Path
from typing import Any

from danceos.audio_beats import analyze_audio_and_build_tracks, probe_media
from danceos.config import DANCES_DIR, REFERENCES_DIR, ensure_dirs
from danceos.pose_extract import extract_pose_timeline, transcode_web_proxy


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9]+", "_", name.strip().lower()).strip("_")
    return slug[:64] or "dance_ref"


def ingest_video(
    video_path: Path,
    title: str | None = None,
    dance_id: str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Decode any dance video into web proxy, pitch-preserved audio (0.50, 0.75, 0.85, 1.00), beats/bars, 33-joint pose & framing."""
    ensure_dirs()
    video_path = Path(video_path).resolve()
    if not video_path.exists():
        raise FileNotFoundError("Video not found")

    slug = dance_id or _slugify(video_path.stem)
    if not re.fullmatch(r"[a-z0-9_]{1,64}", slug):
        raise ValueError("Invalid dance ID")
    out_dir = DANCES_DIR / slug
    manifest_path = out_dir / "manifest.json"
    if manifest_path.exists() and not force:
        return json.loads(manifest_path.read_text(encoding="utf-8"))

    # Build in a sibling directory so a failed import never exposes partial assets.
    with TemporaryDirectory(dir=DANCES_DIR.parent) as scratch:
        pending = Path(scratch) / "pending"
        pending.mkdir()
        manifest = _build_reference(video_path, title, slug, pending)
        if out_dir.exists():
            if not force:
                raise FileExistsError("Reference already exists")
            # Preserve takes and any unrelated files when refreshing a reference.
            for asset in pending.iterdir():
                if asset.is_dir():
                    shutil.copytree(asset, out_dir / asset.name, dirs_exist_ok=True)
                elif asset.name != "manifest.json":
                    asset.replace(out_dir / asset.name)
            if manifest_path.exists():
                manifest["takes"] = load_dance(slug).get("takes", [])
            save_dance_manifest(manifest)
        else:
            pending.rename(out_dir)
        return manifest


def _build_reference(video_path: Path, title: str | None, slug: str, out_dir: Path) -> dict[str, Any]:
    manifest_path = out_dir / "manifest.json"

    # 1. Probe source media
    media = probe_media(video_path)

    # 2. Extract 33-joint CPU pose timeline + primary subject tracking + reference camera framing geometry
    pose_data = extract_pose_timeline(video_path, out_dir, use_lite=False)
    framing = pose_data["framing"]
    active_window = (
        (framing["active_dance_start_sec"], framing["active_dance_end_sec"])
        if framing.get("active_dance_end_sec", 0.0) > framing.get("active_dance_start_sec", 0.0) + 1.0
        else None
    )

    # 3. Extract normalized audio, pitch-preserved 0.50x/0.75x/0.85x/1.00x tracks, BPM, beats & 4/8-count bars
    audio_data = analyze_audio_and_build_tracks(video_path, out_dir, active_window=active_window)

    # 4. Build seekable CPU H.264 web proxy + poster frame
    proxy = transcode_web_proxy(video_path, out_dir / "reference_web.mp4", out_dir / "poster.jpg")

    display_title = title or _humanize_title(video_path.stem)
    manifest: dict[str, Any] = {
        "schema": "danceos.dance.v1",
        "dance_id": slug,
        "title": display_title,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "source_filename": video_path.name,
        "media": media,
        "pose_summary": {
            "fps": pose_data["fps"],
            "frame_count": pose_data["frame_count"],
            "detected_frames": pose_data["detected_frames"],
            "detection_rate": pose_data["detection_rate"],
            "multi_person_frames_filtered": pose_data["multi_person_frames_filtered"],
        },
        "framing": framing,
        "audio": audio_data,
        "assets": {
            "web_video": f"/media/{slug}/{proxy['web_video']}",
            "poster": f"/media/{slug}/{proxy['poster']}" if proxy["poster"] else "",
            "pose_timeline": f"/media/{slug}/pose_timeline.json",
            "audio_1_00x_wav": "audio/track_1_00x.wav",
            "audio_tracks": {
                k: f"/media/{slug}/audio/{v['filename']}" for k, v in audio_data["tracks"].items()
            },
        },
        "takes": [],
    }
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def _humanize_title(stem: str) -> str:
    clean = re.sub(r"_[A-Za-z0-9_-]{8,}$", "", stem)
    clean = clean.replace("_", " ").replace("-", " ").strip()
    if not clean:
        clean = stem
    return clean.title() if clean.islower() else clean


def list_dances() -> list[dict[str, Any]]:
    ensure_dirs()
    out: list[dict[str, Any]] = []
    for child in sorted(DANCES_DIR.iterdir()):
        mp = child / "manifest.json"
        if mp.exists():
            out.append(json.loads(mp.read_text(encoding="utf-8")))
    return out


def load_dance(dance_id: str) -> dict[str, Any]:
    if not re.fullmatch(r"[a-z0-9_]{1,64}", dance_id):
        raise FileNotFoundError("Unknown dance")
    mp = DANCES_DIR / dance_id / "manifest.json"
    if not mp.exists():
        raise FileNotFoundError(f"Dance '{dance_id}' not found")
    return json.loads(mp.read_text(encoding="utf-8"))


def save_dance_manifest(manifest: dict[str, Any]) -> None:
    dance_id = manifest.get("dance_id")
    if not isinstance(dance_id, str) or not re.fullmatch(r"[a-z0-9_]{1,64}", dance_id):
        raise ValueError("Invalid dance ID")
    mp = DANCES_DIR / dance_id / "manifest.json"
    mp.write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def register_recorded_take(
    dance_id: str,
    take_file: Path,
    outfit_scene: str = "Studio Take",
    rating: int = 4,


) -> dict[str, Any]:
    manifest = load_dance(dance_id)
    takes_dir = DANCES_DIR / dance_id / "takes"
    takes_dir.mkdir(parents=True, exist_ok=True)
    idx = len(manifest.get("takes", [])) + 1
    ext = take_file.suffix or ".webm"
    dst = takes_dir / f"take_{idx:02d}{ext}"
    if take_file.resolve() != dst.resolve():
        shutil.copy2(take_file, dst)

    record = {
        "take_id": f"take_{idx:02d}",
        "label": f"Take {idx:02d}",
        "file_path": dst.relative_to(DANCES_DIR / dance_id).as_posix(),
        "url": f"/media/{dance_id}/takes/{dst.name}",
        "outfit_scene": outfit_scene,
        "rating": max(1, min(5, int(rating))),
        "pick": idx == 1,


        "recorded_at": datetime.now().isoformat(timespec="seconds"),
    }
    manifest.setdefault("takes", []).append(record)
    save_dance_manifest(manifest)
    return record
