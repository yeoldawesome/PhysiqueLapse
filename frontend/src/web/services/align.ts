/**
 * Alignment: map every photo of a pose category onto the category reference (port of
 * backend/app/services/align.py).
 *
 * Similarity transform (scale, rotation, translation) from pixels of the EXIF-upright,
 * flip-applied image to canvas pixels. The reference is placed fit-to-canvas (x framing zoom, +
 * offsets); every other photo is fitted onto it (weighted Umeyama on stable joints, rotation
 * clamped), with a head-anchor fallback.
 */
import { blobs, db, now, type AlignmentRow, type PhotoRow, type PoseCategoryRow } from "../db";
import { warpAffine, toJpeg } from "../imaging";
import { registerJob } from "../jobs";
import { loadSettings, type AppSettings } from "../settings";
import { byTakenAt } from "../schemas";
import { Transform, median, percentile, solveTwoPoint, wrap180 } from "./geom";
import * as F from "./features";
import { loadForPhoto, pointsDict, VIS, type PointsDict } from "./landmarks";
import { decodePhoto } from "./pose";
import { RenderPool } from "./render_pool";
import { JOINT_FIT_WEIGHTS } from "./fit_weights";

export { Transform, solveTwoPoint, JOINT_FIT_WEIGHTS };

type V2 = [number, number];
export const BG_RGB: [number, number, number] = [24, 24, 27];
export const HEAD_POINTS: Record<string, string[]> = {
  auto: ["nose", "left_eye", "right_eye", "left_ear", "right_ear"],
  face: ["nose", "left_eye", "right_eye"],
  ears: ["left_ear", "right_ear"],
};

// ----------------------------------------------------------------------------- geometry

const xy = (p: { x_px: number; y_px: number }): V2 => [p.x_px, p.y_px];
const sub = (a: V2, b: V2): V2 => [a[0] - b[0], a[1] - b[1]];
const nrm = (a: V2) => Math.sqrt(a[0] * a[0] + a[1] * a[1]);
const midOf = (pts: PointsDict, a: string, b: string): V2 => [(pts[a].x_px + pts[b].x_px) / 2, (pts[a].y_px + pts[b].y_px) / 2];
const ang = (v: V2) => (Math.atan2(v[1], v[0]) * 180) / Math.PI;
const copysign = (m: number, s: number) => (s < 0 || Object.is(s, -0) ? -Math.abs(m) : Math.abs(m));

/** numpy's 1-D sum (pairwise summation), so sums match the desktop to the last bit where it matters. */
export function npSum(a: ArrayLike<number>, lo = 0, n = a.length): number {
  if (n < 8) {
    let s = -0.0;
    for (let i = 0; i < n; i++) s += a[lo + i];
    return n ? s : 0;
  }
  if (n <= 128) {
    const r = [a[lo], a[lo + 1], a[lo + 2], a[lo + 3], a[lo + 4], a[lo + 5], a[lo + 6], a[lo + 7]];
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let k = 0; k < 8; k++) r[k] += a[lo + i + k];
    let res = r[0] + r[1] + (r[2] + r[3]) + (r[4] + r[5] + (r[6] + r[7]));
    for (; i < n; i++) res += a[lo + i];
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return npSum(a, lo, n2) + npSum(a, lo + n2, n - n2);
}

export interface Anchors {
  head: V2;
  head_visible: number;
  shoulder_mid: V2;
  hip_mid: V2;
  eye_mid: V2;
  hips_visible: boolean;
  torso: number;
  nose_hip: number;
  head_size: number;
  angle_torso: number;
  angle_eyes: number;
  angle_shoulders: number;
}

export const anchorLength = (a: Anchors, basis: string): number =>
  ({ torso: a.torso, nose_hip: a.nose_hip, head: a.head_size })[basis] as number;
export const anchorAngle = (a: Anchors, basis: string): number | null =>
  ({ torso: a.angle_torso, eyes: a.angle_eyes, shoulders: a.angle_shoulders, none: null })[basis] ?? null;

export function anchors(points: PointsDict, anchorMode = "auto"): Anchors {
  const names = HEAD_POINTS[anchorMode] ?? HEAD_POINTS.auto;
  let hx = 0;
  let hy = 0;
  for (const n of names) {
    hx += points[n].x_px;
    hy += points[n].y_px;
  }
  const head: V2 = [hx / names.length, hy / names.length];
  const headVisible = names.filter((n) => points[n].visibility >= VIS).length;
  const sm = midOf(points, "left_shoulder", "right_shoulder");
  const hm = midOf(points, "left_hip", "right_hip");
  const em = midOf(points, "left_eye", "right_eye");
  const hipsVisible = Math.max(points.left_hip.visibility, points.right_hip.visibility) >= VIS;
  const eyes = nrm(sub(xy(points.left_eye), xy(points.right_eye)));
  const ears = nrm(sub(xy(points.left_ear), xy(points.right_ear)));
  return {
    head,
    head_visible: headVisible,
    shoulder_mid: sm,
    hip_mid: hm,
    eye_mid: em,
    hips_visible: hipsVisible,
    torso: nrm(sub(sm, hm)),
    nose_hip: nrm(sub(xy(points.nose), hm)),
    head_size: (eyes + ears) / 2,
    angle_torso: ang(sub(sm, hm)),
    angle_eyes: ang(sub(xy(points.left_eye), xy(points.right_eye))),
    angle_shoulders: ang(sub(xy(points.left_shoulder), xy(points.right_shoulder))),
  };
}

export interface Target {
  canvas_w: number;
  canvas_h: number;
  ref_transform: Transform;
  head: V2;
  shoulder_mid: V2;
  hip_mid: V2;
  eye_mid: V2;
  lengths: Record<string, number>;
  angles: Record<string, number | null>;
  facing: number;
  points: Record<string, [V2, number]>;
}

export function fitTransform(w: number, h: number, W: number, H: number, zoom = 1.0, dx = 0.0, dy = 0.0): Transform {
  const s = Math.min(W / w, H / h) * zoom;
  return new Transform(s, 0.0, (W - s * w) / 2 + dx * W, (H - s * h) / 2 + dy * H);
}

export const FIT_WEIGHTS: Record<string, number> = {
  nose: 1.0,
  left_eye: 0.5,
  right_eye: 0.5,
  left_ear: 0.5,
  right_ear: 0.5,
  left_shoulder: 2.0,
  right_shoulder: 2.0,
  left_hip: 1.5,
  right_hip: 1.5,
};
export const TORSO_POINTS = ["left_shoulder", "right_shoulder", "left_hip", "right_hip"];
export const ARM_JOINTS = ["left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist"];
export const ALL_FIT_POINTS = [...new Set([...Object.keys(FIT_WEIGHTS), ...Object.keys(JOINT_FIT_WEIGHTS)])];

export const weightsFor = (method: string | null | undefined) => ((method || "joints") === "joints" ? JOINT_FIT_WEIGHTS : FIT_WEIGHTS);

export function makeTarget(refPoints: PointsDict, refW: number, refH: number, cat: PoseCategoryRow, W: number, H: number): Target {
  const tr = fitTransform(refW, refH, W, H, cat.framing_zoom, cat.framing_dx, cat.framing_dy);
  const a = anchors(refPoints, cat.anchor_mode);
  const points: Record<string, [V2, number]> = {};
  for (const n of ALL_FIT_POINTS) if (n in refPoints) points[n] = [tr.apply(xy(refPoints[n])), refPoints[n].visibility];
  return {
    canvas_w: W,
    canvas_h: H,
    ref_transform: tr,
    head: tr.apply(a.head),
    shoulder_mid: tr.apply(a.shoulder_mid),
    hip_mid: tr.apply(a.hip_mid),
    eye_mid: tr.apply(a.eye_mid),
    lengths: Object.fromEntries(["torso", "nose_hip", "head"].map((b) => [b, tr.scale * anchorLength(a, b)])),
    angles: Object.fromEntries(["torso", "eyes", "shoulders", "none"].map((b) => [b, anchorAngle(a, b)])),
    facing: 0.0,
    points,
  };
}

/** Mean canvas distance (px) between this photo's arm joints and the reference's after alignment; null if < 3 shared. */
export function jointMatch(points: PointsDict, tr: Transform, target: Target): number | null {
  const d: number[] = [];
  for (const n of ARM_JOINTS) {
    if (n in points && n in target.points && points[n].visibility >= VIS && target.points[n][1] >= VIS)
      d.push(nrm(sub(tr.apply(xy(points[n])), target.points[n][0])));
  }
  return d.length >= 3 ? npSum(d) / d.length : null;
}

/**
 * Weighted least-squares similarity (2-D Umeyama, no reflection). Returns [transform, unclamped
 * rotation in degrees]. When the rotation is clamped, scale and translation are re-solved.
 */
export function fitSimilarity(src: V2[], dst: V2[], w: number[], clampDeg: number | null): [Transform, number] {
  const Wt = npSum(w);
  let mpx = 0, mpy = 0, mqx = 0, mqy = 0;
  for (let i = 0; i < w.length; i++) {
    mpx += w[i] * src[i][0];
    mpy += w[i] * src[i][1];
    mqx += w[i] * dst[i][0];
    mqy += w[i] * dst[i][1];
  }
  mpx /= Wt;
  mpy /= Wt;
  mqx /= Wt;
  mqy /= Wt;
  const P = src.map((p): V2 => [p[0] - mpx, p[1] - mpy]);
  const Q = dst.map((q): V2 => [q[0] - mqx, q[1] - mqy]);
  const a = npSum(w.map((wi, i) => wi * (P[i][0] * Q[i][0] + P[i][1] * Q[i][1])));
  const b = npSum(w.map((wi, i) => wi * (P[i][0] * Q[i][1] - P[i][1] * Q[i][0])));
  const v = npSum(w.map((wi, i) => wi * (P[i][0] ** 2 + P[i][1] ** 2)));
  const thetaFree = (Math.atan2(b, a) * 180) / Math.PI;
  let theta = thetaFree;
  if (clampDeg !== null && Math.abs(theta) > clampDeg) theta = copysign(clampDeg, theta);
  const t = (theta * Math.PI) / 180;
  const c = Math.cos(t);
  const s_ = Math.sin(t);
  // (P @ R.T) * Q summed per row
  const s = v > 1e-9 ? npSum(w.map((wi, i) => wi * ((P[i][0] * c - P[i][1] * s_) * Q[i][0] + (P[i][0] * s_ + P[i][1] * c) * Q[i][1]))) / v : 1.0;
  const tx = mqx - s * (c * mpx - s_ * mpy);
  const ty = mqy - s * (s_ * mpx + c * mpy);
  return [new Transform(s, theta, tx, ty), thetaFree];
}

export type Flags = Record<string, unknown>;

export function solveBody(points: PointsDict, target: Target, clampDeg: number, useRotation: boolean, weights: Record<string, number> = FIT_WEIGHTS): [Transform, Flags] | null {
  const names = Object.keys(weights).filter(
    (n) => n in points && n in target.points && points[n].visibility >= VIS && target.points[n][1] >= VIS,
  );
  if (names.length < 3 || names.filter((n) => TORSO_POINTS.includes(n)).length < 2) return null;
  const [tr, free] = fitSimilarity(
    names.map((n) => xy(points[n])),
    names.map((n) => target.points[n][0]),
    names.map((n) => weights[n]),
    useRotation ? clampDeg : 0.0,
  );
  const flags: Flags = {};
  if (useRotation && Math.abs(free) > clampDeg) flags.rotation_clamped = F.pyRound(free, 1);
  if (!names.includes("left_hip") && !names.includes("right_hip")) flags.no_hips_in_fit = true;
  return [tr, flags];
}

/** Auto solve: [transform, flags, scale_basis_used]. */
export function solve(points: PointsDict, target: Target, cat: PoseCategoryRow, clampDeg: number): [Transform, Flags, string] {
  const method = cat.align_method || "joints";
  if (method === "body" || method === "joints") {
    const res = solveBody(points, target, clampDeg, cat.rotation_basis !== "none", weightsFor(method));
    if (res) {
      const [tr, flags] = res;
      if (HEAD_POINTS.auto.filter((n) => points[n].visibility >= VIS).length < 2) flags.low_anchor_confidence = true;
      return [tr, flags, method];
    }
  }
  const a = anchors(points, cat.anchor_mode);
  const flags: Flags = {};
  let basis = cat.scale_basis;
  if ((basis === "torso" || basis === "nose_hip") && !a.hips_visible) {
    basis = "head";
    flags.scale_from_head = true;
  }
  const length = anchorLength(a, basis);
  if (length < 1e-3 || target.lengths[basis] < 1e-3) throw new RangeError(`degenerate ${basis} length`);
  const s = target.lengths[basis] / length;
  let theta = 0.0;
  const tgtAngle = target.angles[cat.rotation_basis] ?? null;
  const pAngle = anchorAngle(a, cat.rotation_basis);
  if (tgtAngle !== null && pAngle !== null) {
    theta = wrap180(tgtAngle - pAngle);
    if (Math.abs(theta) > clampDeg) {
      flags.rotation_clamped = F.pyRound(theta, 1);
      theta = copysign(clampDeg, theta);
    }
  }
  if (a.head_visible < 2) flags.low_anchor_confidence = true;
  const tr = new Transform(s, theta, 0, 0);
  const m = tr.apply(a.head);
  tr.tx = target.head[0] - m[0];
  tr.ty = target.head[1] - m[1];
  return [tr, flags, basis];
}

export interface Residuals {
  head: number;
  shoulder_mid: number;
  hip_mid: number;
  eye_mid: number;
  mean: number;
  joints: number;
}

export function residuals(points: PointsDict, tr: Transform, target: Target, anchorMode = "auto"): Residuals {
  const a = anchors(points, anchorMode);
  const d = (p: V2, q: V2) => nrm(sub(tr.apply(p), q));
  const head = d(a.head, target.head);
  const shoulder_mid = d(a.shoulder_mid, target.shoulder_mid);
  const hip_mid = d(a.hip_mid, target.hip_mid);
  const eye_mid = d(a.eye_mid, target.eye_mid);
  const mean = (shoulder_mid + hip_mid + eye_mid) / 3;
  const j = jointMatch(points, tr, target);
  return { head, shoulder_mid, hip_mid, eye_mid, mean, joints: j ?? mean };
}

// ----------------------------------------------------------------------------- rendering

/**
 * Render the aligned frame (canvas_w x canvas_h JPEG, quality .92) and store it as aligned/{id}.
 * With a render pool, decode + warp + encode run in a worker (same imaging code, same pixels); a
 * frame the worker can't do is rendered here.
 */
export async function renderAligned(photo: PhotoRow, tr: Transform, W: number, H: number, pool?: RenderPool | null): Promise<void> {
  if (pool) {
    const orig = await blobs.get(`original/${photo.id}`);
    if (orig) {
      try {
        const jpg = await pool.render({ blob: orig, M: tr.matrix(), flip: photo.flip_horizontal, W, H, bg: `rgb(${BG_RGB.join(",")})`, quality: 0.92 });
        await blobs.put(`aligned/${photo.id}`, jpg);
        return;
      } catch {
        /* fall through to the main-thread path (HEIC copies, odd files) */
      }
    }
  }
  const bmp = await decodePhoto(photo.id);
  try {
    let M = tr.matrix();
    if (photo.flip_horizontal) {
      // fold the mirror x -> w - x into the matrix instead of copying a flipped full-size image
      const [a, b, tx, c, d, ty] = M;
      M = [-a, b, tx + a * bmp.width, -c, d, ty + c * bmp.width];
    }
    const out = warpAffine(bmp, M, W, H, { bg: `rgb(${BG_RGB.join(",")})` });
    const jpg = await toJpeg(out, 0.92);
    out.width = 1;
    await blobs.put(`aligned/${photo.id}`, jpg);
  } finally {
    bmp.close();
  }
}

// ----------------------------------------------------------------------------- category orchestration

export interface CategoryContext {
  cat: PoseCategoryRow;
  reference: PhotoRow;
  target: Target;
  settings: AppSettings;
  ref_facing: number;
  errors: string[];
}

export class NoReference extends Error {}

/** Leftover error (in reference torso lengths) after fitting src onto ref; null when too few shared points. */
export function fitCost(src: PointsDict, ref: PointsDict, clampDeg: number, weights: Record<string, number> = FIT_WEIGHTS): number | null {
  const names = Object.keys(weights).filter((n) => n in src && n in ref && src[n].visibility >= VIS && ref[n].visibility >= VIS);
  if (names.length < 3 || names.filter((n) => TORSO_POINTS.includes(n)).length < 2) return null;
  const P = names.map((n) => xy(src[n]));
  const Q = names.map((n) => xy(ref[n]));
  const w = names.map((n) => weights[n]);
  const [tr] = fitSimilarity(P, Q, w, clampDeg);
  const r2 = P.map((p, i) => {
    const m = tr.apply(p);
    const e = nrm(sub(m, Q[i]));
    return w[i] * e ** 2;
  });
  const T = anchors(ref).torso || 1.0;
  return Math.sqrt(npSum(r2) / npSum(w)) / T;
}

/**
 * The photo every other photo of the category aligns to best (sum of leftover fit errors, each
 * capped at 1). Ties go to the earliest photo.
 */
export function pickDefaultReference(cat: PoseCategoryRow, clampDeg = 8.0): PhotoRow | null {
  const rows = db.where("photos", (p) => p.pose_category_id === cat.id && p.landmarks_status === "ok" && !p.excluded).sort(byTakenAt);
  let good = rows.filter((p) => (p.landmarks_quality ?? 0) >= 0.6);
  if (!good.length) good = rows;
  if (good.length <= 2) return good[0] ?? null;
  if (good.length > 120) {
    const step = good.length / 120;
    good = Array.from({ length: 120 }, (_, i) => good[Math.floor(i * step)]);
  }
  const pts: [PhotoRow, PointsDict][] = [];
  for (const p of good) {
    const data = loadForPhoto(p);
    if (data && data.detected) pts.push([p, pointsDict(data)]);
  }
  if (!pts.length) return good[0];
  const weights = weightsFor(cat.align_method);
  let best = pts[0][0];
  let bestCost = Infinity;
  for (const [p, ref] of pts) {
    const costs = pts.filter(([o]) => o.id !== p.id).map(([, q]) => Math.min(fitCost(q, ref, clampDeg, weights) ?? 1.0, 1.0));
    const cost = npSum(costs);
    if (cost < bestCost - 1e-9) {
      best = p;
      bestCost = cost;
    }
  }
  return best;
}

export function categoryContext(cat: PoseCategoryRow, settings: AppSettings = loadSettings(), opts: { autoPick?: boolean } = {}): CategoryContext {
  let ref = cat.reference_photo_id ? db.get("photos", cat.reference_photo_id) ?? null : null;
  if (!ref && (opts.autoPick ?? true)) {
    ref = pickDefaultReference(cat, settings.rotation_clamp_deg);
    if (ref) {
      cat.reference_photo_id = ref.id;
      db.put("categories", cat);
    }
  }
  if (!ref) throw new NoReference(`${cat.name}: no reference photo with landmarks`);
  const data = loadForPhoto(ref);
  if (!data || !data.detected)
    throw new NoReference(`${cat.name}: the reference photo has no landmarks; run landmark extraction or pick another reference`);
  const pts = pointsDict(data);
  const target = makeTarget(pts, ref.width, ref.height, cat, settings.canvas_w, settings.canvas_h);
  const vec = F.compute(data);
  return { cat, reference: ref, target, settings, ref_facing: vec ? F.facingSide(vec) : 0.0, errors: [] };
}

/** Auto-flip a photo whose facing is opposite to the reference. Manual flips are respected. */
export function maybeNormalizeFacing(photo: PhotoRow, cc: CategoryContext): boolean {
  if (!cc.cat.normalize_facing || photo.flip_source === "manual" || photo.id === cc.reference.id) return false;
  if (Math.abs(cc.ref_facing) < 0.3) return false;
  const data = loadForPhoto(photo);
  const vec = data ? F.compute(data) : null;
  if (vec === null) return false;
  const f = F.facingSide(vec);
  if (Math.abs(f) >= 0.3 && Math.sign(f) !== Math.sign(cc.ref_facing)) {
    photo.flip_horizontal = !photo.flip_horizontal;
    photo.flip_source = "auto";
    db.put("photos", photo);
    return true;
  }
  return false;
}

export function newAlignment(photoId: number): AlignmentRow {
  return {
    photo_id: photoId,
    reference_photo_id: null,
    pose_category_id: null,
    canvas_w: 1080,
    canvas_h: 1350,
    scale: 1.0,
    rotation_deg: 0.0,
    tx: 0.0,
    ty: 0.0,
    method: "auto",
    scale_basis_used: "torso",
    flags: {},
    residual_px: null,
    joint_residual_px: null,
    has_output: false,
    stale: false,
    computed_at: now(),
  };
}

/** The transform align_photo would use, without rendering (also used by the parity tests). */
export function computeTransform(photo: PhotoRow, cc: CategoryContext): { tr: Transform; flags: Flags; basis: string } {
  if (photo.id === cc.reference.id) return { tr: cc.target.ref_transform, flags: {}, basis: cc.cat.scale_basis };
  const data = loadForPhoto(photo);
  if (data && data.detected) {
    const [tr, flags, basis] = solve(pointsDict(data), cc.target, cc.cat, cc.settings.rotation_clamp_deg);
    return { tr, flags, basis };
  }
  return { tr: fitTransform(photo.width, photo.height, cc.settings.canvas_w, cc.settings.canvas_h), flags: { no_landmarks: true }, basis: "fit" };
}

/** Align one photo onto the reference of its pose (row in `alignments`, frame in blobs aligned/{id}). */
export async function alignPhoto(photo: PhotoRow, cc: CategoryContext, opts: { keepManual?: boolean; pool?: RenderPool | null } = {}): Promise<AlignmentRow> {
  const keepManual = opts.keepManual ?? true;
  const W = cc.settings.canvas_w;
  const H = cc.settings.canvas_h;
  const a = db.get("alignments", photo.id) ?? newAlignment(photo.id);
  let flags: Flags = {};
  let basisUsed = "fit";
  let tr: Transform;
  let method: string;
  if (keepManual && a.method === "manual" && a.canvas_w === W && a.canvas_h === H) {
    tr = new Transform(a.scale, a.rotation_deg, a.tx, a.ty);
    flags = { ...(a.flags ?? {}) };
    if (a.reference_photo_id !== cc.reference.id) flags.manual_reference_changed = true;
    basisUsed = a.scale_basis_used;
    method = "manual";
  } else {
    method = "auto";
    maybeNormalizeFacing(photo, cc);
    const r = computeTransform(photo, cc);
    tr = r.tr;
    flags = r.flags;
    basisUsed = r.basis;
  }
  let resid: number | null = null;
  let jres: number | null = null;
  const data = loadForPhoto(photo);
  if (data && data.detected) {
    const pts = pointsDict(data);
    resid = residuals(pts, tr, cc.target, cc.cat.anchor_mode).mean;
    jres = photo.id === cc.reference.id ? 0.0 : jointMatch(pts, tr, cc.target);
  }
  await renderAligned(photo, tr, W, H, opts.pool);
  a.has_output = true;
  a.reference_photo_id = cc.reference.id;
  a.pose_category_id = cc.cat.id;
  a.canvas_w = W;
  a.canvas_h = H;
  a.scale = tr.scale;
  a.rotation_deg = tr.rotation_deg;
  a.tx = tr.tx;
  a.ty = tr.ty;
  a.method = method;
  a.scale_basis_used = basisUsed;
  a.flags = flags;
  a.residual_px = resid !== null ? F.pyRound(resid, 2) : null;
  a.joint_residual_px = jres !== null ? F.pyRound(jres, 2) : null;
  a.stale = false;
  a.computed_at = now();
  db.put("alignments", a);
  return a;
}

export function needsWork(a: AlignmentRow | null | undefined, cc: CategoryContext, hasAlignedBlob: boolean): boolean {
  if (!a || a.stale || !a.has_output) return true;
  if (a.reference_photo_id !== cc.reference.id) return true;
  if (a.pose_category_id !== cc.cat.id) return true;
  if (a.canvas_w !== cc.settings.canvas_w || a.canvas_h !== cc.settings.canvas_h) return true;
  return !hasAlignedBlob;
}

/** SQL "ORDER BY taken_at" (NULLs first), then id. */
const byTakenAtNullsFirst = (a: PhotoRow, b: PhotoRow) => {
  if (a.taken_at === b.taken_at) return a.id - b.id;
  if (a.taken_at === null) return -1;
  if (b.taken_at === null) return 1;
  return a.taken_at < b.taken_at ? -1 : 1;
};

registerJob("align_photos", { lane: "cv", title: "Align photos" }, async (ctx, params) => {
  const cid = params.pose_category_id as number | null | undefined;
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const idSet = ids?.length ? new Set(ids) : null;
  const force = Boolean(params.force);
  let doneTotal = 0;
  const skippedCats: string[] = [];
  const errors: string[] = [];
  const settings = loadSettings();
  let catIds: number[];
  if (idSet) {
    catIds = [...new Set(db.where("photos", (p) => idSet.has(p.id) && !!p.pose_category_id).map((p) => p.pose_category_id!))].sort((a, b) => a - b);
  } else if (cid) catIds = [Number(cid)];
  else catIds = db.all("categories").sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map((c) => c.id);
  const plans: [number, number[]][] = [];
  const alignedKeys = force || idSet ? new Set<string>() : new Set(await blobs.keys("aligned/"));
  for (const cId of catIds) {
    const cat = db.get("categories", cId);
    if (!cat) continue;
    let cc: CategoryContext;
    try {
      cc = categoryContext(cat, settings);
    } catch (e) {
      if (!(e instanceof NoReference)) throw e;
      if (db.first("photos", (p) => p.pose_category_id === cId)) skippedCats.push(e.message);
      continue;
    }
    const members = db.where("photos", (p) => p.pose_category_id === cId && (!idSet || idSet.has(p.id))).sort(byTakenAtNullsFirst);
    const todo: number[] = [];
    for (const p of members) {
      if (force || idSet || needsWork(db.get("alignments", p.id), cc, alignedKeys.has(`aligned/${p.id}`))) todo.push(p.id);
    }
    if (todo.length) plans.push([cId, todo]);
    await ctx.checkCancelled();
  }
  const total = plans.reduce((n, [, t]) => n + t.length, 0);
  ctx.progress(0, total, `Aligning ${total} photos`);
  // Frames render in workers (decode + warp + encode off the main thread) with a few photos in
  // flight at once; the bookkeeping stays here. Without worker support one photo at a time.
  const tasks: { cc: CategoryContext; cat: PoseCategoryRow; pid: number }[] = [];
  for (const [cId, todo] of plans) {
    const cat = db.get("categories", cId);
    if (!cat) continue;
    const cc = categoryContext(cat, settings);
    for (const pid of todo) tasks.push({ cc, cat, pid });
  }
  const pool = tasks.length >= 4 ? RenderPool.create(RenderPool.defaultSize()) : null;
  const lanes = pool ? pool.size + 1 : 1;
  let i = 0;
  let next = 0;
  let stop = false;
  let failure: unknown = null;
  const lane = async () => {
    while (!stop && next < tasks.length) {
      const { cc, cat, pid } = tasks[next++];
      try {
        await ctx.checkCancelled();
        const photo = db.get("photos", pid);
        if (!photo) continue;
        try {
          await alignPhoto(photo, cc, { keepManual: !force, pool });
          doneTotal++;
        } catch (e) {
          console.warn(`align failed for ${pid}`, e);
          errors.push(`photo ${pid}: ${(e as Error)?.message ?? e}`);
        }
        i++;
        ctx.progress(i, total, `${cat.name}: ${i}/${total}`);
      } catch (e) {
        stop = true;
        failure ??= e; // cancelled
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: lanes }, lane));
  } finally {
    pool?.dispose();
  }
  if (failure) throw failure;
  let msg = `Aligned ${doneTotal} photos`;
  if (skippedCats.length) msg += `; skipped: ${skippedCats.join("; ")}`;
  if (errors.length) msg += `; ${errors.length} failed`;
  // abs, sleeves, face and people checks run after the photos are aligned
  const { queueAbsCheck } = await import("./classify");
  queueAbsCheck(params);
  return { message: msg, aligned: doneTotal, skipped_categories: skippedCats, errors: errors.slice(0, 20) };
});

// ----------------------------------------------------------------------------- evaluation

export function evaluateCategory(cat: PoseCategoryRow, settings: AppSettings = loadSettings()) {
  let cc: CategoryContext;
  try {
    cc = categoryContext(cat, settings, { autoPick: false });
  } catch (e) {
    if (!(e instanceof NoReference)) throw e;
    return { category: cat.name, error: e.message, rows: [], summary: {} };
  }
  const H = settings.canvas_h;
  const rows: Record<string, unknown>[] = [];
  const flagCounts: Record<string, number> = {};
  for (const p of db.where("photos", (r) => r.pose_category_id === cat.id).sort(byTakenAtNullsFirst)) {
    const a = db.get("alignments", p.id);
    if (!a) continue;
    for (const [k, v] of Object.entries(a.flags ?? {})) if (v) flagCounts[k] = (flagCounts[k] ?? 0) + 1;
    const data = loadForPhoto(p);
    if (!data || !data.detected || p.id === cc.reference.id) continue;
    const r = residuals(pointsDict(data), new Transform(a.scale, a.rotation_deg, a.tx, a.ty), cc.target, cat.anchor_mode);
    rows.push({
      photo_id: p.id,
      taken_at: p.taken_at,
      method: a.method,
      stale: a.stale,
      ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, F.pyRound(v, 2)])),
    });
  }
  const stats = (key: string) => {
    const v = rows.length ? rows.map((r) => r[key] as number) : [0.0];
    const mean = npSum(v) / v.length;
    const p95 = percentile(v, 95);
    return {
      mean_px: F.pyRound(mean, 2),
      median_px: F.pyRound(median(v), 2),
      p95_px: F.pyRound(p95, 2),
      mean_pct_h: F.pyRound((mean / H) * 100, 3),
      p95_pct_h: F.pyRound((p95 / H) * 100, 3),
    };
  };
  return {
    category: cat.name,
    reference_photo_id: cc.reference.id,
    canvas: [settings.canvas_w, H],
    n: rows.length,
    summary: Object.fromEntries(["mean", "joints", "shoulder_mid", "hip_mid", "eye_mid", "head"].map((k) => [k, stats(k)])),
    flags: flagCounts,
    rows,
  };
}
