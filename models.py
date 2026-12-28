"""Fetch the two public MediaPipe CPU model files and check their hashes."""
import os
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen

DIGESTS = {
    "full": "5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1",
    "lite": "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a",
}


def setup():
    root = Path(os.getenv("POSE_MODELS", Path(__file__).resolve().parent / "models"))
    root.mkdir(parents=True, exist_ok=True)
    for variant, digest in DIGESTS.items():
        name = "pose_landmarker_" + variant
        path = root / (name + ".task")
        if path.exists() and sha256(path.read_bytes()).hexdigest() == digest:
            continue
        base = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/"
        with urlopen(f"{base}{name}/float16/1/{name}.task", timeout=60) as response:
            payload = response.read(128 * 1024 * 1024)
        if sha256(payload).hexdigest() != digest:
            raise ValueError("Unexpected model digest for " + variant)
        path.write_bytes(payload)
    print("Both CPU models verified")


if __name__ == "__main__":
    setup()
