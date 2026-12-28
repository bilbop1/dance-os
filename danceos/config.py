"""Central paths and runtime configuration for DanceOS (strictly CPU-only on the host)."""

from __future__ import annotations

import os
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
REFERENCES_DIR = ROOT_DIR / "references"
MODELS_DIR = Path(os.getenv("POSE_MODELS", ROOT_DIR / "models"))
DATA_DIR = ROOT_DIR / "data"
DANCES_DIR = DATA_DIR / "dances"
EXPORTS_DIR = ROOT_DIR / "exports"
STATIC_DIR = ROOT_DIR / "static"

POSE_MODEL_FULL = MODELS_DIR / "pose_landmarker_full.task"
POSE_MODEL_LITE = MODELS_DIR / "pose_landmarker_lite.task"

# Evidence-based 5-stage motor-learning tempo tiers:
#   50% (Stage 2 Break Down), 75% (Stage 3 Lock Groove),
#   85% (Stage 4 Interleaved Chain entry), 100% (Stage 1 Observe / Stage 4 Final / Stage 5 Shoot)
SPEED_TIERS: tuple[float, ...] = (0.50, 0.75, 0.85, 1.00)
FADING_GHOST_SCHEDULE: tuple[float, ...] = (0.75, 0.40, 0.15, 0.00)

DEFAULT_DRILL_THRESHOLD = 78.0



def ensure_dirs() -> None:
    for path in (REFERENCES_DIR, MODELS_DIR, DATA_DIR, DANCES_DIR, EXPORTS_DIR, STATIC_DIR):
        path.mkdir(parents=True, exist_ok=True)
