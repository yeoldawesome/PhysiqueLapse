/**
 * Landmarks -> pose feature vector (port of backend/app/services/features.py).
 *
 * All features are invariant to image translation and scale: lengths are divided by the torso
 * length T = |shoulder_mid - hip_mid|. They are computed on the landmarks *as displayed* (after
 * the photo's flip), so a flipped photo gets the features of its mirror image.
 */
import type { LandmarkData, PointsDict } from "./landmarks";

export const FEATURE_VERSION = 2;

export const FEATURE_NAMES = [
  "elbow_angle_l",
  "elbow_angle_r",
  "shoulder_abduction_l",
  "shoulder_abduction_r",
  "wrist_height_l",
  "wrist_height_r",
  "wrist_lateral_l",
  "wrist_lateral_r",
  "elbow_lateral_l",
  "elbow_lateral_r",
  "shoulder_width",
  "hip_width",
  "shoulder_hip_ratio",
  "facing_nose",
  "facing_ears",
  "facing_z",
  "face_visibility",
  "legs_visibility",
] as const;
export type FeatureName = (typeof FEATURE_NAMES)[number];
export const IDX: Record<string, number> = Object.fromEntries(FEATURE_NAMES.map((n, i) => [n, i]));

const SIGNED = ["facing_nose", "facing_ears", "facing_z"];

/**
 * Python's round(x, n) for floats: correctly rounded from the exact binary value, exact ties to
 * even. (Math.round(x * 10^n) / 10^n differs now and then in the last digit.)
 */
export function pyRound(x: number, n = 0): number {
  if (!Number.isFinite(x)) return x;
  if (Math.abs(x) >= 1e15) return x;
  const s = x.toFixed(n); // exact value, ties away from zero
  // exact tie? (the exact decimal expansion ends in ...5 right after the kept digits)
  const full = Math.abs(x).toFixed(Math.min(100, n + 25));
  const dot = full.indexOf(".");
  const tail = full.slice(dot + 1 + n);
  if (tail[0] === "5" && /^50*$/.test(tail)) {
    // toFixed rounded away from zero; Python rounds to even
    const f = 10 ** n;
    const lo = Math.floor(Math.abs(x) * f);
    const keep = lo % 2 === 0 ? lo : lo + 1;
    const r = keep / f;
    return x < 0 ? -r : r;
  }
  return parseFloat(s);
}

type V2 = [number, number];
const xy = (p: { x_px: number; y_px: number }): V2 => [p.x_px, p.y_px];
const sub = (a: V2, b: V2): V2 => [a[0] - b[0], a[1] - b[1]];
const dot = (a: V2, b: V2) => a[0] * b[0] + a[1] * b[1];
const nrm = (a: V2) => Math.sqrt(a[0] * a[0] + a[1] * a[1]);
const clip = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const degrees = (r: number) => (r * 180) / Math.PI;

/** Angle ABC in degrees. */
function angle(a: V2, b: V2, c: V2): number {
  const v1 = sub(a, b);
  const v2 = sub(c, b);
  const n = nrm(v1) * nrm(v2);
  if (n < 1e-9) return 180.0;
  return degrees(Math.acos(clip(dot(v1, v2) / n, -1, 1)));
}

function vecAngle(v1: V2, v2: V2): number {
  const n = nrm(v1) * nrm(v2);
  if (n < 1e-9) return 0.0;
  return degrees(Math.acos(clip(dot(v1, v2) / n, -1, 1)));
}

/** (shoulder_mid, hip_mid, T, up_unit, right_unit) in image coords (y down). */
export function torsoFrame(pts: PointsDict): { sm: V2; hm: V2; T: number; up: V2; perp: V2 } {
  const ls = xy(pts.left_shoulder);
  const rs = xy(pts.right_shoulder);
  const lh = xy(pts.left_hip);
  const rh = xy(pts.right_hip);
  const sm: V2 = [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2];
  const hm: V2 = [(lh[0] + rh[0]) / 2, (lh[1] + rh[1]) / 2];
  const v = sub(sm, hm);
  let T = nrm(v);
  let up: V2;
  if (T < 1e-6) {
    T = 1e-6;
    up = [0, -1];
  } else up = [v[0] / T, v[1] / T];
  const perp: V2 = [-up[1], up[0]];
  return { sm, hm, T, up, perp };
}

/** Feature vector from landmark data (flip already applied), or null if no person. */
export function compute(data: LandmarkData | null | undefined): number[] | null {
  if (!data || !data.detected || !data.points?.length) return null;
  const pts: PointsDict = {};
  for (const p of data.points) pts[p.name] = p;
  const { sm, T, up, perp } = torsoFrame(pts);
  const f = new Array<number>(FEATURE_NAMES.length).fill(0);
  const negUp: V2 = [-up[0], -up[1]];
  for (const [side, s] of [
    ["left", "l"],
    ["right", "r"],
  ] as const) {
    const sh = xy(pts[`${side}_shoulder`]);
    const el = xy(pts[`${side}_elbow`]);
    const wr = xy(pts[`${side}_wrist`]);
    f[IDX[`elbow_angle_${s}`]] = angle(sh, el, wr);
    f[IDX[`shoulder_abduction_${s}`]] = vecAngle(sub(el, sh), negUp);
    f[IDX[`wrist_height_${s}`]] = dot(sub(wr, sh), up) / T;
    f[IDX[`wrist_lateral_${s}`]] = Math.abs(dot(sub(wr, sm), perp)) / T;
    f[IDX[`elbow_lateral_${s}`]] = Math.abs(dot(sub(el, sm), perp)) / T;
  }
  const sw = nrm(sub(xy(pts.left_shoulder), xy(pts.right_shoulder)));
  const hw = nrm(sub(xy(pts.left_hip), xy(pts.right_hip)));
  f[IDX.shoulder_width] = sw / T;
  f[IDX.hip_width] = hw / T;
  f[IDX.shoulder_hip_ratio] = hw > 1e-6 ? sw / hw : 3.0;
  const nose = xy(pts.nose);
  f[IDX.facing_nose] = clip(dot(sub(sm, nose), perp) / T, -1.5, 1.5);
  f[IDX.facing_ears] = pts.left_ear.visibility - pts.right_ear.visibility;
  f[IDX.facing_z] = clip((pts.right_shoulder.z ?? 0) - (pts.left_shoulder.z ?? 0), -1.5, 1.5);
  f[IDX.face_visibility] = (pts.nose.visibility + pts.left_eye.visibility + pts.right_eye.visibility) / 3;
  f[IDX.legs_visibility] =
    (pts.left_knee.visibility + pts.right_knee.visibility + pts.left_ankle.visibility + pts.right_ankle.visibility) / 4;
  return f.map((x) => pyRound(x, 5));
}

export function asDict(vec: number[]): Record<FeatureName, number> {
  const out = {} as Record<FeatureName, number>;
  FEATURE_NAMES.forEach((n, i) => (out[n] = vec[i]));
  return out;
}

/** Features of the horizontally mirrored pose. */
export function mirror(vec: number[]): number[] {
  const out = [...vec];
  for (const base of ["elbow_angle", "shoulder_abduction", "wrist_height", "wrist_lateral", "elbow_lateral"]) {
    out[IDX[`${base}_l`]] = vec[IDX[`${base}_r`]];
    out[IDX[`${base}_r`]] = vec[IDX[`${base}_l`]];
  }
  for (const n of SIGNED) out[IDX[n]] = -vec[IDX[n]];
  return out;
}

/** > 0: subject's left side toward the camera, < 0: right side. Roughly in [-1, 1]. */
export function facingSide(vec: number[]): number {
  return Math.tanh(1.5 * vec[IDX.facing_nose] + 1.0 * vec[IDX.facing_ears] + 2.0 * vec[IDX.facing_z]);
}
