/**
 * The pure math of photo grouping, free of database and DOM imports so a worker can run it:
 * flat pose arrays, the pairwise fit error (mirrors numpy's evaluation order, see grouping.ts),
 * the view penalty, and the distance rows.
 */
import { JOINT_FIT_WEIGHTS } from "./fit_weights";

export const JOINTS = Object.keys(JOINT_FIT_WEIGHTS);
export const NJ = JOINTS.length; // 13
export const UPPER_BODY_POINTS = ["left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist"];
const UPPER_BODY_IDX = UPPER_BODY_POINTS.map((n) => JOINTS.indexOf(n));
const SHOULDER_IDX = ["left_shoulder", "right_shoulder"].map((n) => JOINTS.indexOf(n));
const GROUPING_WEIGHTS: Record<string, number> = { ...JOINT_FIT_WEIGHTS, left_hip: 0.2, right_hip: 0.2 };
const WEIGHTS = Float64Array.from(JOINTS.map((n) => GROUPING_WEIGHTS[n]));
export const FAR = 1.0;
export const FACE_PENALTY = 0.4;
export const FACING_WEIGHT = 0.6;


/** Photos' joints in flat typed arrays: pts[(i * NJ + k) * 2 + c], vis[i * NJ + k]. */
export interface PoseSet {
  ids: number[];
  pts: Float64Array;
  vis: Uint8Array;
  torso: Float64Array;
  face: Uint8Array;
  facing: Float64Array;
}

// ----------------------------------------------------------------------------- fit errors

export const DEG2RAD = Math.PI / 180.0;

// scratch (no allocation per pair)
const wS = new Float64Array(NJ);
const sc0 = new Float64Array(NJ);
const sc1 = new Float64Array(NJ);
const dc0 = new Float64Array(NJ);
const dc1 = new Float64Array(NJ);
const tmp = new Float64Array(NJ);

/** numpy pairwise sum of 13 values: 8 partial sums combined as a tree, then the rest in order. */
function pw13(a: Float64Array): number {
  let res = a[0] + a[1] + (a[2] + a[3]) + (a[4] + a[5] + (a[6] + a[7]));
  res += a[8];
  res += a[9];
  res += a[10];
  res += a[11];
  res += a[12];
  return res;
}

/**
 * Upper-body-weighted fit error of photo `si` of `src` onto every photo of `dst` (in dst's
 * upper-body scale units), written to out[0..dst.n).
 */
export function fitErrorsInto(src: PoseSet, si: number, dst: PoseSet, clampDeg: number, out: Float64Array): void {
  const n = dst.ids.length;
  const sp = src.pts;
  const sv = src.vis;
  const dp = dst.pts;
  const dv = dst.vis;
  const so = si * NJ;
  const lim = clampDeg * DEG2RAD;
  for (let j = 0; j < n; j++) {
    const dO = j * NJ;
    let ub = 0;
    let sh = 0;
    for (let k = 0; k < NJ; k++) {
      const m = sv[so + k] & dv[dO + k];
      wS[k] = WEIGHTS[k] * m;
    }
    for (const k of UPPER_BODY_IDX) ub += sv[so + k] & dv[dO + k];
    for (const k of SHOULDER_IDX) sh += sv[so + k] & dv[dO + k];
    const total = pw13(wS);
    const torso = dst.torso[j];
    const ok = ub >= 3 && sh >= 1 && total > 0 && Number.isFinite(torso) && torso > 1e-6;
    const safe = total > 0 ? total : 1.0;
    // weighted means: sequential sums (numpy reduces the middle axis of (n, 13, 2) in order)
    let smx = 0, smy = 0, dmx = 0, dmy = 0;
    for (let k = 0; k < NJ; k++) {
      const w = wS[k];
      smx += w * sp[(so + k) * 2];
      smy += w * sp[(so + k) * 2 + 1];
      dmx += w * dp[(dO + k) * 2];
      dmy += w * dp[(dO + k) * 2 + 1];
    }
    smx /= safe;
    smy /= safe;
    dmx /= safe;
    dmy /= safe;
    for (let k = 0; k < NJ; k++) {
      sc0[k] = sp[(so + k) * 2] - smx;
      sc1[k] = sp[(so + k) * 2 + 1] - smy;
      dc0[k] = dp[(dO + k) * 2] - dmx;
      dc1[k] = dp[(dO + k) * 2 + 1] - dmy;
    }
    for (let k = 0; k < NJ; k++) tmp[k] = wS[k] * (sc0[k] * dc0[k] + sc1[k] * dc1[k]);
    const a = pw13(tmp);
    for (let k = 0; k < NJ; k++) tmp[k] = wS[k] * (sc0[k] * dc1[k] - sc1[k] * dc0[k]);
    const b = pw13(tmp);
    for (let k = 0; k < NJ; k++) tmp[k] = wS[k] * (sc0[k] * sc0[k] + sc1[k] * sc1[k]);
    const variance = pw13(tmp);
    let theta = Math.atan2(b, a);
    if (theta < -lim) theta = -lim;
    else if (theta > lim) theta = lim;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    for (let k = 0; k < NJ; k++) {
      const rx = c * sc0[k] - s * sc1[k];
      const ry = s * sc0[k] + c * sc1[k];
      tmp[k] = wS[k] * (rx * dc0[k] + ry * dc1[k]);
    }
    const scale = pw13(tmp) / (variance > 1e-9 ? variance : 1.0);
    for (let k = 0; k < NJ; k++) {
      const rx = c * sc0[k] - s * sc1[k];
      const ry = s * sc0[k] + c * sc1[k];
      const dx = scale * rx - dc0[k];
      const dy = scale * ry - dc1[k];
      tmp[k] = wS[k] * (dx * dx + dy * dy);
    }
    const err = Math.sqrt(pw13(tmp) / safe) / (ok ? torso : 1.0);
    out[j] = ok ? (err < FAR || Number.isNaN(err) ? err : FAR) : FAR;
  }
}

// pair kernel scratch
const kW = new Float64Array(NJ);
const kX0 = new Float64Array(NJ); // photo i, centred
const kX1 = new Float64Array(NJ);
const kY0 = new Float64Array(NJ); // photo j, centred
const kY1 = new Float64Array(NJ);
const kA = new Float64Array(NJ);
const kB = new Float64Array(NJ);
const kV1 = new Float64Array(NJ);
const kV2 = new Float64Array(NJ);
const kR0 = new Float64Array(NJ); // i rotated onto j
const kR1 = new Float64Array(NJ);
const kQ0 = new Float64Array(NJ); // j rotated onto i
const kQ1 = new Float64Array(NJ);
const kN1 = new Float64Array(NJ);
const kN2 = new Float64Array(NJ);

/**
 * Both fit errors of the pair (i, j) in one pass: out2[0] = error of i onto j (what
 * fitErrorsInto(ps, i, ps) writes at j), out2[1] = error of j onto i. The two directions share the
 * mask, weights, weighted means, centred coordinates, the cross sum a and the clamped rotation:
 * swapping the roles negates the cross sum b term by term (exact in IEEE), so theta and sin flip
 * sign while cos stays. Results are bit-identical to calling fitErrorsInto twice (verified by
 * scripts/bench/align-group.mjs and the vitest parity test) at roughly half the cost.
 */
export function pairErrors(ps: PoseSet, i: number, j: number, clampDeg: number, out2: Float64Array): void {
  const pts = ps.pts;
  const vis = ps.vis;
  const io = i * NJ;
  const jo = j * NJ;
  let ub = 0;
  let sh = 0;
  for (let k = 0; k < NJ; k++) kW[k] = WEIGHTS[k] * (vis[io + k] & vis[jo + k]);
  for (const k of UPPER_BODY_IDX) ub += vis[io + k] & vis[jo + k];
  for (const k of SHOULDER_IDX) sh += vis[io + k] & vis[jo + k];
  const total = pw13(kW);
  const safe = total > 0 ? total : 1.0;
  const lim = clampDeg * DEG2RAD;
  let smx = 0, smy = 0, dmx = 0, dmy = 0;
  for (let k = 0; k < NJ; k++) {
    const w = kW[k];
    smx += w * pts[(io + k) * 2];
    smy += w * pts[(io + k) * 2 + 1];
    dmx += w * pts[(jo + k) * 2];
    dmy += w * pts[(jo + k) * 2 + 1];
  }
  smx /= safe;
  smy /= safe;
  dmx /= safe;
  dmy /= safe;
  for (let k = 0; k < NJ; k++) {
    const x0 = pts[(io + k) * 2] - smx;
    const x1 = pts[(io + k) * 2 + 1] - smy;
    const y0 = pts[(jo + k) * 2] - dmx;
    const y1 = pts[(jo + k) * 2 + 1] - dmy;
    kX0[k] = x0;
    kX1[k] = x1;
    kY0[k] = y0;
    kY1[k] = y1;
    const w = kW[k];
    kA[k] = w * (x0 * y0 + x1 * y1);
    kB[k] = w * (x0 * y1 - x1 * y0);
    kV1[k] = w * (x0 * x0 + x1 * x1);
    kV2[k] = w * (y0 * y0 + y1 * y1);
  }
  const a = pw13(kA);
  const b = pw13(kB);
  const var1 = pw13(kV1);
  const var2 = pw13(kV2);
  let theta = Math.atan2(b, a);
  if (theta < -lim) theta = -lim;
  else if (theta > lim) theta = lim;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const sn = -s; // the reverse direction rotates by -theta
  for (let k = 0; k < NJ; k++) {
    const w = kW[k];
    const x0 = kX0[k], x1 = kX1[k], y0 = kY0[k], y1 = kY1[k];
    const rx = c * x0 - s * x1;
    const ry = s * x0 + c * x1;
    kR0[k] = rx;
    kR1[k] = ry;
    kN1[k] = w * (rx * y0 + ry * y1);
    const qx = c * y0 - sn * y1;
    const qy = sn * y0 + c * y1;
    kQ0[k] = qx;
    kQ1[k] = qy;
    kN2[k] = w * (qx * x0 + qy * x1);
  }
  const scale1 = pw13(kN1) / (var1 > 1e-9 ? var1 : 1.0);
  const scale2 = pw13(kN2) / (var2 > 1e-9 ? var2 : 1.0);
  for (let k = 0; k < NJ; k++) {
    const w = kW[k];
    const dx1 = scale1 * kR0[k] - kY0[k];
    const dy1 = scale1 * kR1[k] - kY1[k];
    kA[k] = w * (dx1 * dx1 + dy1 * dy1);
    const dx2 = scale2 * kQ0[k] - kX0[k];
    const dy2 = scale2 * kQ1[k] - kX1[k];
    kB[k] = w * (dx2 * dx2 + dy2 * dy2);
  }
  const s1 = pw13(kA);
  const s2 = pw13(kB);
  const t1 = ps.torso[j];
  const t2 = ps.torso[i];
  const base = ub >= 3 && sh >= 1 && total > 0;
  const ok1 = base && Number.isFinite(t1) && t1 > 1e-6;
  const ok2 = base && Number.isFinite(t2) && t2 > 1e-6;
  const err1 = Math.sqrt(s1 / safe) / (ok1 ? t1 : 1.0);
  const err2 = Math.sqrt(s2 / safe) / (ok2 ? t2 : 1.0);
  out2[0] = ok1 ? (err1 < FAR || Number.isNaN(err1) ? err1 : FAR) : FAR;
  out2[1] = ok2 ? (err2 < FAR || Number.isNaN(err2) ? err2 : FAR) : FAR;
}

/** Per-photo centred coordinates for pairs where both photos show all 13 joints (the common case). */
export interface FullCache {
  full: Uint8Array; // 1 when every joint is visible
  cx: Float64Array; // centred coords, (i * NJ + k) * 2 + c
  vr: Float64Array; // weighted variance sum of the centred coords
}
const W_ALL = Float64Array.from(WEIGHTS);
const TOTAL_ALL = pw13(W_ALL);

export function buildFullCache(ps: PoseSet): FullCache {
  const n = ps.ids.length;
  const full = new Uint8Array(n);
  const cx = new Float64Array(n * NJ * 2);
  const vr = new Float64Array(n);
  const t = new Float64Array(NJ);
  for (let i = 0; i < n; i++) {
    let all = 1;
    for (let k = 0; k < NJ; k++) all &= ps.vis[i * NJ + k];
    full[i] = all;
    if (!all) continue;
    let mx = 0, my = 0;
    for (let k = 0; k < NJ; k++) {
      mx += WEIGHTS[k] * ps.pts[(i * NJ + k) * 2];
      my += WEIGHTS[k] * ps.pts[(i * NJ + k) * 2 + 1];
    }
    mx /= TOTAL_ALL;
    my /= TOTAL_ALL;
    for (let k = 0; k < NJ; k++) {
      const x0 = ps.pts[(i * NJ + k) * 2] - mx;
      const x1 = ps.pts[(i * NJ + k) * 2 + 1] - my;
      cx[(i * NJ + k) * 2] = x0;
      cx[(i * NJ + k) * 2 + 1] = x1;
      t[k] = WEIGHTS[k] * (x0 * x0 + x1 * x1);
    }
    vr[i] = pw13(t);
  }
  return { full, cx, vr };
}

/** pairErrors for two fully visible photos, from the per-photo cache (same values, same operation order). */
export function pairErrorsFull(ps: PoseSet, fc: FullCache, i: number, j: number, lim: number, out2: Float64Array): void {
  const cx = fc.cx;
  const io = i * NJ * 2;
  const jo = j * NJ * 2;
  for (let k = 0; k < NJ; k++) {
    const x0 = cx[io + 2 * k], x1 = cx[io + 2 * k + 1], y0 = cx[jo + 2 * k], y1 = cx[jo + 2 * k + 1];
    const w = WEIGHTS[k];
    kA[k] = w * (x0 * y0 + x1 * y1);
    kB[k] = w * (x0 * y1 - x1 * y0);
  }
  const a = pw13(kA);
  const b = pw13(kB);
  let theta = Math.atan2(b, a);
  if (theta < -lim) theta = -lim;
  else if (theta > lim) theta = lim;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const sn = -s;
  for (let k = 0; k < NJ; k++) {
    const x0 = cx[io + 2 * k], x1 = cx[io + 2 * k + 1], y0 = cx[jo + 2 * k], y1 = cx[jo + 2 * k + 1];
    const w = WEIGHTS[k];
    const rx = c * x0 - s * x1;
    const ry = s * x0 + c * x1;
    kR0[k] = rx;
    kR1[k] = ry;
    kN1[k] = w * (rx * y0 + ry * y1);
    const qx = c * y0 - sn * y1;
    const qy = sn * y0 + c * y1;
    kQ0[k] = qx;
    kQ1[k] = qy;
    kN2[k] = w * (qx * x0 + qy * x1);
  }
  const var1 = fc.vr[i];
  const var2 = fc.vr[j];
  const scale1 = pw13(kN1) / (var1 > 1e-9 ? var1 : 1.0);
  const scale2 = pw13(kN2) / (var2 > 1e-9 ? var2 : 1.0);
  for (let k = 0; k < NJ; k++) {
    const w = WEIGHTS[k];
    const dx1 = scale1 * kR0[k] - cx[jo + 2 * k];
    const dy1 = scale1 * kR1[k] - cx[jo + 2 * k + 1];
    kA[k] = w * (dx1 * dx1 + dy1 * dy1);
    const dx2 = scale2 * kQ0[k] - cx[io + 2 * k];
    const dy2 = scale2 * kQ1[k] - cx[io + 2 * k + 1];
    kB[k] = w * (dx2 * dx2 + dy2 * dy2);
  }
  const s1 = pw13(kA);
  const s2 = pw13(kB);
  const t1 = ps.torso[j];
  const t2 = ps.torso[i];
  const ok1 = Number.isFinite(t1) && t1 > 1e-6; // ub = 6, sh = 2, total > 0 for fully visible pairs
  const ok2 = Number.isFinite(t2) && t2 > 1e-6;
  const sf = TOTAL_ALL;
  const err1 = Math.sqrt(s1 / sf) / (ok1 ? t1 : 1.0);
  const err2 = Math.sqrt(s2 / sf) / (ok2 ? t2 : 1.0);
  out2[0] = ok1 ? (err1 < FAR || Number.isNaN(err1) ? err1 : FAR) : FAR;
  out2[1] = ok2 ? (err2 < FAR || Number.isNaN(err2) ? err2 : FAR) : FAR;
}


/** Extra distance between photo i and photo j for front/back and facing direction. */
export function viewPenalty(faceI: number, facingI: number, faceJ: number, facingJ: number): number {
  const pen = faceJ !== faceI ? FACE_PENALTY : 0.0;
  const both = faceJ && faceI && Number.isFinite(facingJ) && Number.isFinite(facingI);
  return pen + (both ? FACING_WEIGHT * Math.abs(facingJ - facingI) : 0.0);
}

/**
 * Distances d(i, j) for j > i of one row, written to out[off + j]: the mean of fitting each photo
 * onto the other plus the view penalty, capped at FAR (numpy: (E + E.T + P + P.T) / 2, upper triangle).
 */
export function distanceRowInto(ps: PoseSet, n: number, fc: FullCache, lim: number, clampDeg: number, i: number, out: Float64Array, off: number, two: Float64Array): void {
  const face = ps.face;
  const facing = ps.facing;
  for (let j = i + 1; j < n; j++) {
    if (fc.full[i] & fc.full[j]) pairErrorsFull(ps, fc, i, j, lim, two);
    else pairErrors(ps, i, j, clampDeg, two);
    const p = viewPenalty(face[i], facing[i], face[j], facing[j]);
    const pT = viewPenalty(face[j], facing[j], face[i], facing[i]);
    let d = (two[0] + two[1] + p + pT) / 2;
    d = d < FAR || Number.isNaN(d) ? d : FAR;
    out[off + j] = d;
  }
}
