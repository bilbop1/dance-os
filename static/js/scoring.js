/**
 * DanceOS Browser Biomechanics Scoring:
 *  - Pelvis/Torso/Shoulder Center-of-Gravity (CoG) & horizontal weight-shift vector
 *  - Scale-, clothing-, and lighting-invariant limb angles
 *  - Single-biggest-delta calm studio cue (zero 15-joint red error spam)
 */

export const SKELETON_EDGES = [
  [11, 12, "torso_groove"],
  [11, 23, "torso_groove"],
  [12, 24, "torso_groove"],
  [23, 24, "pelvis_shift"],
  [11, 13, "left_arm"],
  [13, 15, "left_arm"],
  [12, 14, "right_arm"],
  [14, 16, "right_arm"],
  [23, 25, "left_leg"],
  [25, 27, "left_leg"],
  [27, 31, "left_leg"],
  [24, 26, "right_leg"],
  [26, 28, "right_leg"],
  [28, 32, "right_leg"],
];

export const LIMB_GROUPS = ["pelvis_shift", "torso_groove", "left_arm", "right_arm", "left_leg", "right_leg"];

export const LIMB_LABELS = {
  pelvis_shift: "Hip Weight",
  torso_groove: "Torso Groove",
  left_arm: "Left Arm",
  right_arm: "Right Arm",
  left_leg: "Left Leg",
  right_leg: "Right Leg",
};

const LIMB_SEGMENTS = [
  ["torso", 23, 11, "torso_groove", 1.6],
  ["pelvis_tilt", 23, 24, "pelvis_shift", 1.5],
  ["left_upper_arm", 11, 13, "left_arm", 1.05],
  ["left_forearm", 13, 15, "left_arm", 0.95],
  ["right_upper_arm", 12, 14, "right_arm", 1.05],
  ["right_forearm", 14, 16, "right_arm", 0.95],
  ["left_thigh", 23, 25, "left_leg", 1.25],
  ["left_shin", 25, 27, "left_leg", 1.2],
  ["right_thigh", 24, 26, "right_leg", 1.25],
  ["right_shin", 26, 28, "right_leg", 1.2],
];

const MIRROR_SWAP_PAIRS = [
  [1, 4], [2, 5], [3, 6], [7, 8], [9, 10],
  [11, 12], [13, 14], [15, 16], [17, 18], [19, 20], [21, 22],
  [23, 24], [25, 26], [27, 28], [29, 30], [31, 32],
];

export function mirrorLandmarks(lms) {
  if (!lms) return null;
  const out = lms.map((p) => [1 - p[0], p[1], p[2] || 0, p[3] ?? 1]);
  for (const [a, b] of MIRROR_SWAP_PAIRS) {
    if (a < out.length && b < out.length) {
      const tmp = out[a];
      out[a] = out[b];
      out[b] = tmp;
    }
  }
  return out;
}

export function torsoMetrics(lms) {
  const lh = lms[23], rh = lms[24], ls = lms[11], rs = lms[12];
  const hip = [0.5 * (lh[0] + rh[0]), 0.5 * (lh[1] + rh[1])];
  const sh = [0.5 * (ls[0] + rs[0]), 0.5 * (ls[1] + rs[1])];
  const torsoLen = Math.hypot(sh[0] - hip[0], sh[1] - hip[1]);
  const hipW = Math.hypot(rh[0] - lh[0], rh[1] - lh[1]);
  const shW = Math.hypot(rs[0] - ls[0], rs[1] - ls[1]);
  const scale = Math.max(0.04, 0.72 * torsoLen + 0.28 * Math.max(shW, hipW));
  return { hip, scale };
}

export function computeCoGAndWeightShift(lms, prevLms = null) {
  if (!lms || lms.length < 29) return null;
  const lh = lms[23], rh = lms[24], ls = lms[11], rs = lms[12], la = lms[27], ra = lms[28];
  const pelvis = [0.5 * (lh[0] + rh[0]), 0.5 * (lh[1] + rh[1])];
  const shoulders = [0.5 * (ls[0] + rs[0]), 0.5 * (ls[1] + rs[1])];
  const feetMidX = 0.5 * (la[0] + ra[0]);
  const stanceW = Math.max(0.05, Math.abs(ra[0] - la[0]));
  const cog = [pelvis[0] * 0.62 + shoulders[0] * 0.38, pelvis[1] * 0.62 + shoulders[1] * 0.38];
  const weightBias = Math.max(-1, Math.min(1, (pelvis[0] - feetMidX) / (stanceW * 0.65)));
  let velX = 0;
  if (prevLms && prevLms.length >= 25) {
    const prevPx = 0.5 * (prevLms[23][0] + prevLms[24][0]);
    velX = pelvis[0] - prevPx;
  }
  let direction = "center";
  if (weightBias <= -0.18 || velX < -0.008) direction = "left";
  else if (weightBias >= 0.18 || velX > 0.008) direction = "right";
  return { pelvis, shoulders, cog, weightBias, direction, velX, ls, rs, lh, rh };
}

export function projectGhostSkeleton(refLms, userLms = null, mirrorRef = true) {
  if (!refLms || refLms.length < 29) return null;
  const src = mirrorRef ? mirrorLandmarks(refLms) : refLms;
  if (!userLms || userLms.length < 29) return src.map((p) => [...p]);
  const refM = torsoMetrics(src);
  const userM = torsoMetrics(userLms);
  const ratio = userM.scale / Math.max(refM.scale, 1e-4);
  return src.map((p) => [
    userM.hip[0] + (p[0] - refM.hip[0]) * ratio,
    userM.hip[1] + (p[1] - refM.hip[1]) * ratio,
    (p[2] || 0) * ratio,
    p[3] ?? 1,
  ]);
}

function segmentVector(lms, segName, a, b) {
  if (segName === "torso") {
    const hx = 0.5 * (lms[23][0] + lms[24][0]);
    const hy = 0.5 * (lms[23][1] + lms[24][1]);
    const sx = 0.5 * (lms[11][0] + lms[12][0]);
    const sy = 0.5 * (lms[11][1] + lms[12][1]);
    const vis = Math.min(lms[11][3] ?? 1, lms[12][3] ?? 1, lms[23][3] ?? 1, lms[24][3] ?? 1);
    return [sx - hx, sy - hy, vis];
  }
  const vis = Math.min(lms[a][3] ?? 1, lms[b][3] ?? 1);
  return [lms[b][0] - lms[a][0], lms[b][1] - lms[a][1], vis];
}

function vectorAngleDeg(v1, v2) {
  const n1 = Math.hypot(v1[0], v1[1]);
  const n2 = Math.hypot(v2[0], v2[1]);
  if (n1 < 1e-5 || n2 < 1e-5) return 0;
  const cosT = Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)));
  return (Math.acos(cosT) * 180) / Math.PI;
}

function angleErrorToScore(errDeg) {
  if (errDeg <= 6) return 100;
  const eff = errDeg - 6;
  return Math.round(Math.max(0, Math.min(100, 100 * Math.exp(-Math.pow(eff / 32, 1.35)))) * 10) / 10;
}

function statusFromScore(score) {
  if (score >= 82) return "locked";
  if (score >= 62) return "drift";
  return "miss";
}

export function buildCalmSingleCue(weakestLimb, errDeg, beatInBar = 2) {
  if (!weakestLimb || errDeg < 14) return "Groove locked";
  const b = Math.max(1, Math.min(8, Math.round(beatInBar)));
  const cues = {
    pelvis_shift: `Drop hip weight earlier on Beat ${b}`,
    torso_groove: `Lean torso into the groove on Beat ${b}`,
    left_arm: `Swing left arm cleaner on Beat ${b}`,
    right_arm: `Snap right arm higher on Beat ${b}`,
    left_leg: `Plant left step wider on Beat ${b}`,
    right_leg: `Drive right footwork earlier on Beat ${b}`,
  };
  return cues[weakestLimb] || `Match timing on Beat ${b}`;
}

export function scorePoseFrame(userLms, refLms, { mirrorRef = true, timingOffsetMs = 0, beatInBar = 2 } = {}) {
  if (!userLms || !refLms || userLms.length < 29 || refLms.length < 29) {
    return {
      overall_score: 0,
      pose_score: 0,
      groove_score: 0,
      timing_score: 0,
      status: "miss",
      limbs: Object.fromEntries(
        LIMB_GROUPS.map((g) => [g, { group: g, label: LIMB_LABELS[g], score: 0, angle_error_deg: 0, status: "drift" }])
      ),
      weakest_limb: null,
      weakest_error_deg: 0,
      single_delta_cue: "Step into frame",
      cue_text: "Step into frame",
    };
  }
  const ref = mirrorRef ? mirrorLandmarks(refLms) : refLms;
  const groupErrors = Object.fromEntries(LIMB_GROUPS.map((g) => [g, []]));
  let wSum = 0, wTotal = 0;

  for (const [name, a, b, group, weight] of LIMB_SEGMENTS) {
    const [ux, uy, uVis] = segmentVector(userLms, name, a, b);
    const [rx, ry, rVis] = segmentVector(ref, name, a, b);
    if (uVis < 0.25 || rVis < 0.25) continue;
    const err = vectorAngleDeg([ux, uy], [rx, ry]);
    wSum += angleErrorToScore(err) * weight;
    wTotal += weight;
    if (groupErrors[group]) groupErrors[group].push(err);
  }

  const poseScore = wTotal > 0 ? Math.round((wSum / wTotal) * 10) / 10 : 0;
  const coreErrs = [...groupErrors.pelvis_shift, ...groupErrors.torso_groove];
  const grooveScore = coreErrs.length
    ? angleErrorToScore(coreErrs.reduce((s, v) => s + v, 0) / coreErrs.length)
    : poseScore;
  const absMs = Math.abs(timingOffsetMs);
  const timingScore = absMs <= 80 ? 100 : Math.round(Math.max(35, 100 - (absMs - 80) * 0.22) * 10) / 10;
  const overall = Math.round((poseScore * 0.7 + grooveScore * 0.15 + timingScore * 0.15) * 10) / 10;

  const limbs = {};
  let weakest = null;
  let weakestErr = -1;
  let worstScore = 100;
  for (const grp of LIMB_GROUPS) {
    const errs = groupErrors[grp];
    const meanErr = errs.length ? Math.round((errs.reduce((s, v) => s + v, 0) / errs.length) * 10) / 10 : 0;
    const sc = errs.length ? angleErrorToScore(meanErr) : 100;
    limbs[grp] = { group: grp, label: LIMB_LABELS[grp], score: sc, angle_error_deg: meanErr, status: statusFromScore(sc) };
    if (errs.length) {
      worstScore = Math.min(worstScore, sc);
      if (meanErr > weakestErr) {
        weakestErr = meanErr;
        weakest = grp;
      }
    }
  }
  const finalOverall = worstScore < 60 ? Math.round(Math.min(overall, overall * 0.72 + worstScore * 0.28) * 10) / 10 : overall;

  const cue = buildCalmSingleCue(weakest, Math.max(0, weakestErr), beatInBar);
  return {
    overall_score: finalOverall,
    pose_score: poseScore,
    groove_score: grooveScore,
    timing_score: timingScore,
    status: statusFromScore(finalOverall),
    limbs,
    weakest_limb: weakest,
    weakest_error_deg: Math.max(0, weakestErr),
    single_delta_cue: cue,
    cue_text: cue,
  };
}

/**
 * Lightweight Side-Cam (45°-60°) sagittal depth & posture analysis:
 * forward/back torso lean, knee-bend bounce depth, and hip plane.
 */
export function analyzeSideSagittalPose(sideLms, refLms = null) {
  if (!sideLms || sideLms.length < 29) {
    return {
      detected: false,
      sagittal_score: 0,
      status: "drift",
      torso_lean_deg: 0,
      knee_bend_deg: 0,
      hip_plane_offset: 0,
      cue: "Step into side view",
      chain: null,
    };
  }
  const vis = (i) => sideLms[i]?.[3] ?? 1;
  const lVis = vis(11) + vis(23) + vis(25) + vis(27);
  const rVis = vis(12) + vis(24) + vis(26) + vis(28);
  const [shI, hpI, knI, anI] = lVis >= rVis ? [11, 23, 25, 27] : [12, 24, 26, 28];

  const sh = sideLms[shI], hp = sideLms[hpI], kn = sideLms[knI], an = sideLms[anI];
  const torsoVec = [sh[0] - hp[0], sh[1] - hp[1]];
  const leanDeg = vectorAngleDeg(torsoVec, [0, -1]);
  const kneeBendDeg = vectorAngleDeg([kn[0] - hp[0], kn[1] - hp[1]], [an[0] - kn[0], an[1] - kn[1]]);
  const torsoH = Math.max(0.06, Math.hypot(torsoVec[0], torsoVec[1]));
  const hipOffset = Math.round(((hp[0] - 0.5 * (sh[0] + an[0])) / torsoH) * 1000) / 1000;

  let targetLean = 10;
  if (refLms && refLms.length >= 29) {
    const rzSh = refLms[shI][2] || 0, rySh = refLms[shI][1];
    const rzHp = refLms[hpI][2] || 0, ryHp = refLms[hpI][1];
    targetLean = Math.min(28, vectorAngleDeg([rzSh - rzHp, rySh - ryHp], [0, -1]));
  }
  const leanErr = Math.max(0, Math.abs(leanDeg - targetLean) - 6);
  const kneeErr = kneeBendDeg < 22 ? Math.max(0, 22 - kneeBendDeg - 8) : 0;
  const score = Math.round(Math.max(0, Math.min(100, 100 - leanErr * 2.1 - kneeErr * 1.4)) * 10) / 10;
  const status = statusFromScore(score);

  let cue = "Depth locked";
  if (status !== "locked") {
    if (leanDeg > targetLean + 14) cue = `Keep chest tall · ${Math.round(leanDeg)}° lean`;
    else if (kneeBendDeg < 12) cue = "Bend knees deeper";
    else cue = `Hold hip plane`;
  }

  return {
    detected: true,
    sagittal_score: score,
    status,
    torso_lean_deg: Math.round(leanDeg * 10) / 10,
    knee_bend_deg: Math.round(kneeBendDeg * 10) / 10,
    hip_plane_offset: hipOffset,
    cue,
    chain: [sh, hp, kn, an],
  };
}

export function synthesizePracticePose(refLms, { mirrorRef = true, mode = "locked", t = 0 } = {}) {
  if (!refLms || refLms.length < 29) return null;
  const base = mirrorRef ? mirrorLandmarks(refLms) : refLms.map((p) => [...p]);
  const copy = base.map((p) => [...p]);
  const drift = mode === "locked" ? 0.011 : 0.014;
  for (let i = 11; i < copy.length; i++) {
    copy[i][0] += Math.sin(t * 3.8 + i * 0.9) * drift;
    copy[i][1] += Math.cos(t * 3.2 + i * 0.7) * drift * 0.55;
  }
  if (mode === "miss_hip_leg") {
    // Shift hip weight off-beat & swing right leg out for unmistakable single-cue coaching
    copy[23][1] -= 0.045;
    copy[24][1] += 0.045;
    const hip = copy[24];
    copy[26][0] = hip[0] + 0.13;
    copy[26][1] = hip[1] + 0.06;
    copy[28][0] = hip[0] + 0.2;
    copy[28][1] = hip[1] + 0.14;
  }
  return copy;
}
