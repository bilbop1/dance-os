/**
 * Aspect-accurate 2D Canvas Renderer for the 5-Stage Evidence-Based Motor-Learning Studio (V4):
 *  - Stage 1 (Observe):            ONLY pelvis / torso / shoulder CoG anchor + bold gym-distance weight-shift arrow
 *  - Stage 2 (Break Down 50%):   Hip-aligned Pro Ghost + Live Skeleton + bold 10-ft weight-shift arrow
 *  - Stage 3 (Lock Groove 75%):  Progressive CHI YouMove Fading Ghost (75% -> 40% -> 15% -> 0%)
 *  - Stage 4 (Chain):            Zero live skeleton by default (subtle optional 25% glance outline)
 *  - Stage 5 (Shoot 100%):       ZERO skeleton / ZERO crutch — pure Blackmagic Camera optical viewfinder
 *                                (crown arc over actual head, flush floor line, spirit level, REC timer & audio meter)
 */

import { computeCoGAndWeightShift, SKELETON_EDGES } from "./scoring.js";

const STATUS_COLORS = {
  locked: "#10B981",
  drift: "#F59E0B",
  miss: "#EF4444",
};

export function computeMediaRect(canvasW, canvasH, mediaW = 1080, mediaH = 1920) {
  const mw = Math.max(1, mediaW);
  const mh = Math.max(1, mediaH);
  const scale = Math.min(canvasW / mw, canvasH / mh);
  const rw = mw * scale;
  const rh = mh * scale;
  return { x: (canvasW - rw) * 0.5, y: (canvasH - rh) * 0.5, w: rw, h: rh };
}

function drawWeightShiftArrow(ctx, lms, rect, { color = "#FF5A1F" } = {}) {
  const cogData = computeCoGAndWeightShift(lms);
  if (!cogData) return;
  const { x: ox, y: oy, w, h } = rect;
  const pel = [ox + cogData.pelvis[0] * w, oy + cogData.pelvis[1] * h];
  // Consistent anatomical weight-shift direction (right when pelvis >= feet center - 0.06, left when clearly left)
  const rawDir = cogData.weightBias < -0.15 ? -1 : 1;
  // Identical uniform bold length & stroke weight across Observe and Break Down, clamped inside video frame
  const len = Math.max(58, Math.min(86, w * 0.24));
  const ay = pel[1] + 26;
  const margin = 16;
  const x0 = Math.max(ox + margin, Math.min(ox + w - margin, pel[0] - rawDir * 14));
  const x1 = Math.max(ox + margin + 14, Math.min(ox + w - margin - 14, x0 + rawDir * len));

  ctx.save();
  ctx.strokeStyle = "rgba(9, 10, 12, 0.86)";
  ctx.lineWidth = 11;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x0, ay);
  ctx.lineTo(x1, ay);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(x0, ay);
  ctx.lineTo(x1, ay);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x1 + rawDir * 8, ay);
  ctx.lineTo(x1 - rawDir * 14, ay - 12);
  ctx.lineTo(x1 - rawDir * 14, ay + 12);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawCoGAnchor(ctx, lms, rect, { beatFlash = 0 } = {}) {
  const cogData = computeCoGAndWeightShift(lms);
  if (!cogData) return;
  const { x: ox, y: oy, w, h } = rect;
  const ls = [ox + cogData.ls[0] * w, oy + cogData.ls[1] * h];
  const rs = [ox + cogData.rs[0] * w, oy + cogData.rs[1] * h];
  const lh = [ox + cogData.lh[0] * w, oy + cogData.lh[1] * h];
  const rh = [ox + cogData.rh[0] * w, oy + cogData.rh[1] * h];
  const cog = [ox + cogData.cog[0] * w, oy + cogData.cog[1] * h];

  ctx.save();
  ctx.fillStyle = `rgba(255, 90, 31, ${0.16 + beatFlash * 0.1})`;
  ctx.strokeStyle = "rgba(255, 90, 31, 0.94)";
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(ls[0], ls[1]);
  ctx.lineTo(rs[0], rs[1]);
  ctx.lineTo(rh[0], rh[1]);
  ctx.lineTo(lh[0], lh[1]);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.strokeStyle = "#FFFFFF";
  ctx.lineWidth = 3.8;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(lh[0], lh[1]);
  ctx.lineTo(rh[0], rh[1]);
  ctx.stroke();

  const r = 12 + beatFlash * 4;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cog[0], cog[1], r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = "#FF5A1F";
  ctx.beginPath();
  ctx.arc(cog[0], cog[1], 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  drawWeightShiftArrow(ctx, lms, rect, { color: "#FF5A1F" });
}

function drawSkeleton(ctx, lms, rect, { style = "ghost", opacity = 1, limbStates = {}, weakestLimb = null } = {}) {
  if (!lms || lms.length < 29 || opacity <= 0.01) return;
  const { x: ox, y: oy, w, h } = rect;
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const [a, b, group] of SKELETON_EDGES) {
    const pa = lms[a], pb = lms[b];
    if (!pa || !pb || (pa[3] ?? 1) < 0.28 || (pb[3] ?? 1) < 0.28) continue;
    const x1 = ox + pa[0] * w, y1 = oy + pa[1] * h;
    const x2 = ox + pb[0] * w, y2 = oy + pb[1] * h;

    if (style === "ghost") {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.56)";
      ctx.lineWidth = Math.max(2.6, w * 0.011);
      ctx.setLineDash([7, 6]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    } else if (style === "ghost_focus") {
      ctx.strokeStyle = "#FF5A1F";
      ctx.lineWidth = Math.max(3.8, w * 0.014);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    } else {
      const st = limbStates[group]?.status || "locked";
      const isSingleFocus = weakestLimb && group === weakestLimb && st !== "locked";
      const color = isSingleFocus
        ? st === "miss"
          ? STATUS_COLORS.miss
          : STATUS_COLORS.drift
        : group === "torso_groove" || group === "pelvis_shift"
        ? "rgba(244, 244, 240, 0.86)"
        : STATUS_COLORS.locked;

      ctx.setLineDash([]);
      ctx.strokeStyle = "rgba(9, 10, 12, 0.68)";
      ctx.lineWidth = Math.max(5.5, w * 0.017);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      ctx.strokeStyle = color;
      ctx.lineWidth = isSingleFocus ? Math.max(4, w * 0.013) : Math.max(2.8, w * 0.0095);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function renderStageOverlay(
  ctx,
  canvasW,
  canvasH,
  {
    overlayMode = "cog_anchor",
    ghostOpacity = 0,
    ghostLms = null,
    userLms = null,
    scoreResult = null,
    framing = null,
    isRewinding = false,
    isRecording = false,
    beatFlash = 0,
    mirror = true,
    recElapsedSec = 0,
    bpm = 144,
    backdropVideo = null,
    backdropAlpha = 0.94,
  }
) {
  ctx.clearRect(0, 0, canvasW, canvasH);
  const mediaW = framing?.width || 1080;
  const mediaH = framing?.height || 1920;
  const rect = computeMediaRect(canvasW, canvasH, mediaW, mediaH);

  // Single-decoder fast path: blit already-decoded reference video frame onto left stage at 60fps
  // (avoids decoding TWO identical H.264 streams simultaneously and guarantees 0.0ms A/B sync!)
  if (backdropVideo && backdropVideo.readyState >= 2 && backdropAlpha > 0.01) {
    ctx.save();
    ctx.globalAlpha = backdropAlpha;
    if (mirror) {
      ctx.translate(rect.x + rect.w, rect.y);
      ctx.scale(-1, 1);
      ctx.drawImage(backdropVideo, 0, 0, rect.w, rect.h);
    } else {
      ctx.drawImage(backdropVideo, rect.x, rect.y, rect.w, rect.h);
    }
    ctx.restore();
  }

  if (beatFlash > 0.04) {
    ctx.save();
    ctx.fillStyle = `rgba(255, 90, 31, ${beatFlash * 0.82})`;
    ctx.fillRect(rect.x, rect.y, rect.w, 3);
    ctx.restore();
  }

  if (overlayMode === "cog_anchor") {
    if (ghostLms) drawCoGAnchor(ctx, ghostLms, rect, { beatFlash });
    return;
  }

  if (overlayMode === "framing_guide_only") {
    renderShootViewfinder(ctx, rect, { framing, ghostLms, isRecording, mirror, recElapsedSec, bpm, beatFlash });
    return;
  }

  if (overlayMode === "full_ghost_weight") {
    if (ghostLms) {
      drawSkeleton(ctx, ghostLms, rect, { style: isRewinding ? "ghost_focus" : "ghost", opacity: 0.92 });
      drawWeightShiftArrow(ctx, ghostLms, rect, { color: "#FF5A1F" });
    }
    if (userLms && !isRewinding) {
      drawSkeleton(ctx, userLms, rect, {
        style: "user",
        opacity: 0.94,
        limbStates: scoreResult?.limbs || {},
        weakestLimb: scoreResult?.weakest_limb,
      });
    }
    return;
  }

  if (overlayMode === "fading_ghost" || overlayMode === "unassisted") {
    if (ghostLms && ghostOpacity > 0.02) {
      drawSkeleton(ctx, ghostLms, rect, { style: "ghost", opacity: ghostOpacity });
    }
    return;
  }
}

/**
 * Pure Blackmagic Camera Optical Viewfinder — STRICTLY ZERO SKELETON WIREFRAME!
 * Renders: optical safe brackets, spirit-level horizon crosshair, exact crown arc centered over head,
 * flush shoe floor line, REC timecode, and quiet audio level bar.
 */
function renderShootViewfinder(ctx, rect, { framing, ghostLms, isRecording, mirror, recElapsedSec, bpm, beatFlash }) {
  if (!framing) return;
  const { x: ox, y: oy, w, h } = rect;
  ctx.save();

  // Static centered Blackmagic optical framing guide aligned symmetrically under the 0° spirit level
  const cx = ox + w * 0.5;
  const headY = oy + (framing.head_top_y ?? 0.36) * h;
  const floorY = oy + Math.min(0.95, (framing.floor_line_y ?? 0.89) + 0.015) * h;

  // 1. Optical safe-zone corner brackets (bold crimson border during live REC for 11-ft distance clarity)
  const pad = 12;
  const tick = 26;
  if (isRecording) {
    ctx.strokeStyle = "#EF4444";
    ctx.lineWidth = 4;
    ctx.strokeRect(ox + 2, oy + 2, w - 4, h - 4);
  }
  ctx.strokeStyle = isRecording ? "#EF4444" : "rgba(255, 255, 255, 0.84)";
  ctx.lineWidth = 2.4;
  for (const [x, y, dx, dy] of [
    [ox + pad, oy + pad, 1, 1],
    [ox + w - pad, oy + pad, -1, 1],
    [ox + pad, oy + h - pad, 1, -1],
    [ox + w - pad, oy + h - pad, -1, -1],
  ]) {
    ctx.beginPath();
    ctx.moveTo(x, y + dy * tick);
    ctx.lineTo(x, y);
    ctx.lineTo(x + dx * tick, y);
    ctx.stroke();
  }

  // 2. High-legibility 11-ft Blackmagic camera header: bold 24px REC/STBY timer + AUD meter
  const stripY = oy + pad + 4;
  const stripH = 44;
  ctx.fillStyle = isRecording ? "rgba(185, 28, 28, 0.94)" : "rgba(9, 10, 12, 0.88)";
  ctx.fillRect(ox + pad + 16, stripY, w - (pad + 16) * 2, stripH);

  const mins = String(Math.floor(recElapsedSec / 60)).padStart(2, "0");
  const secs = String(Math.floor(recElapsedSec % 60)).padStart(2, "0");
  const tenths = String(Math.floor((recElapsedSec % 1) * 10));
  const tc = `${mins}:${secs}.${tenths}`;

  ctx.fillStyle = isRecording ? "#FFFFFF" : "#10B981";
  ctx.beginPath();
  ctx.arc(ox + pad + 34, stripY + 22, 6.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.font = "800 22px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillStyle = "#FFFFFF";
  ctx.fillText(isRecording ? `REC ${tc}` : `STBY ${tc}`, ox + pad + 48, stripY + 29);

  // Explicitly labeled AUD meter with crisp dark inset pill so bars pop on red REC header
  const meterW = 84;
  const meterX = ox + w - pad - 22 - meterW;
  const meterY = stripY + 15;
  ctx.fillStyle = "rgba(9, 10, 12, 0.72)";
  ctx.fillRect(meterX - 46, stripY + 9, meterW + 52, 26);
  ctx.font = "800 15px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
  ctx.fillText("AUD", meterX - 40, stripY + 27);
  const activeBars = Math.round(5 + beatFlash * 4);
  for (let i = 0; i < 10; i++) {
    ctx.fillStyle = i < activeBars ? (i >= 8 ? "#FF5A1F" : "#10B981") : "rgba(255,255,255,0.22)";
    ctx.fillRect(meterX + i * 8.5, meterY, 6, 14);
  }

  // 3. Distance-legible Blackmagic 0° horizon spirit level bar
  const lvlY = stripY + stripH + 22;
  const lvlMid = ox + w * 0.5;
  ctx.strokeStyle = "#10B981";
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.moveTo(lvlMid - 82, lvlY);
  ctx.lineTo(lvlMid - 24, lvlY);
  ctx.moveTo(lvlMid + 24, lvlY);
  ctx.lineTo(lvlMid + 82, lvlY);
  ctx.stroke();
  ctx.fillStyle = "rgba(9, 10, 12, 0.9)";
  ctx.fillRect(lvlMid - 22, lvlY - 12, 44, 24);
  ctx.fillStyle = "#10B981";
  ctx.font = "800 16px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText("0°", lvlMid - 11, lvlY + 6);

  // 4. Bold centered orange CROWN arc cleanly above head (label lifted cleanly above hairline)
  ctx.strokeStyle = "#FF5A1F";
  ctx.lineWidth = 3.8;
  ctx.beginPath();
  ctx.arc(cx, headY + 34, 40, Math.PI * 1.14, Math.PI * 1.86);
  ctx.stroke();

  // 5. Flush emerald FLOOR LINE cleanly under shoe soles
  const exactSoleY = Math.min(oy + h - 22, floorY - 4);
  ctx.strokeStyle = "#10B981";
  ctx.lineWidth = 3.2;
  ctx.setLineDash([14, 8]);
  ctx.beginPath();
  ctx.moveTo(ox + w * 0.08, exactSoleY);
  ctx.lineTo(ox + w * 0.92, exactSoleY);
  ctx.stroke();
  ctx.setLineDash([]);

  // High-contrast 11-ft tags (lifted clearly off the crown hairline!)
  ctx.font = "800 14px ui-monospace, SFMono-Regular, Menlo, monospace";
  const drawTag = (text, x, y, color) => {
    const tw = ctx.measureText(text).width + 12;
    ctx.fillStyle = "rgba(9, 10, 12, 0.9)";
    ctx.fillRect(x, y - 15, tw, 21);
    ctx.fillStyle = color;
    ctx.fillText(text, x + 6, y);
  };
  drawTag("CROWN", cx - 28, headY - 22, "#FF5A1F");
  drawTag("FLOOR LINE", ox + w * 0.08, exactSoleY - 10, "#10B981");

  ctx.restore();
}

/**
 * Minimalist Side-Cam (45° Depth) sagittal overlay drawn inside the 2nd Cam PiP:
 * shoulder -> hip -> knee -> ankle depth chain + vertical plumb reference line.
 */
export function renderSideDepthOverlay(ctx, w, h, sagittal) {
  ctx.clearRect(0, 0, w, h);
  if (!sagittal || !sagittal.detected || !sagittal.chain) return;

  const [sh, hp, kn, an] = sagittal.chain;
  const col = STATUS_COLORS[sagittal.status] || "#10B981";
  ctx.save();
  // Quiet vertical plumb reference line through ankle
  const ax = an[0] * w;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.moveTo(ax, h * 0.1);
  ctx.lineTo(ax, h * 0.92);
  ctx.stroke();

  // Sagittal kinetic chain (shoulder -> hip -> knee -> ankle)
  ctx.setLineDash([]);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(9, 10, 12, 0.72)";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(sh[0] * w, sh[1] * h);
  ctx.lineTo(hp[0] * w, hp[1] * h);
  ctx.lineTo(kn[0] * w, kn[1] * h);
  ctx.lineTo(an[0] * w, an[1] * h);
  ctx.stroke();

  ctx.strokeStyle = col;
  ctx.lineWidth = 2.6;
  ctx.stroke();

  for (const pt of [sh, hp, kn, an]) {
    ctx.fillStyle = "#090A0C";
    ctx.beginPath();
    ctx.arc(pt[0] * w, pt[1] * h, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(pt[0] * w, pt[1] * h, 2.8, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}
