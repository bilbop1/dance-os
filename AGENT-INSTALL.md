# Install DanceOS

Run the steps yourself in the checkout. Return a working address only after the tests and live probes pass.

## Prerequisites

1. Find Python 3.11 or 3.12 and FFmpeg. Check `python --version`, `python3 --version` or `py -0p`. Prefer a compatible installed interpreter or version manager. Repair PATH in the current shell. If a prerequisite is missing, use an authorized trusted package manager. Never change system defaults or run a downloaded shell script.

## Install

2. Create `python -m venv .venv` with that interpreter. Use `.venv/Scripts/python.exe` on Windows or `.venv/bin/python` on Unix for every remaining Python command. Run `python -m pip install -r requirements.txt` and `python -m pip check`. For missing pip run `python -m ensurepip --upgrade`. If a wheel is unavailable, create a separate Python 3.11 environment and retry.
3. Check `ffmpeg -version` and `ffprobe -version`. Use a build with libx264, AAC and libmp3lame. Find existing binaries first, then add their directory to this shell's PATH. Run `python models.py`. It downloads the public full and lite pose models over HTTPS and checks both SHA-256 digests. Retry a failed download once. Stop on a digest mismatch.

## Verify

4. Run `python -m pytest -q`. Require zero failures. Read failures and fix the cause before repeating. Do not enable hardware or import personal files for tests.
5. Run `python -m danceos.server` from the repo root in a managed background process. Hide the window on Windows. Capture output outside the checkout and retain the PID. The OS assigns a free loopback port. If binding fails, wait for the failed process to exit and retry once. Never stop another service.
6. Use the printed address as the argument in `python smoke.py URL`. Require HTTP 200 on the homepage, health endpoint and app script. If startup is slow, retry after one, two and four seconds. Check the logs and working directory if it fails. Stop only your own failed process, correct the cause and repeat tests and probes.

## Recovery

7. Leave the verified service running unless the request was for a temporary check. Report the clickable URL, PID, exact test totals, probe results, untested hardware and stop command for that PID. For a temporary run, stop the server and verify the port closed. Report any unresolved error and failed step without disclosing private details.
