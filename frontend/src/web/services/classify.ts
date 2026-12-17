/**
 * Pose classification (port of backend/app/services/classify.py).
 *
 * A photo goes to the pose whose examples its joints and angles are closest to (PoseMatcher over
 * the examples). Until there are examples, hand-written rules for the built-in categories are
 * used instead. With automatic grouping on, new photos join the group they align with best.
 */
import { db, now, type PhotoRow } from "../db";
import { enqueue, hasJob, registerJob } from "../jobs";
import { loadSettings, type AppSettings } from "../settings";
import * as F from "./features";
import { loadForPhoto } from "./landmarks";
import { SIDE_PAIRS, siblingMap, trainingSet, type Example } from "./examples";

export { SIDE_PAIRS };

const sig = (x: number) => 1.0 / (1.0 + Math.exp(-x));
/** Smooth 'x < t' with softness w. */
export const lt = (x: number, t: number, w: number) => sig((t - x) / w);
export const gt = (x: number, t: number, w: number) => sig((x - t) / w);
export function gmean(...xs: number[]): number {
  let s = 0;
  for (const x of xs) s += Math.log(Math.max(1e-6, x));
  return Math.exp(s / xs.length);
}

function phoneScore(d: Record<string, number>, sd: string): number {
  const h = d[`wrist_height_${sd}`];
  return gmean(lt(d[`elbow_angle_${sd}`], 55, 8), gt(h, -0.6, 0.1), lt(h, 0.1, 0.08), lt(d[`wrist_lateral_${sd}`], 0.55, 0.06));
}

export function ruleScores(vec: number[]): Record<string, number> {
  const d = F.asDict(vec) as Record<string, number>;
  const face = d.face_visibility;
  const sw = d.shoulder_width;
  const side = F.facingSide(vec);
  const armsUp = gmean(lt(d.elbow_angle_l, 110, 12), lt(d.elbow_angle_r, 110, 12), gt(d.wrist_height_l, -0.05, 0.1), gt(d.wrist_height_r, -0.05, 0.1));
  const wide = gt(sw, 0.45, 0.07);
  const handsOut = gmean(gt(d.wrist_lateral_l, 0.45, 0.06), gt(d.wrist_lateral_r, 0.45, 0.06));
  const scores: Record<string, number> = {
    front_double_bicep: gmean(armsUp, handsOut, gt(face, 0.55, 0.1), wide),
    back_double_bicep: gmean(armsUp, handsOut, lt(face, 0.45, 0.1), wide),
    front_lat_spread: gmean(
      gt(d.elbow_angle_l, 50, 8),
      lt(d.elbow_angle_l, 115, 8),
      gt(d.elbow_angle_r, 50, 8),
      lt(d.elbow_angle_r, 115, 8),
      gt(d.wrist_height_l, -1.15, 0.1),
      lt(d.wrist_height_l, -0.35, 0.1),
      gt(d.wrist_height_r, -1.15, 0.1),
      lt(d.wrist_height_r, -0.35, 0.1),
      gt(d.elbow_lateral_l - d.wrist_lateral_l, 0.2, 0.06),
      gt(d.elbow_lateral_r - d.wrist_lateral_r, 0.2, 0.06),
      gt(face, 0.55, 0.1),
      wide,
    ),
    front_relaxed: gmean(
      gt(d.elbow_angle_l, 140, 10),
      gt(d.elbow_angle_r, 140, 10),
      lt(d.wrist_height_l, -0.7, 0.12),
      lt(d.wrist_height_r, -0.7, 0.12),
      gt(face, 0.55, 0.1),
      wide,
    ),
  };
  const narrow = lt(sw, 0.35, 0.06);
  const sideScore = (near: string, sign: number) => {
    const h = d[`wrist_height_${near}`];
    return gmean(narrow, gt(d[`elbow_angle_${near}`], 150, 10), gt(h, -1.45, 0.12), lt(h, -0.45, 0.12), sig(sign * side * 6));
  };
  scores.side_left = sideScore("l", +1.0);
  scores.side_right = sideScore("r", -1.0);

  const pl = phoneScore(d, "l");
  const pr = phoneScore(d, "r");
  const [ph, o] = pl >= pr ? [pl, "r"] : [pr, "l"];
  const eo = d[`elbow_angle_${o}`];
  const ho = d[`wrist_height_${o}`];
  const frontOn = gt(sw, 0.6, 0.03);
  const turned = gt(Math.abs(d.facing_z) + Math.abs(d.facing_nose), 0.4, 0.08);
  const flex = Math.min(ph, gmean(lt(eo, 100, 10), gt(ho, 0.1, 0.08), frontOn, gt(face, 0.55, 0.1)));
  const front = Math.min(ph, gmean(gt(eo, 125, 10), lt(ho, -0.75, 0.1), frontOn));
  const sideSel = Math.min(ph, gmean(lt(sw, 0.6, 0.03), turned));
  const sideDown = Math.min(sideSel, gmean(gt(eo, 135, 10), lt(ho, -0.95, 0.1)));
  const side90 = Math.min(sideSel, gmean(gt(eo, 55, 8), lt(eo, 125, 8), gt(ho, -0.95, 0.1)));

  const realLeftPhone = ph === pr ? 1.0 : 0.0;
  scores.selfie_front_left = front * realLeftPhone;
  scores.selfie_front_right = front * (1 - realLeftPhone);
  const realLeftFlex = o === "r" ? 1.0 : 0.0;
  scores.selfie_flex_left = flex * realLeftFlex;
  scores.selfie_flex_right = flex * (1 - realLeftFlex);
  const f = F.facingSide(vec);
  const realLeftSide = sig(-f * 8);
  scores.selfie_side_down_left = sideDown * realLeftSide;
  scores.selfie_side_down_right = sideDown * (1 - realLeftSide);
  scores.selfie_side_90_left = side90 * realLeftSide;
  scores.selfie_side_90_right = side90 * (1 - realLeftSide);
  for (const k of ["front_double_bicep", "back_double_bicep", "front_lat_spread", "front_relaxed", "side_left", "side_right"])
    scores[k] = Math.min(scores[k], 1.0 - ph);
  return scores;
}

export interface Prediction {
  category_id: number | null;
  confidence: number;
  source: string; // rule|knn|none
}

export function predictRules(vec: number[] | null, catsByKey: Map<string, number>): Prediction {
  const other = catsByKey.get("other") ?? null;
  if (vec === null) return { category_id: other, confidence: 0.0, source: "rule" };
  const ranked = Object.entries(ruleScores(vec)).filter(([k]) => catsByKey.has(k));
  if (!ranked.length) return { category_id: other, confidence: 0.0, source: "rule" };
  ranked.sort((a, b) => b[1] - a[1]);
  const [topKey, top] = ranked[0];
  const second = ranked.length > 1 ? ranked[1][1] : 0.0;
  if (top < 0.5) return { category_id: other, confidence: F.pyRound(1.0 - top, 4), source: "rule" };
  const conf = top * (0.5 + 0.5 * Math.min(1.0, (top - second) / 0.3));
  return { category_id: catsByKey.get(topKey)!, confidence: F.pyRound(conf, 4), source: "rule" };
}

const SCALE: Record<string, number> = {
  elbow_angle: 30.0,
  shoulder_abduction: 30.0,
  wrist_height: 0.3,
  wrist_lateral: 0.3,
  elbow_lateral: 0.3,
  shoulder_width: 0.15,
  hip_width: 0.5,
  shoulder_hip_ratio: 0.6,
  facing_nose: 0.4,
  facing_ears: 0.6,
  facing_z: 0.4,
  face_visibility: 0.3,
  legs_visibility: 0.6,
};
export const WEIGHTS = F.FEATURE_NAMES.map((n) => 1.0 / SCALE[n.endsWith("_l") || n.endsWith("_r") ? n.slice(0, -2) : n]);
export const FAR = 4.0;

/** Nearest-example matcher: each pose's distance is the mean of its k closest examples. */
export class PoseMatcher {
  X: number[][];
  y: number[];
  k: number;
  other: number | null;
  categories: number[];
  private flat: Float64Array;
  private dim: number;
  private byCat: Int32Array[];
  private dbuf: Float64Array;

  constructor(examples: Example[], k = 2, other: number | null = null) {
    this.X = examples.map((e) => e.vector.map((v, i) => v * WEIGHTS[i]));
    this.y = examples.map((e) => e.category_id);
    this.k = Math.max(1, k);
    this.other = other;
    this.categories = [...new Set(this.y)].sort((a, b) => a - b);
    // flat copies for the distance loop (no allocation per query)
    this.dim = this.X.length ? this.X[0].length : 0;
    this.flat = new Float64Array(this.X.length * this.dim);
    this.X.forEach((x, i) => this.flat.set(x, i * this.dim));
    this.byCat = this.categories.map((c) => Int32Array.from(this.y.flatMap((yy, i) => (yy === c ? [i] : []))));
    this.dbuf = new Float64Array(this.X.length);
  }

  distances(vec: number[]): Map<number, number> {
    const dim = this.dim;
    const flat = this.flat;
    const d = this.dbuf;
    const q = new Float64Array(dim);
    for (let i = 0; i < dim; i++) q[i] = vec[i] * WEIGHTS[i];
    for (let e = 0, o = 0; e < d.length; e++, o += dim) {
      let s = 0;
      for (let i = 0; i < dim; i++) {
        const t = flat[o + i] - q[i];
        s += t ** 2;
      }
      d[e] = Math.sqrt(s);
    }
    const out = new Map<number, number>();
    const k = this.k;
    this.categories.forEach((c, ci) => {
      const idx = this.byCat[ci];
      const ds = new Float64Array(idx.length);
      for (let i = 0; i < idx.length; i++) ds[i] = d[idx[i]];
      ds.sort();
      const m = Math.min(k, ds.length);
      let sum = 0;
      for (let i = 0; i < m; i++) sum += ds[i]; // ascending, like the original reduce
      out.set(c, sum / m);
    });
    return out;
  }

  /** (category id, confidence): d2 / (d1 + d2). */
  predict(vec: number[]): [number, number] {
    const ranked = [...this.distances(vec).entries()].sort((a, b) => a[1] - b[1]);
    const [best, d1] = ranked[0];
    if (this.other !== null && best !== this.other && d1 > FAR) return [this.other, F.pyRound(Math.min(1.0, d1 / FAR - 1.0) * 0.5 + 0.5, 4)];
    const d2 = ranked.length > 1 ? ranked[1][1] : 2.0 * d1 + 1e-6;
    const conf = d1 + d2 > 0 ? d2 / (d1 + d2) : 1.0;
    return [best, F.pyRound(conf, 4)];
  }
}

export function matcherActive(examples: Example[], settings: AppSettings): boolean {
  const cats = new Set(examples.map((e) => e.category_id));
  return examples.length >= settings.knn_min_labels && cats.size >= settings.knn_min_categories;
}

const otherCategoryId = () => db.first("categories", (c) => c.rule_key === "other")?.id ?? null;

export function buildMatcher(settings: AppSettings, exclude: { excludePhoto?: number; excludeExample?: number } = {}): PoseMatcher | null {
  const data = trainingSet(exclude);
  if (!matcherActive(data, settings)) return null;
  return new PoseMatcher(data, settings.knn_k, otherCategoryId());
}

const catMaps = () => {
  const cats = db.all("categories");
  const catsByKey = new Map<string, number>();
  for (const c of cats) if (c.rule_key) catsByKey.set(c.rule_key, c.id);
  const keyOf = new Map<number, string | null>(cats.map((c) => [c.id, c.rule_key]));
  return { cats, catsByKey, keyOf };
};

/** Every example with the pose the *other* examples say it looks like (leave-one-out). */
export function exampleReport(settings: AppSettings) {
  const { catsByKey, keyOf } = catMaps();
  const other = catsByKey.get("other") ?? null;
  const base = trainingSet({ mirror: false });
  const sib = siblingMap();
  const out: Record<string, unknown>[] = [];
  for (const e of base) {
    const rest = base.filter((x) => !(x.source === e.source && x.ref_id === e.ref_id));
    rest.push(...rest.map((x) => ({ category_id: sib.get(x.category_id) ?? x.category_id, vector: F.mirror(x.vector), source: "mirror" as const, ref_id: x.ref_id })));
    let looksLike: number | null = null;
    let agree: boolean | null = null;
    if (matcherActive(rest, settings)) {
      let [pred] = new PoseMatcher(rest, settings.knn_k, other).predict(e.vector);
      pred = refineArm(keyOf.get(pred) ?? null, e.vector, catsByKey) ?? pred;
      agree = pred === e.category_id;
      if (!agree) looksLike = pred;
    }
    const arm = refineArm(keyOf.get(e.category_id) ?? null, e.vector, catsByKey);
    if (arm !== null && arm !== e.category_id) {
      looksLike = arm;
      agree = false;
    }
    out.push({ kind: e.source, id: e.ref_id, pose_category_id: e.category_id, looks_like: looksLike, agrees: agree });
  }
  const listed = new Set(out.filter((r) => r.kind === "photo").map((r) => r.id));
  for (const lab of db.all("labels").sort((a, b) => a.id - b.id)) {
    if (!listed.has(lab.photo_id))
      out.push({ kind: "photo", id: lab.photo_id, pose_category_id: lab.pose_category_id, looks_like: null, agrees: null, no_pose: true });
  }
  return out;
}

/** Cached feature vector of a photo (computed from its landmarks when missing or outdated). */
export function ensureFeatures(photo: PhotoRow): number[] | null {
  const feats = db.get("features", photo.id);
  if (feats && feats.version === F.FEATURE_VERSION && feats.vector?.length) return feats.vector;
  if (photo.landmarks_status !== "ok") return null;
  const data = loadForPhoto(photo);
  const vec = data ? F.compute(data) : null;
  if (vec === null) return null;
  db.put("features", { photo_id: photo.id, vector: vec, version: F.FEATURE_VERSION, computed_at: now() });
  const lab = db.first("labels", (l) => l.photo_id === photo.id);
  if (lab) {
    lab.vector = vec;
    db.put("labels", lab);
  }
  return vec;
}

/** For a photo in one half of a left/right pair, the category id of the half its pose shows. */
export function sideSibling(ruleKey: string | null | undefined, vec: number[] | null, catsByKey: Map<string, number>): number | null {
  if (!ruleKey || vec === null) return null;
  for (const [a, b] of SIDE_PAIRS) {
    if (ruleKey === a || ruleKey === b) {
      const sc = ruleScores(vec);
      if (Math.max(sc[a] ?? 0, sc[b] ?? 0) < 0.05) return null;
      const best = (sc[a] ?? 0) >= (sc[b] ?? 0) ? a : b;
      return catsByKey.get(best) ?? null;
    }
  }
  return null;
}

export const ARM_FAMILIES: [string, string][] = [
  ["selfie_side_down_left", "selfie_side_90_left"],
  ["selfie_side_down_right", "selfie_side_90_right"],
];
export const ARM_BENT_DEG = 132;

/** Elbow angle of the arm being shown in a mirror selfie (the arm not holding the phone). */
export function shownElbow(vec: number[]): number {
  const d = F.asDict(vec) as Record<string, number>;
  const shown = phoneScore(d, "l") >= phoneScore(d, "r") ? "r" : "l";
  return d[`elbow_angle_${shown}`];
}

export function refineArm(ruleKey: string | null | undefined, vec: number[] | null, catsByKey: Map<string, number>): number | null {
  if (!ruleKey || vec === null) return null;
  for (const [down, bent] of ARM_FAMILIES) {
    if (ruleKey === down || ruleKey === bent) return catsByKey.get(shownElbow(vec) < ARM_BENT_DEG ? bent : down) ?? null;
  }
  return null;
}

/** True when this job's chain still has an alignment to run. */
function alignFollows(params?: Record<string, unknown>): boolean {
  return ((params?.chain as { type?: string }[] | undefined) ?? []).some((s) => s?.type === "align_photos");
}

/** After classifying: check any photos not yet checked for abs, sleeves, face and person (only where
 *  the web build has those jobs). When an alignment follows in the chain, the checks wait for it
 *  (align_photos queues them when it finishes). */
export function queueAbsCheck(params?: Record<string, unknown>): void {
  if (alignFollows(params)) return;
  for (const t of ["detect_abs", "detect_sleeves", "detect_faces", "scan_people"]) {
    try {
      if (hasJob(t)) enqueue(t, {});
    } catch (e) {
      console.warn(`could not queue ${t}`, e);
    }
  }
}

function markStale(photoId: number): void {
  const a = db.get("alignments", photoId);
  if (a) {
    a.stale = true;
    db.put("alignments", a);
  }
}

registerJob("classify_poses", { lane: "cv", title: "Classify poses" }, async (ctx, params) => {
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const force = Boolean(params.force);
  const settings = loadSettings();
  if (settings.grouping_active) {
    const { assignNew } = await import("./grouping");
    const counts = await assignNew(ids, ctx);
    queueAbsCheck(params);
    return { message: `Grouped ${counts.grouped} new photos; ${counts.ungrouped} left ungrouped`, ...counts };
  }
  const { catsByKey, keyOf } = catMaps();
  const idSet = ids?.length ? new Set(ids) : null;
  const photos = db
    .where("photos", (p) => {
      if (p.pose_source === "manual" || p.pose_source === "capture") return false;
      if (p.landmarks_status !== "ok" && p.landmarks_status !== "none") return false;
      if (idSet) return idSet.has(p.id);
      if (force) return true;
      return p.pose_source === "none" || p.pose_category_id === null || p.pose_confidence === null || p.pose_needs_review;
    })
    .sort((a, b) => a.id - b.id);
  const fresh = photos.filter((p) => p.pose_source === "none" || p.pose_confidence === null).length;
  // features first (labels need them for kNN)
  for (const p of db.where("photos", (r) => r.landmarks_status === "ok")) {
    ensureFeatures(p);
    await ctx.checkCancelled();
  }
  // manual photos: keep the pose, move to the correct side of a left/right pair
  let moved = 0;
  for (const p of db.where("photos", (r) => r.pose_source === "manual" && r.landmarks_status === "ok")) {
    const target = sideSibling(keyOf.get(p.pose_category_id ?? -1) ?? null, ensureFeatures(p), catsByKey);
    if (target && target !== p.pose_category_id) {
      p.pose_category_id = target;
      p.updated_at = now();
      db.put("photos", p);
      const lab = db.first("labels", (l) => l.photo_id === p.id);
      if (lab) {
        lab.pose_category_id = target;
        db.put("labels", lab);
      }
      markStale(p.id);
      moved++;
    }
  }
  const model = buildMatcher(settings);
  const total = photos.length;
  ctx.progress(0, total, `Classifying with ${model ? "your examples" : "built-in rules"}`);
  let changed = 0;
  let review = 0;
  let i = 0;
  for (const p of photos) {
    i++;
    await ctx.checkCancelled();
    const vec = p.landmarks_status === "ok" ? ensureFeatures(p) : null;
    let pred: Prediction;
    if (model && vec !== null) {
      let [cid, conf] = model.predict(vec);
      cid = refineArm(keyOf.get(cid) ?? null, vec, catsByKey) ?? cid;
      pred = { category_id: cid, confidence: conf, source: "knn" };
    } else pred = predictRules(vec, catsByKey);
    if (pred.category_id !== p.pose_category_id) {
      changed++;
      const catOld = p.pose_category_id ? db.get("categories", p.pose_category_id) : undefined;
      if (catOld && catOld.reference_photo_id === p.id) {
        catOld.reference_photo_id = null;
        db.put("categories", catOld);
      }
      markStale(p.id);
    }
    p.pose_category_id = pred.category_id;
    p.pose_confidence = pred.confidence;
    p.pose_source = pred.source;
    p.pose_needs_review = vec === null || pred.confidence < settings.review_confidence;
    review += Number(p.pose_needs_review);
    p.updated_at = now();
    db.put("photos", p);
    if (i % 25 === 0 || i === total) ctx.progress(i, total);
  }
  const method = model ? "your examples" : "built-in rules";
  queueAbsCheck(params);
  let msg: string;
  if (!total) msg = "Nothing new to classify (use Settings → Reclassify all to redo every photo)";
  else if (idSet || force) msg = `Classified ${total} photos with ${method}: ${changed} changed, ${review} need review`;
  else msg = `Classified ${fresh} new and re-checked ${total - fresh} borderline photos with ${method}: ${changed} changed, ${review} need review`;
  return {
    message: msg + (moved ? `; ${moved} hand-assigned photos moved to their correct side` : ""),
    classified: total,
    changed,
    needs_review: review,
    method,
  };
});
