"""Build portable shoot bundles."""

from __future__ import annotations

import json
from uuid import uuid4
import shutil
from danceos.audio_beats import run_media
from datetime import datetime
from pathlib import Path
from typing import Any

from danceos.config import DANCES_DIR, EXPORTS_DIR


def _transcode_take_mp4(src_path: Path, dst_mp4: Path, sync_audio_wav: Path | None = None) -> Path:
    """CPU-only fast-start H.264/AAC MP4 transcode for take bundles."""
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-i", str(src_path)]
    if sync_audio_wav and sync_audio_wav.exists():
        cmd += ["-protocol_whitelist", "file", "-i", str(sync_audio_wav), "-map", "0:v:0", "-map", "1:a:0", "-shortest"]
    cmd += [
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        str(dst_mp4),
    ]
    run_media(cmd, timeout=900)
    return dst_mp4


def export_shoot_bundle(
    manifest: dict[str, Any],
    takes: list[dict[str, Any]],
    scene_label: str = "Studio Shoot",
    export_root: Path | None = None,
    sync_reference_audio: bool = True,
) -> dict[str, Any]:
    """
    Export a take bundle containing:
      - Transcoded H.264 take videos (take_01.mp4, ...)
      - beat_map.json (beat map)
      - take_bundle.json (take bundle + caption overlay slots aligned to 8-count bars)
      - README_HANDOFF.md
    """
    root = export_root or EXPORTS_DIR
    dance_id = manifest["dance_id"]
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    bundle_dir = root / f"{dance_id}_{stamp}_{uuid4().hex}"
    takes_dir = bundle_dir / "takes"
    takes_dir.mkdir(parents=True, exist_ok=True)

    ref_audio_path = DANCES_DIR / dance_id / Path(manifest.get("assets", {}).get("audio_1_00x_wav", ""))
    exported_takes: list[dict[str, Any]] = []

    for idx, take in enumerate(takes, start=1):
        src = DANCES_DIR / dance_id / take["file_path"]
        out_name = f"take_{idx:02d}.mp4"
        out_path = takes_dir / out_name
        if src.exists():
            _transcode_take_mp4(
                src,
                out_path,
                sync_audio_wav=ref_audio_path if sync_reference_audio else None,
            )
        exported_takes.append(
            {
                "take_number": idx,
                "label": take.get("label", f"Take {idx:02d}"),
                "file": f"takes/{out_name}",

                "rating": int(take.get("rating", 4)),
                "pick": bool(take.get("pick", idx == 1)),
                "outfit_scene": take.get("outfit_scene", scene_label),


                "recorded_at": take.get("recorded_at", datetime.now().isoformat(timespec="seconds")),
            }
        )

    audio_meta = manifest["audio"]
    framing = manifest["framing"]
    bars = audio_meta["bars"]

    # 1. Beat timing beat map
    beat_map = {
        "schema": "audio.sync.beat_map.v1",
        "dance_id": dance_id,
        "title": manifest["title"],
        "bpm": audio_meta["bpm"],
        "beat_period_sec": audio_meta["beat_period_sec"],
        "duration_sec": audio_meta["duration_sec"],
        "beats_sec": audio_meta["beats_sec"],
        "downbeats_sec": audio_meta["downbeats_sec"],
        "bars_4": audio_meta["bars_4"],
        "bars_8": bars,
        "recommended_cut_points_sec": [b["start_sec"] for b in bars if b.get("section") == "dance"],
    }
    beat_map_path = bundle_dir / "beat_map.json"
    beat_map_path.write_text(json.dumps(beat_map, indent=2), encoding="utf-8")

    # 2. take bundle modular handoff manifest (with caption-text overlay slots aligned to bars)
    dance_bars = [b for b in bars if b.get("section") == "dance"] or bars
    caption_slots = [
        {
            "slot": i + 1,
            "bar_label": b["label"],
            "start_sec": b["start_sec"],
            "end_sec": b["end_sec"],
            "safe_y_top_pct": max(8, int(framing.get("head_top_y", 0.30) * 100) - 18),
            "suggested_role": "hook_line" if i == 0 else ("payoff_line" if i == len(dance_bars) - 1 else "beat_caption"),
            "text": "",
        }
        for i, b in enumerate(dance_bars)
    ]

    handoff = {
        "schema": "danceos.take_bundle.v1",
        "exported_at": datetime.now().isoformat(timespec="seconds"),
        "dance_id": dance_id,
        "title": manifest["title"],
        "scene_label": scene_label,
        "bundle_dir": bundle_dir.name,
        "targets": {
            "take_bundle": "ready",
            "beat_map": "ready",
            "caption_overlay_ready": True,
        },
        "source_reference": {
            "filename": manifest.get("source_filename", ""),
            "bpm": audio_meta["bpm"],
            "duration_sec": audio_meta["duration_sec"],
            "framing_geometry": {
                "aspect_ratio": framing.get("aspect_ratio"),
                "orientation": framing.get("orientation"),
                "subject_height_ratio": framing.get("subject_height_ratio"),
                "floor_line_y": framing.get("floor_line_y"),
                "center_x": framing.get("center_x"),
            },
        },
        "beat_map_file": "beat_map.json",
        "takes": exported_takes,
        "best_take": next((t for t in exported_takes if t["pick"]), exported_takes[0] if exported_takes else None),
        "caption_overlay_slots": caption_slots,
    }
    handoff_path = bundle_dir / "take_bundle.json"
    handoff_path.write_text(json.dumps(handoff, indent=2), encoding="utf-8")

    # 3. Human-readable take sheet
    lines = [
        f"# DanceOS Shoot Handoff — {manifest['title']}",
        f"- **Exported:** {handoff['exported_at']}",
        f"- **Scene:** {scene_label}",
        f"- **Tempo:** {audio_meta['bpm']} BPM ({len(audio_meta['beats_sec'])} beats · {len(dance_bars)} learnable bars)",
        f"- **Framing Guide:** {framing.get('camera_placement_guide', '')}",
        "",
        "## Takes",
    ]
    for t in exported_takes:
        star = "★" * t["rating"] + "☆" * (5 - t["rating"])
        pick_tag = " **[PICK]**" if t["pick"] else ""
        lines.append(
            f"- **{t['label']}**{pick_tag} — {star} · {t['outfit_scene']} · "
            f"(`{t['file']}`)"
        )
    lines.append("")
    lines.append("## Bundle files")
    lines.append("- **Take bundle:** Load `take_bundle.json` for rated takes + safe-zone caption overlay slots.")
    lines.append("- **Beat timing:** Load `beat_map.json` for exact beat/bar scene-switch cut points.")
    readme_path = bundle_dir / "README_HANDOFF.md"
    readme_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    return {
        "bundle_dir": bundle_dir.name,
        "bundle_name": bundle_dir.name,
        "handoff_path": handoff_path.name,
        "beat_map_path": beat_map_path.name,
        "readme_path": readme_path.name,
        "take_count": len(exported_takes),
        "handoff": handoff,
    }
