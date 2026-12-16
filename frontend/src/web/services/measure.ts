/**
 * Body-size estimates from a photo: body-outline mask + pose landmarks (port of
 * backend/app/services/measure.py).
 *
 * Every measurement is a 2-D width across the body outline divided by the torso length T in the
 * same photo. A measurement is marked invalid instead of guessed when the scan line runs into
 * another body part or off the image. Optional real units: a per-category factor k fitted to the
 * tape measurements logged on the Stats page.
 */
import { blobs, daysBetween, db, isoDate, now, type PhotoMeasurementRow, type PhotoRow } from "../db";
import { ctx2d, decode, makeCanvas, resizeLongSide, toJpeg, type AnyCanvas } from "../imaging";
import { registerJob } from "../jobs";
import { byTakenAt } from "../schemas";
import { median } from "./geom";
import { pyRound } from "./features";
import { loadRaw, pointsDict, type PointsDict } from "./landmarks";
import { decodePhoto, detectPoses, saveMask, type DetectInput } from "./pose";

export const MEASURE_VERSION = 4;
const VIS = 0.5;

/** name -> [label, description, tape metric names used for calibration] */
export const DEFINITIONS: Record<string, [string, string, string[]]> = {
  shoulders: ["Shoulder width", "outer delt to outer delt, just below the shoulder joints", ["shoulders", "shoulder"]],
  lats: ["Lat width", "torso width just below the armpits (arms must be away from the body)", ["lats", "chest", "back"]],
  waist: ["Waist width", "torso width just above the hips", ["waist"]],
  vtaper: ["V-taper", "shoulder width / waist width", []],
  arm: ["Upper arm", "upper-arm thickness at the biceps (bigger side)", ["arm", "arms", "bicep", "biceps", "upper arm"]],
  forearm: ["Forearm", "forearm thickness near the elbow (bigger side)", ["forearm", "forearms"]],
};
export const RATIO_NAMES = Object.keys(DEFINITIONS).filter((n) => n !== "vtaper");

const FRONT = ["selfie_front_left", "selfie_front_right"];
const FLEX = ["selfie_flex_left", "selfie_flex_right"];
export const PREFERRED_POSES: Record<string, string[]> = {
  shoulders: [...FRONT, "front_relaxed", "front_double_bicep", ...FLEX, "front_lat_spread"],
  lats: ["front_lat_spread", "front_double_bicep", ...FLEX, "back_double_bicep"],
  waist: [...FRONT, "front_relaxed", "front_double_bicep", "front_lat_spread", ...FLEX],
  vtaper: [...FRONT, "front_relaxed", "front_double_bicep", "front_lat_spread", ...FLEX],
  arm: [...FLEX, "front_double_bicep", "back_double_bicep", "selfie_side_90_left", "selfie_side_90_right"],
  forearm: ["front_relaxed", "front_double_bicep", ...FLEX, ...FRONT, "selfie_side_down_left", "selfie_side_down_right"],
};

// ----------------------------------------------------------------------------- mask io

/** Boolean body mask: data[y * width + x] = 1 inside the outline. */
export interface BoolMask {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Stored mask PNG -> boolean grid (gray >= 128, like load_mask). */
export async function loadMask(photoId: number): Promise<BoolMask | null> {
  const b = await blobs.get(`mask/${photoId}`);
  if (!b) return null;
  return decodeMaskPng(b);
}

export async function decodeMaskPng(b: Blob): Promise<BoolMask> {
  const bmp = await createImageBitmap(b, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const w = bmp.width;
  const h = bmp.height;
  const c = makeCanvas(w, h);
  const g = c.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  g.drawImage(bmp, 0, 0);
  bmp.close();
  const px = g.getImageData(0, 0, w, h).data;
  const data = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < data.length; i++, j += 4) data[i] = px[j] >= 128 ? 1 : 0;
  c.width = 1;
  return { data, width: w, height: h };
}

// ----------------------------------------------------------------------------- geometry

type V2 = [number, number];
const xy = (p: { x_px: number; y_px: number }): V2 => [p.x_px, p.y_px];
const sub = (a: V2, b: V2): V2 => [a[0] - b[0], a[1] - b[1]];
const add = (a: V2, b: V2): V2 => [a[0] + b[0], a[1] + b[1]];
const mul = (a: V2, s: number): V2 => [a[0] * s, a[1] * s];
const dot = (a: V2, b: V2) => a[0] * b[0] + a[1] * b[1];
const nrm = (a: V2) => Math.sqrt(a[0] * a[0] + a[1] * a[1]);

/** Python's round() to an int: half to even. */
export function roundHalfEven(x: number): number {
  const r = Math.round(x);
  if (Math.abs(x - Math.trunc(x)) === 0.5) return 2 * Math.round(x / 2);
  return r;
}

export interface Run {
  a: V2;
  b: V2;
  length: number;
  touches_edge: boolean;
}

/**
 * Contiguous mask run through `center` along +-`direction` (original px). `sx, sy` map original
 * px -> mask px. Gaps up to `gap` mask px are bridged.
 */
export function scan(mask: BoolMask, sx: number, sy: number, center: V2, direction: V2, maxLen: number, gap = 2): Run | null {
  const { width: w, height: h, data } = mask;
  const n = nrm(direction) || 1.0;
  const d: V2 = [direction[0] / n, direction[1] / n];
  const step = 1.0 / Math.max(sx, sy);
  const [cx, cy] = center;
  const mx = roundHalfEven(cx * sx);
  const my = roundHalfEven(cy * sy);
  if (!(mx >= 0 && mx < w && my >= 0 && my < h) || !data[my * w + mx]) return null;
  const ends: V2[] = [];
  let edge = false;
  for (const sign of [1.0, -1.0]) {
    let t = 0.0;
    let miss = 0;
    let lastIn = 0.0;
    let broke = false;
    while (t < maxLen) {
      t += step;
      const x = cx + sign * d[0] * t;
      const y = cy + sign * d[1] * t;
      const ix = roundHalfEven(x * sx);
      const iy = roundHalfEven(y * sy);
      if (!(ix >= 0 && ix < w && iy >= 0 && iy < h)) {
        edge = true;
        broke = true;
        break;
      }
      if (data[iy * w + ix]) {
        lastIn = t;
        miss = 0;
      } else {
        miss += 1;
        if (miss > gap) {
          broke = true;
          break;
        }
      }
    }
    if (!broke) edge = true; // ran to max_len: not a closed run
    ends.push(add(center, mul(d, sign * lastIn)));
  }
  return { a: ends[0], b: ends[1], length: nrm(sub(ends[0], ends[1])), touches_edge: edge };
}

/** Where segment p-q crosses the line {origin + up*level + perp*s}; null if it doesn't. */
function segmentCross(p: V2, q: V2, origin: V2, up: V2, level: number): V2 | null {
  const hp = dot(sub(p, origin), up);
  const hq = dot(sub(q, origin), up);
  if ((hp - level) * (hq - level) > 0 || hp === hq) return null;
  const t = (level - hp) / (hq - hp);
  return add(p, mul(sub(q, p), t));
}

export type MeasureItem = Record<string, unknown> & { valid: boolean };
export interface MeasureResult {
  torso_px: number | null;
  items: Record<string, MeasureItem>;
  reason?: string;
}

/** All measurements for one photo. Points are in original px of the un-flipped image. */
export function measure(points: PointsDict, mask: BoolMask, imageW: number, imageH: number): MeasureResult {
  const need = ["left_shoulder", "right_shoulder", "left_hip", "right_hip"];
  if (need.some((n) => points[n].visibility < VIS)) return { torso_px: null, items: {}, reason: "shoulders or hips not visible" };
  const sx = mask.width / imageW;
  const sy = mask.height / imageH;
  const [ls, rs, lh, rh] = need.map((n) => xy(points[n]));
  const sm: V2 = [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2];
  const hm: V2 = [(lh[0] + rh[0]) / 2, (lh[1] + rh[1]) / 2];
  const T = nrm(sub(sm, hm));
  if (T < 20) return { torso_px: T, items: {}, reason: "person too small in the frame" };
  const up: V2 = [(sm[0] - hm[0]) / T, (sm[1] - hm[1]) / T];
  const perp: V2 = [-up[1], up[0]];
  const items: Record<string, MeasureItem> = {};

  const put = (name: string, run: Run | null, valid: boolean, why = "") => {
    if (run === null) {
      items[name] = { valid: false, why: why || "not on the body outline" };
      return;
    }
    const ok = Boolean(valid && !run.touches_edge);
    items[name] = {
      valid: ok,
      ratio: pyRound(run.length / T, 4),
      px: pyRound(run.length, 1),
      line: [run.a.map((v) => pyRound(v, 1)), run.b.map((v) => pyRound(v, 1))],
      ...(ok ? {} : { why: why || "runs off the photo" }),
    };
  };

  const arms: Record<string, [V2, V2, V2]> = {};
  for (const side of ["left", "right"]) arms[side] = [xy(points[`${side}_shoulder`]), xy(points[`${side}_elbow`]), xy(points[`${side}_wrist`])];

  const torsoWidth = (name: string, level: number, whyMerge: string) => {
    const c = sub(sm, mul(up, level * T));
    const run = scan(mask, sx, sy, c, perp, 1.6 * T);
    if (run === null) {
      put(name, null, false);
      return;
    }
    let valid = true;
    for (const [s_, e_, w_] of Object.values(arms)) {
      for (const [p, q] of [
        [s_, e_],
        [e_, w_],
      ] as [V2, V2][]) {
        const x = segmentCross(p, q, sm, up, -level * T);
        if (x === null) continue;
        const armOff = Math.abs(dot(sub(x, c), perp));
        const end = dot(sub(run.a, c), perp) * dot(sub(x, c), perp) > 0 ? run.a : run.b;
        if (Math.abs(dot(sub(end, c), perp)) > armOff - 0.05 * T) valid = false;
      }
    }
    put(name, run, valid, whyMerge);
  };

  // shoulders: widest run across the delts, ends must stay close to the joints
  let best: Run | null = null;
  for (const level of [0.04, 0.08, 0.12, 0.16]) {
    const c = sub(sm, mul(up, level * T));
    const run = scan(mask, sx, sy, c, perp, 1.6 * T);
    if (run !== null && (best === null || run.length > best.length)) best = run;
  }
  if (best !== null) {
    const half = nrm(sub(ls, rs)) / 2;
    const reach = Math.max(Math.abs(dot(sub(best.a, sm), perp)), Math.abs(dot(sub(best.b, sm), perp)));
    put("shoulders", best, reach <= half + 0.25 * T, "an arm is raised along the shoulder line");
  } else put("shoulders", null, false);

  torsoWidth("lats", 0.3, "arms are touching the torso at armpit level");
  torsoWidth("waist", 0.82, "arms or hands are touching the waist");

  const sh = items.shoulders ?? ({} as MeasureItem);
  const wa = items.waist ?? ({} as MeasureItem);
  if (sh.valid && wa.valid && (wa.px as number) > 0) items.vtaper = { valid: true, ratio: pyRound((sh.px as number) / (wa.px as number), 4) };
  else items.vtaper = { valid: false, why: "needs valid shoulder and waist widths" };

  const elbowAngle = (side: string) => {
    const [s_, e_, w_] = arms[side];
    const v1 = sub(s_, e_);
    const v2 = sub(w_, e_);
    const n = nrm(v1) * nrm(v2);
    return n < 1e-9 ? 180.0 : (Math.acos(Math.min(1, Math.max(-1, dot(v1, v2) / n))) * 180) / Math.PI;
  };

  const clearOfTorso = (run: Run): boolean => {
    const midp: V2 = [(run.a[0] + run.b[0]) / 2, (run.a[1] + run.b[1]) / 2];
    const level = dot(sub(midp, sm), up);
    if (level > 0.05 * T) return true;
    const m = add(sm, mul(up, level));
    const sgn = Math.sign(dot(sub(midp, m), perp)) || 1.0;
    const inner = Math.min(Math.abs(dot(sub(run.a, m), perp)), Math.abs(dot(sub(run.b, m), perp)));
    const trun = scan(mask, sx, sy, m, perp, 1.6 * T);
    if (trun === null) return true;
    const torsoEdge = Math.max(dot(sub(trun.a, m), perp) * sgn, dot(sub(trun.b, m), perp) * sgn);
    return torsoEdge < inner - 0.01 * T;
  };

  const limb = (name: string, a: string, b: string, fractions: number[], maxRatio: number, minBone: number, minElbow: number, needGap = false) => {
    const perSide: [string, Run, boolean][] = [];
    for (const side of ["left", "right"]) {
      const pa = xy(points[`${side}_${a}`]);
      const pb = xy(points[`${side}_${b}`]);
      if (Math.min(points[`${side}_${a}`].visibility, points[`${side}_${b}`].visibility) < VIS) continue;
      if (elbowAngle(side) < minElbow) continue;
      const bone = sub(pb, pa);
      const blen = nrm(bone);
      if (blen < minBone * T) continue;
      const n: V2 = [-bone[1] / blen, bone[0] / blen];
      let bestRun: Run | null = null;
      for (const f of fractions) {
        const run = scan(mask, sx, sy, add(pa, mul(bone, f)), n, maxRatio * 1.5 * T);
        if (run !== null && (bestRun === null || run.length > bestRun.length)) bestRun = run;
      }
      if (bestRun === null) continue;
      const ok = bestRun.length <= maxRatio * T && !bestRun.touches_edge && (!needGap || clearOfTorso(bestRun));
      perSide.push([side, bestRun, ok]);
    }
    const good = perSide.filter((x) => x[2]);
    const argmax = (xs: [string, Run, boolean][]) => xs.reduce((m, x) => (x[1].length > m[1].length ? x : m));
    if (good.length) {
      const [side, run] = argmax(good);
      put(name, run, true);
      items[name].side = side;
    } else if (perSide.length) {
      put(name, argmax(perSide)[1], false, "limb is pressed against the body or another limb");
    } else items[name] = { valid: false, why: "limb not visible" };
  };

  limb("arm", "shoulder", "elbow", [0.45, 0.55, 0.65], 0.55, 0.3, 0.0);
  limb("forearm", "elbow", "wrist", [0.2, 0.3, 0.4], 0.38, 0.35, 70.0, true);
  return { torso_px: pyRound(T, 1), items };
}

// ----------------------------------------------------------------------------- job

export async function computeForPhoto(photo: PhotoRow, opts: { redetect?: boolean } = {}): Promise<PhotoMeasurementRow | null> {
  const redetect = opts.redetect ?? true;
  const raw = loadRaw(photo.id);
  if (!raw || !raw.detected) return null;
  let mask = await loadMask(photo.id);
  if (mask === null && redetect) mask = await detectMask(photo);
  const pm: PhotoMeasurementRow = db.get("measurements", photo.id) ?? {
    photo_id: photo.id,
    version: 1,
    torso_px: null,
    data: {},
    computed_at: now(),
  };
  if (mask === null) {
    pm.data = { reason: "no body outline available" };
    pm.torso_px = null;
  } else {
    const res = measure(pointsDict(raw), mask, raw.image_w, raw.image_h);
    pm.data = res.reason ? { reason: res.reason } : res.items;
    pm.torso_px = res.torso_px;
  }
  pm.version = MEASURE_VERSION;
  pm.computed_at = now();
  db.put("measurements", pm);
  return pm;
}

/** Re-run the pose model only to get the outline (photos extracted before masks existed). */
async function detectMask(photo: PhotoRow): Promise<BoolMask | null> {
  const bmp = await decodePhoto(photo.id);
  let res;
  try {
    const small = resizeLongSide(bmp, 1280);
    res = await detectPoses(small as DetectInput, { numPoses: 1, masks: true });
    small.width = 1;
  } finally {
    bmp.close();
  }
  if (!res.poses.length || !res.masks[0]) return null;
  await saveMask(photo.id, res.masks[0]);
  return loadMask(photo.id);
}

registerJob("measure_photos", { lane: "cv", title: "Measure photos" }, async (ctx, params) => {
  const force = Boolean(params.force);
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const idSet = ids?.length ? new Set(ids) : null;
  const photos = db
    .where("photos", (p) => p.landmarks_status === "ok" && (!idSet || idSet.has(p.id)))
    .sort((a, b) => a.id - b.id);
  const todo: number[] = [];
  for (const p of photos) {
    const pm = db.get("measurements", p.id);
    if (force || idSet || !pm || pm.version !== MEASURE_VERSION) todo.push(p.id);
  }
  const total = todo.length;
  if (!total) return { message: "All photos are already measured", measured: 0 };
  ctx.progress(0, total, "Measuring");
  let valid = 0;
  let i = 0;
  for (const pid of todo) {
    i++;
    await ctx.checkCancelled();
    const p = db.get("photos", pid);
    if (p) {
      try {
        const pm = await computeForPhoto(p);
        if (pm && Object.values(pm.data ?? {}).some((v) => isObj(v) && v.valid)) valid++;
      } catch (e) {
        console.warn(`measure failed for ${pid}`, e);
      }
    }
    ctx.progress(i, total, `Measured ${i}/${total}`);
  }
  return { message: `Measured ${total} photos (${valid} with at least one usable measurement)`, measured: total };
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ----------------------------------------------------------------------------- series, smoothing, calibration

const addDays = (d: string, n: number) => {
  const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) + n * 86_400_000);
  return t.toISOString().slice(0, 10);
};

/** Centered rolling median over +-days/2 around each point (dates "YYYY-MM-DD", sorted). */
export function rollingMedian(points: [string, number][], days: number): [string, number][] {
  // Python: date +- timedelta(days=days/2) uses only the whole days (window [d-10, d+10] for 21 days)
  const half = Math.trunc(days / 2);
  const lo = -half;
  const hi = half;
  return points.map(([d]) => {
    const a = addDays(d, lo);
    const b = addDays(d, hi);
    const win = points.filter(([e]) => a <= e && e <= b).map(([, v]) => v);
    return [d, median(win)];
  });
}

export function tapeMetric(name: string) {
  const names = DEFINITIONS[name][2];
  if (!names.length) return null;
  return db.all("metrics").find((m) => names.includes(m.name.trim().toLowerCase())) ?? null;
}

/** Least-squares k for tape = k * ratio (through the origin). */
export function fitCalibration(pairs: [number, number][]): number | null {
  if (!pairs.length) return null;
  let den = 0;
  let num = 0;
  for (const [r, t] of pairs) {
    den += r * r;
    num += r * t;
  }
  return den > 0 ? num / den : null;
}

function dedupePairs(smooth: [string, number][], tape: [string, number][], windowDays: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [td, tv] of tape) {
    let best: [number, number] | null = null;
    for (const [d, v] of smooth) {
      const off = Math.abs(daysBetween(td, d));
      if (off <= windowDays && (best === null || off < best[0])) best = [off, v];
    }
    if (best !== null) out.push([best[1], tv]);
  }
  return out;
}

export function series(name: string, poseId: number | null, smoothDays: number, windowDays: number) {
  if (!(name in DEFINITIONS)) throw new RangeError(name);
  const photos = db
    .where("photos", (p) => p.taken_at !== null && !p.excluded && (!poseId || p.pose_category_id === poseId) && !!db.get("measurements", p.id))
    .sort(byTakenAt);
  const raw: [string, number, number][] = [];
  for (const p of photos) {
    const it = db.get("measurements", p.id)!.data?.[name];
    if (isObj(it) && it.valid) raw.push([isoDate(p.taken_at!), it.ratio as number, p.id]);
  }
  const pts: [string, number][] = raw.map(([d, v]) => [d, v]);
  const smooth = pts.length ? rollingMedian(pts, smoothDays) : [];
  const out: Record<string, unknown> & { points: Record<string, unknown>[]; smooth: Record<string, unknown>[] } = {
    name,
    label: DEFINITIONS[name][0],
    description: DEFINITIONS[name][1],
    pose_id: poseId,
    points: raw.map(([d, v, pid]) => ({ photo_id: pid, date: d, ratio: v })),
    smooth: smooth.map(([d, v]) => ({ date: d, ratio: pyRound(v, 4) })),
    calibration: null,
    tape_metric_names: [...DEFINITIONS[name][2]],
  };
  const m = tapeMetric(name);
  if (m && smooth.length) {
    const tape: [string, number][] = db
      .where("metric_entries", (e) => e.metric_id === m.id)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id))
      .map((e) => [e.date, e.value]);
    const pairs = dedupePairs(smooth, tape, windowDays);
    const k = fitCalibration(pairs);
    if (k !== null) {
      const resid = pairs.filter(([, t]) => t).map(([r, t]) => Math.abs(k * r - t) / t);
      out.calibration = {
        metric_id: m.id,
        metric: m.name,
        unit: m.unit,
        k: pyRound(k, 4),
        pairs: pairs.length,
        mean_abs_error_pct: resid.length ? pyRound((100 * resid.reduce((a, b) => a + b, 0)) / resid.length, 1) : null,
      };
      for (const row of out.points) row.value = pyRound(k * (row.ratio as number), 2);
      for (const row of out.smooth) row.value = pyRound(k * (row.ratio as number), 2);
    }
  }
  return out;
}

/** Per measurement: valid counts per pose category, and the best category to chart by default. */
export function summary() {
  const catRows = db.all("categories");
  const cats = new Map(catRows.map((c) => [c.id, c.name]));
  const keys = new Map(catRows.map((c) => [c.id, c.rule_key]));
  const counts: Record<string, Map<number, number>> = {};
  for (const n of Object.keys(DEFINITIONS)) counts[n] = new Map();
  for (const pm of db.all("measurements")) {
    const p = db.get("photos", pm.photo_id);
    if (!p) continue;
    for (const n of Object.keys(DEFINITIONS)) {
      const it = pm.data?.[n];
      if (isObj(it) && it.valid && p.pose_category_id) counts[n].set(p.pose_category_id, (counts[n].get(p.pose_category_id) ?? 0) + 1);
    }
  }
  return Object.entries(DEFINITIONS).map(([n, [label, desc, tape]]) => {
    let per = [...counts[n].entries()].map(([k, v]) => ({ pose_id: k, pose: cats.get(k) ?? "?", count: v }));
    per.sort((a, b) => b.count - a.count);
    const pref = PREFERRED_POSES[n] ?? [];
    const rank = (row: { pose_id: number; count: number }): [number, number, number] => {
      const key = keys.get(row.pose_id) ?? null;
      const inPref = key !== null && pref.includes(key);
      return [inPref && row.count >= 5 ? 0 : 1, inPref ? pref.indexOf(key!) : 99, -row.count];
    };
    per = per.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
    });
    return { name: n, label, description: desc, tape_metric_names: [...tape], by_pose: per, default_pose_id: per.length ? per[0].pose_id : null };
  });
}

export function frameValues(photoIds: number[]): Map<number, Record<string, number>> {
  const out = new Map<number, Record<string, number>>();
  for (const pid of photoIds) {
    const pm = db.get("measurements", pid);
    if (!pm) continue;
    const vals: Record<string, number> = {};
    for (const [n, v] of Object.entries(pm.data ?? {})) if (isObj(v) && v.valid) vals[n] = v.ratio as number;
    out.set(pid, vals);
  }
  return out;
}

/** Preview with the body outline tinted and each measurement line drawn (green valid, red rejected). */
export async function overlay(photo: PhotoRow, pm: PhotoMeasurementRow | null | undefined, longSide = 1280): Promise<Blob> {
  const bmp = await decodePhoto(photo.id);
  let small: AnyCanvas;
  try {
    small = resizeLongSide(bmp, longSide);
  } finally {
    bmp.close();
  }
  const W = small.width;
  const H = small.height;
  const f = W / Math.max(1, photo.width);
  const g0 = ctx2d(small);
  const maskBlob = await blobs.get(`mask/${photo.id}`);
  if (maskBlob) {
    const mb = await decode(maskBlob);
    const mc = makeCanvas(W, H);
    const mg = mc.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
    mg.drawImage(mb, 0, 0, W, H);
    mb.close();
    const mk = mg.getImageData(0, 0, W, H).data;
    const im = g0.getImageData(0, 0, W, H);
    const px = im.data;
    for (let j = 0; j < px.length; j += 4) {
      if (mk[j] > 127) {
        px[j] = Math.floor(px[j] * 0.65 + 40 * 0.35);
        px[j + 1] = Math.floor(px[j + 1] * 0.65 + 110 * 0.35);
        px[j + 2] = Math.floor(px[j + 2] * 0.65 + 255 * 0.35);
      }
    }
    g0.putImageData(im, 0, 0);
    mc.width = 1;
  }
  const out = makeCanvas(W, H);
  const g = ctx2d(out);
  if (photo.flip_horizontal) g.setTransform(-1, 0, 0, 1, W, 0);
  g.drawImage(small as CanvasImageSource, 0, 0);
  g.setTransform(1, 0, 0, 1, 0, 0);
  small.width = 1;
  const X = (x: number) => (photo.flip_horizontal ? W - x * f : x * f);
  const w = Math.max(2, Math.round(W / 300));
  g.font = `${Math.max(12, 5 * w)}px sans-serif`;
  g.textBaseline = "top";
  for (const [name, it] of Object.entries(pm?.data ?? {})) {
    if (!isObj(it) || !("line" in it)) continue;
    const [[x1, y1], [x2, y2]] = it.line as [[number, number], [number, number]];
    const col = it.valid ? "rgb(52,211,153)" : "rgb(248,113,113)";
    g.strokeStyle = col;
    g.fillStyle = col;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(X(x1), y1 * f);
    g.lineTo(X(x2), y2 * f);
    g.stroke();
    for (const [x, y] of [
      [x1, y1],
      [x2, y2],
    ]) {
      g.beginPath();
      g.arc(X(x), y * f, 2 * w, 0, 2 * Math.PI);
      g.fill();
    }
    const tx = Math.max(X(x1), X(x2)) + 3 * w;
    g.fillText(DEFINITIONS[name]?.[0] ?? name, Math.min(tx, W - 60), ((y1 + y2) / 2) * f - 6 * w);
  }
  const blob = await toJpeg(out, 0.85);
  out.width = 1;
  return blob;
}
