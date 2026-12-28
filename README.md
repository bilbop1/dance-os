# DanceOS

Import a local MP4, MOV, WebM or MKV with audio. Use footage you have permission to process. The first import builds a short-keyframe H.264 proxy, four pitch-preserving tracks, beat markers and a pose timeline on the CPU. Give it time to finish.

Choose a phrase and practice at half speed. Move through Observe, Break Down, Lock Groove, Chain and Shoot. Use the beat timeline to seek or rewind. Beat detection is an estimate, particularly on quiet tracks. Without a detected pose, playback can progress without a measured match.

Enable the main camera, then add a side view. Both request up to 60 fps. Actual delivery depends on the camera, USB bandwidth and lighting. The proxy preserves source cadence. The short replay buffer samples at 10 fps. Shoot records the main camera. Keep a take before exporting an MP4 bundle with reference audio and a beat map.

Imports stay in `references/`, processed clips and takes in `data/`, and bundles in `exports/`. Keep these folders private. The repository includes no footage or model weights. The model files have their own upstream terms.

## Run locally

Use Python 3.11 or 3.12 and FFmpeg. Follow [the setup steps](AGENT-INSTALL.md) to install the dependencies and run the tests. Launch with `python -m danceos.server` from the activated environment. Open the printed loopback URL. Close the tab and press Ctrl+C in the server terminal to stop.

The app is for one trusted local machine. Anyone using that machine can access the running studio. Keep it off shared networks and avoid publishing your working folder.

The application code uses the MIT license. Dependencies retain their own licenses.

Uploads are limited to 512 MiB per video.
