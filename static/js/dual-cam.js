/**
 * DanceOS Real Dual-Webcam Manager & 4-Second Dual-Angle Replay Buffer
 *


 *   - Built-In Laptop Webcam (Integrated / HD Webcam / USB2.0 HD UVC)          -> Side Cam (45° Depth · 720p cap)
 * Gracefully falls back to 1-Cam mode if only one camera is connected, supports 1-tap Swap Cams,

 */

const INTEGRATED_RE =
  /integrated|built[\s-]?in|facetime|internal|laptop|ir\s?camera|hd\s?webcam|usb2\.0\s+hd\s+uvc|usb2\.0\s+uvc|truevision|chicony|realtek|hp\s+wide\s+vision|lenovo\s+easycamera|surface\s+camera/i;

const EXTERNAL_BRAND_RE =
  /usb|external|opal|avermedia|dell\s+ultrasharp|4k|1080p|pro\s+webcam|external/i;

const VIRTUAL_CAM_RE =
  /obs\s+virtual|snap\s+camera|manycam|xsplit|ndi\s+webcam|virtual\s+camera|nvidia\s+broadcast|mmhmm|camtwist/i;

/**
 * Deterministically rank videoinput devices so high-quality external USB webcams
 * are always chosen as Main Cam (Front 1080p) and integrated laptop cameras as Side Cam (45° Depth 720p).
 */
export function rankCameraDevices(devices = []) {
  const inputs = (devices || []).filter((d) => d && d.kind === "videoinput");
  const scored = inputs.map((dev, index) => {
    const label = (dev.label || "").trim();
    const isVirtual = VIRTUAL_CAM_RE.test(label);
    const isIntegrated = !isVirtual && INTEGRATED_RE.test(label);
    const isExternalBrand = !isVirtual && !isIntegrated && EXTERNAL_BRAND_RE.test(label);
    const isGenericExternal = !isVirtual && !isIntegrated && !isExternalBrand && label.length > 0;

    let score = 10;
    let roleHint = "external";
    if (isVirtual) {
      score = -50;
      roleHint = "virtual";
    } else if (isExternalBrand) {
      score = 100;
      roleHint = "external_usb";
    } else if (isGenericExternal) {
      score = 65;
      roleHint = "external_usb";
    } else if (isIntegrated) {
      score = 20;
      roleHint = "integrated";
    } else {
      // Unlabeled (before permission granted): keep stable order
      score = 40 - index;
      roleHint = "unknown";
    }

    return {
      deviceId: dev.deviceId || `cam_${index}`,
      label: label || `Camera ${index + 1}`,
      groupId: dev.groupId || "",
      score,
      roleHint,
      isIntegrated,
      isVirtual,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const physical = scored.filter((c) => !c.isVirtual);
  const pool = physical.length ? physical : scored;

  const main = pool[0] || null;
  const side = pool.length >= 2 ? pool[1] : null;
  return {
    all: pool,
    main,
    side,
    hasDual: Boolean(main && side),
  };
}

/**
 * Lightweight 4-second rolling dual-angle frame buffer for Stage 3 & 4 Delayed Terminal Replay.
 * Captures both Front (Main) and Side (45°) video frames at ~10fps into compact offscreen canvases
 * with zero codec stall and instant 0ms playback in any browser.
 */
export class DualReplayBuffer {
  constructor({ maxSeconds = 4.0, fps = 10 } = {}) {
    this.maxSeconds = maxSeconds;
    this.fps = fps;
    this.maxFrames = Math.max(10, Math.round(maxSeconds * fps));
    this.frames = [];
    this._lastCaptureMs = 0;
  }

  clear() {
    this.frames = [];
    this._lastCaptureMs = 0;
  }

  capture(nowMs, frontVideo, sideVideo = null, tSec = 0) {
    const intervalMs = 1000 / this.fps;
    if (nowMs - this._lastCaptureMs < intervalMs) return;
    if (!frontVideo || frontVideo.readyState < 2 || !frontVideo.videoWidth) return;
    this._lastCaptureMs = nowMs;

    const frontSnap = this._grabFrame(frontVideo, 360);
    const sideSnap = sideVideo && sideVideo.readyState >= 2 && sideVideo.videoWidth ? this._grabFrame(sideVideo, 240) : null;
    if (!frontSnap) return;

    this.frames.push({ tSec, front: frontSnap, side: sideSnap });
    if (this.frames.length > this.maxFrames) {
      this.frames.shift();
    }
  }

  _grabFrame(video, targetW) {
    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 360;
    const scale = Math.min(1, targetW / Math.max(1, vw));
    const cw = Math.max(16, Math.round(vw * scale));
    const ch = Math.max(16, Math.round(vh * scale));
    // Reuse oldest evicted canvas slot to avoid per-frame DOM/GC churn
    let c = null;
    if (this.frames.length >= this.maxFrames && this.frames[0]?.front && targetW === 360) {
      c = this.frames[0].front;
    } else if (this.frames.length >= this.maxFrames && this.frames[0]?.side && targetW === 240) {
      c = this.frames[0].side;
    }
    if (!c) c = document.createElement("canvas");
    if (c.width !== cw || c.height !== ch) {
      c.width = cw;
      c.height = ch;
    }
    const ctx = c.getContext("2d", { alpha: false });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, cw, ch);
    return c;
  }

  get hasDualFrames() {
    return this.frames.some((f) => f.side !== null);
  }

  getFrameAtProgress(progress01) {
    if (!this.frames.length) return null;
    const p = Math.max(0, Math.min(0.999, progress01));
    const idx = Math.floor(p * this.frames.length);
    return this.frames[idx] || this.frames[this.frames.length - 1];
  }
}

export class DualCamManager {
  constructor() {
    this.devices = [];
    this.mainDevice = null;
    this.sideDevice = null;
    this.mainStream = null;
    this.sideStream = null;
    this.swapped = false;
    this.dualEnabled = false;
    this.replayBuffer = new DualReplayBuffer({ maxSeconds: 4.0, fps: 10 });
  }

  get hasDualDevices() {
    return Boolean(this.mainDevice && this.sideDevice);
  }

  get isMainLive() {
    return Boolean(this.mainStream && this.mainStream.getVideoTracks().some((t) => t.readyState === "live"));
  }

  get isSideLive() {
    return Boolean(this.sideStream && this.sideStream.getVideoTracks().some((t) => t.readyState === "live"));
  }

  getStatusSummary() {
    return {
      mainLive: this.isMainLive,
      sideLive: this.isSideLive,
      hasDualDevices: this.hasDualDevices,
      dualEnabled: this.dualEnabled,
      swapped: this.swapped,
      mainLabel: this.mainDevice?.label || "Front Cam",
      sideLabel: this.sideDevice?.label || "Side 45°",
      deviceCount: this.devices.length,
    };
  }

  async discoverDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      this.devices = [];
      this.mainDevice = null;
      this.sideDevice = null;
      return this.getStatusSummary();
    }
    const raw = await navigator.mediaDevices.enumerateDevices();
    const ranked = rankCameraDevices(raw);
    this.devices = ranked.all;
    if (this.swapped && ranked.hasDual) {
      this.mainDevice = ranked.side;
      this.sideDevice = ranked.main;
    } else {
      this.mainDevice = ranked.main;
      this.sideDevice = ranked.side;
    }
    return this.getStatusSummary();
  }

  _stopStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  }

  async _openVideoStream(deviceId, { maxWidth, maxHeight, maxFps }) {
    const exactConstraints = {
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: "user" }),
        width: { ideal: maxWidth, max: maxWidth },
        height: { ideal: maxHeight, max: maxHeight },
        frameRate: { ideal: maxFps, max: maxFps },
      },
      audio: false,
    };
    try {
      return await navigator.mediaDevices.getUserMedia(exactConstraints);
    } catch {
      // Fallback gracefully if a camera rejects strict ideal/max constraints
      return navigator.mediaDevices.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId } } : true,
        audio: false,
      });
    }
  }

  /**
   * Connect Main Cam (External USB preferred, 1080p) and optionally auto-connect Side Cam (720p cap).
   */
  async connect({ enableSecondIfAvailable = true } = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      return { ok: false, reason: "unsupported", ...this.getStatusSummary() };
    }

    // 1. Prime permission & enumerate real labels so external USB webcam wins over integrated cam
    await this.discoverDevices();
    let initialStream = null;
    const labelsHidden = this.devices.length > 0 && this.devices.every((d) => /^Camera \d+$/.test(d.label));
    if (labelsHidden || !this.mainDevice) {
      try {
        initialStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      } catch (err) {
        return { ok: false, reason: err?.name || "denied", ...this.getStatusSummary() };
      }
      await this.discoverDevices();
    }

    // Check if initialStream already belongs to our top-ranked external Main Cam
    const initialTrackId = initialStream?.getVideoTracks()?.[0]?.getSettings?.()?.deviceId;
    if (initialStream && this.mainDevice && initialTrackId === this.mainDevice.deviceId) {
      // Upgrade resolution if needed, or keep clean stream
      this._stopStream(initialStream);
      initialStream = null;
    } else if (initialStream) {
      this._stopStream(initialStream);
      initialStream = null;
    }


    this._stopStream(this.mainStream);
    this.mainStream = null;
    try {
      this.mainStream = await this._openVideoStream(this.mainDevice?.deviceId, {
        maxWidth: 1920,
        maxHeight: 1080,
        maxFps: 60,
      });
    } catch (err) {
      return { ok: false, reason: err?.name || "failed", ...this.getStatusSummary() };
    }


    if (enableSecondIfAvailable && this.hasDualDevices) {
      await this.enableSideCam();
    } else {
      this.disableSideCam();
    }

    return { ok: true, ...this.getStatusSummary() };
  }

  async enableSideCam() {
    if (!this.hasDualDevices) {
      await this.discoverDevices();
    }
    if (!this.sideDevice || !navigator.mediaDevices?.getUserMedia) {
      this.dualEnabled = false;
      return { ok: false, reason: "single_camera", ...this.getStatusSummary() };
    }
    this._stopStream(this.sideStream);
    this.sideStream = null;
    try {

      this.sideStream = await this._openVideoStream(this.sideDevice.deviceId, {
        maxWidth: 1280,
        maxHeight: 720,
        maxFps: 60,
      });
      this.dualEnabled = true;
      return { ok: true, ...this.getStatusSummary() };
    } catch {
      this.dualEnabled = false;
      return { ok: false, reason: "side_open_failed", ...this.getStatusSummary() };
    }
  }

  disableSideCam() {
    this._stopStream(this.sideStream);
    this.sideStream = null;
    this.dualEnabled = false;
    return this.getStatusSummary();
  }

  async swapCameras() {
    if (!this.hasDualDevices) return { ok: false, reason: "single_camera", ...this.getStatusSummary() };
    const wasSideEnabled = this.dualEnabled;
    this.swapped = !this.swapped;
    const prevMain = this.mainDevice;
    this.mainDevice = this.sideDevice;
    this.sideDevice = prevMain;

    // Release both devices cleanly first so Windows DirectShow never hits NotReadableError
    this._stopStream(this.mainStream);
    this._stopStream(this.sideStream);
    this.mainStream = null;
    this.sideStream = null;

    try {
      this.mainStream = await this._openVideoStream(this.mainDevice.deviceId, {
        maxWidth: 1920,
        maxHeight: 1080,
        maxFps: 60,
      });
      if (wasSideEnabled && this.sideDevice) {
        await this.enableSideCam();
      }
      return { ok: true, ...this.getStatusSummary() };
    } catch {
      return { ok: false, reason: "swap_failed", ...this.getStatusSummary() };
    }
  }

  disconnectAll() {
    this._stopStream(this.mainStream);
    this._stopStream(this.sideStream);
    this.mainStream = null;
    this.sideStream = null;
    this.dualEnabled = false;
    this.replayBuffer.clear();
  }
}
