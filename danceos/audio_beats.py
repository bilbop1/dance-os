"""CPU-only audio extraction, pitch-preserved time-stretching (0.50x/0.75x/0.85x/1.00x), and beat/bar segmentation."""

from __future__ import annotations

import json
import math
import subprocess
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import librosa
import numpy as np
import soundfile as sf

from danceos.config import SPEED_TIERS


@dataclass
class PhraseBar:
    index: int
    label: str
    start_sec: float
    end_sec: float
    start_beat: int
    end_beat: int
    beat_times: list[float]
    count_size: int = 8
    section: str = "dance"  # intro | dance | outro
    energy: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def run_media(cmd: list[str], *, timeout: int) -> bytes:
    try:
        result = subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
            timeout=timeout, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("Media processing timed out") from None
    except (OSError, subprocess.CalledProcessError):
        raise RuntimeError("Could not process media. Check the file and FFmpeg installation.") from None
    return result.stdout


def _run_ffmpeg(cmd: list[str]) -> None:
    run_media(cmd, timeout=600)


def probe_media(video_path: Path) -> dict[str, Any]:
    cmd = [
        "ffprobe",
        "-protocol_whitelist", "file",
        "-v",
        "error",
        "-show_entries",
        "format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels",
        "-of",
        "json",
        str(video_path),
    ]
    raw = json.loads(run_media(cmd, timeout=20))
    video_stream = next((s for s in raw.get("streams", []) if s.get("codec_type") == "video"), {})
    audio_stream = next((s for s in raw.get("streams", []) if s.get("codec_type") == "audio"), {})
    fps_str = video_stream.get("r_frame_rate", "30/1")
    num, den = (int(p) for p in fps_str.split("/")) if "/" in fps_str else (int(float(fps_str)), 1)
    fps = round(num / max(den, 1), 4)
    return {
        "duration_sec": round(float(raw.get("format", {}).get("duration", 0.0)), 4),
        "size_bytes": int(raw.get("format", {}).get("size", 0)),
        "width": int(video_stream.get("width", 0)),
        "height": int(video_stream.get("height", 0)),
        "fps": fps,
        "video_codec": video_stream.get("codec_name", ""),
        "audio_codec": audio_stream.get("codec_name", ""),
        "sample_rate": int(audio_stream.get("sample_rate", 44100)) if audio_stream else 44100,
        "channels": int(audio_stream.get("channels", 2)) if audio_stream else 2,
    }


def extract_base_audio(video_path: Path, out_wav: Path) -> Path:
    """Extract normalized 44.1kHz stereo WAV with -1.5 dBFS headroom (CPU-only)."""
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist", "file",
        "-i",
        str(video_path),
        "-vn",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-af",
        "loudnorm=I=-14:TP=-1.5:LRA=11",
        "-c:a",
        "pcm_s16le",
        str(out_wav),
    ]
    _run_ffmpeg(cmd)
    return out_wav


def _stretch_audio_pitch_preserved(src_wav: Path, out_mp3: Path, speed: float) -> dict[str, Any]:
    """Generate pitch-preserved slowed/normal MP3 via FFmpeg rubberband (fallback: atempo)."""
    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    if abs(speed - 1.0) < 1e-3:
        af = "alimiter=limit=0.89:attack=5:release=50"
    else:
        af = f"rubberband=tempo={speed:.4f}:pitch=1.0:transients=crisp:detector=compound,alimiter=limit=0.89"

    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist", "file",
        "-i",
        str(src_wav),
        "-af",
        af,
        "-ar",
        "44100",
        "-ac",
        "2",
        "-b:a",
        "192k",
        str(out_mp3),
    ]
    try:
        _run_ffmpeg(cmd)
        engine = "rubberband" if abs(speed - 1.0) >= 1e-3 else "passthrough"
    except RuntimeError:
        fallback_af = f"atempo={speed:.4f},alimiter=limit=0.89" if abs(speed - 1.0) >= 1e-3 else "alimiter=limit=0.89"
        cmd_fb = cmd.copy()
        cmd_fb[cmd_fb.index("-af") + 1] = fallback_af
        _run_ffmpeg(cmd_fb)
        engine = "atempo"

    info = probe_media(out_mp3)
    return {
        "speed": speed,
        "filename": out_mp3.name,
        "duration_sec": info["duration_sec"],
        "pitch_preserved": True,
        "engine": engine,
    }


def _normalize_tempo(bpm: float) -> float:
    """Keep detected dance BPM in an intuitive choreography range (85-172 BPM)."""
    if bpm <= 0 or math.isnan(bpm):
        return 120.0
    while bpm < 85.0:
        bpm *= 2.0
    while bpm > 172.0:
        bpm /= 2.0
    return round(float(bpm), 2)


def analyze_audio_and_build_tracks(
    video_path: Path,
    out_dir: Path,
    active_window: tuple[float, float] | None = None,
) -> dict[str, Any]:
    """Extract audio, build 0.50x/0.75x/0.85x/1.00x pitch-preserved tracks, waveform & 4/8-count bars."""
    out_dir.mkdir(parents=True, exist_ok=True)
    audio_dir = out_dir / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)

    base_wav = audio_dir / "track_1_00x.wav"
    extract_base_audio(video_path, base_wav)

    y, sr = librosa.load(str(base_wav), sr=22050, mono=True)
    duration_sec = round(float(len(y) / sr), 4)

    # Check peak dBFS health
    peak_amp = float(np.max(np.abs(y))) if len(y) else 0.0
    peak_dbfs = round(20.0 * math.log10(max(peak_amp, 1e-9)), 2)

    # Beat detection
    onset_env = librosa.onset.onset_strength(y=y, sr=sr)
    tempo_raw, beat_frames = librosa.beat.beat_track(onset_envelope=onset_env, sr=sr, trim=False)
    tempo_val = float(np.asarray(tempo_raw).reshape(-1)[0]) if np.size(tempo_raw) else 120.0
    bpm = _normalize_tempo(tempo_val)
    beat_times_raw = librosa.frames_to_time(beat_frames, sr=sr).tolist()

    # Build clean regular beat grid anchored to detected beats
    beat_period = 60.0 / bpm
    if len(beat_times_raw) >= 4:
        # Find best phase offset matching detected beats
        phases = [t % beat_period for t in beat_times_raw]
        angles = np.array([2 * math.pi * p / beat_period for p in phases])
        mean_angle = math.atan2(float(np.mean(np.sin(angles))), float(np.mean(np.cos(angles))))
        if mean_angle < 0:
            mean_angle += 2 * math.pi
        phase_offset = (mean_angle / (2 * math.pi)) * beat_period
    else:
        phase_offset = 0.0

    # Snap beats cleanly across full duration while preserving detected micro-timing when close
    beats_sec: list[float] = []
    t = phase_offset
    while t < duration_sec - 0.05:
        if t >= 0.0:
            # Blend with nearest detected beat if within 18% of beat period
            nearest = min(beat_times_raw, key=lambda bt: abs(bt - t)) if beat_times_raw else t
            snapped = nearest if abs(nearest - t) <= beat_period * 0.18 else t
            beats_sec.append(round(float(snapped), 4))
        t += beat_period

    if not beats_sec:
        beats_sec = [round(i * beat_period, 4) for i in range(max(4, int(duration_sec / beat_period)))]

    # Build 4-count sub-phrases and 8-count learnable bars
    bars_4: list[dict[str, Any]] = []
    bars_8: list[PhraseBar] = []

    def _window_energy(t0: float, t1: float) -> float:
        i0 = max(0, int(t0 * sr))
        i1 = min(len(y), max(i0 + 1, int(t1 * sr)))
        rms = float(np.sqrt(np.mean(y[i0:i1] ** 2))) if i1 > i0 else 0.0
        return round(min(1.0, rms * 3.2), 3)

    # 4-count groups
    for idx, b_start in enumerate(range(0, len(beats_sec), 4)):
        chunk = beats_sec[b_start : b_start + 4]
        if len(chunk) < 2:
            continue
        start_s = chunk[0]
        end_s = beats_sec[b_start + 4] if (b_start + 4) < len(beats_sec) else duration_sec
        bars_4.append(
            {
                "index": idx,
                "label": f"4-Count {idx + 1}",
                "start_sec": round(start_s, 4),
                "end_sec": round(min(end_s, duration_sec), 4),
                "start_beat": b_start,
                "end_beat": b_start + len(chunk) - 1,
                "beat_times": chunk,
                "energy": _window_energy(start_s, end_s),
            }
        )

    # 8-count learnable bars (aligned to active dance start if known)
    anchor_beat = 0
    if active_window is not None:
        act_start, act_end = active_window
        # Pick the beat closest to active start (slightly before or at start)
        candidates = [i for i, bt in enumerate(beats_sec) if bt >= max(0.0, act_start - beat_period * 0.6)]
        if candidates:
            anchor_beat = candidates[0]

    # Build pre-active intro bar if anchor_beat >= 3
    bar_idx = 0
    if anchor_beat >= 3:
        intro_beats = beats_sec[:anchor_beat]
        bars_8.append(
            PhraseBar(
                index=bar_idx,
                label="Setup",
                start_sec=0.0,
                end_sec=beats_sec[anchor_beat],
                start_beat=0,
                end_beat=anchor_beat - 1,
                beat_times=intro_beats,
                count_size=len(intro_beats),
                section="intro",
                energy=_window_energy(0.0, beats_sec[anchor_beat]),
            )
        )
        bar_idx += 1

    dance_bar_num = 1
    b_cursor = anchor_beat
    while b_cursor < len(beats_sec):
        remaining = len(beats_sec) - b_cursor
        step = 8 if remaining >= 6 else remaining
        if step < 2 and bars_8:
            # Fold tiny trailing beats into previous bar
            bars_8[-1].end_sec = duration_sec
            bars_8[-1].end_beat = len(beats_sec) - 1
            bars_8[-1].beat_times.extend(beats_sec[b_cursor:])
            break
        chunk = beats_sec[b_cursor : b_cursor + step]
        start_s = chunk[0]
        end_s = beats_sec[b_cursor + step] if (b_cursor + step) < len(beats_sec) else duration_sec
        section = "dance"
        if active_window is not None and start_s >= active_window[1] - 0.15:
            section = "outro"
        label = f"Bar {dance_bar_num}" if section == "dance" else "Outro"
        if section == "dance":
            dance_bar_num += 1
        bars_8.append(
            PhraseBar(
                index=bar_idx,
                label=label,
                start_sec=round(start_s, 4),
                end_sec=round(min(end_s, duration_sec), 4),
                start_beat=b_cursor,
                end_beat=b_cursor + len(chunk) - 1,
                beat_times=chunk,
                count_size=len(chunk),
                section=section,
                energy=_window_energy(start_s, end_s),
            )
        )
        bar_idx += 1
        b_cursor += step

    # Waveform peak envelope (200 bins) for crisp timeline visualization
    n_bins = 200
    if len(y) >= n_bins:
        trimmed = y[: (len(y) // n_bins) * n_bins].reshape(n_bins, -1)
        peaks = np.sqrt(np.mean(trimmed**2, axis=1))
        max_p = float(np.max(peaks)) or 1.0
        waveform = [round(float(v / max_p), 3) for v in peaks]
    else:
        waveform = [0.2] * n_bins

    # Render pitch-preserved tracks for every speed tier
    tracks: dict[str, dict[str, Any]] = {}
    for speed in SPEED_TIERS:
        key = f"{speed:.2f}x"
        slug = key.replace(".", "_")
        out_mp3 = audio_dir / f"track_{slug}.mp3"
        tracks[key] = _stretch_audio_pitch_preserved(base_wav, out_mp3, speed)

    return {
        "duration_sec": duration_sec,
        "bpm": bpm,
        "beat_period_sec": round(beat_period, 4),
        "peak_dbfs": peak_dbfs,
        "beats_sec": beats_sec,
        "downbeats_sec": [b.start_sec for b in bars_8],
        "bars_4": bars_4,
        "bars": [b.to_dict() for b in bars_8],
        "waveform": waveform,
        "tracks": tracks,
    }


def write_wav_verify_pitch(wav_path: Path) -> tuple[float, float]:
    """Utility for tests: return (duration_sec, peak_dbfs) of an audio file."""
    data, sr = sf.read(str(wav_path))
    dur = len(data) / sr
    peak = float(np.max(np.abs(data))) if len(data) else 0.0
    dbfs = 20.0 * math.log10(max(peak, 1e-9))
    return dur, dbfs
