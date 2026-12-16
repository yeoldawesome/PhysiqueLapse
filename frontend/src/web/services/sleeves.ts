/**
 * Sleeves (port of services/sleeves.py): does clothing cover the arms? Two CLIP checks, the
 * lower "bare arms" probability wins:
 * - the upper arm of the arm being shown, turned upright, everything outside a band around the
 *   arm painted gray;
 * - the whole person, turned upright (tank top / shirtless vs. t-shirt / hoodie / jacket).
 * Manual overrides (sleeves_source = "manual") are never overwritten.
 *
 * Like the desktop job, the crops are taken from the original as stored (not mirrored) with the
 * photo's landmarks as displayed (mirrored when flip_horizontal), so the scores match the desktop's.
 */
import { db, now, type PhotoRow } from "../db";
import type { JobContext } from "../jobs";
import { loadSettings } from "../settings";
import { round4 } from "./abs_view";
import { photoRaster } from "./ai_common";
import { positiveProbability } from "./clip";
import { mid, norm, sub, xy } from "./geom";
import { loadForPhoto, pointsDict, type PointsDict } from "./landmarks";
import { crop, resizeLongSidePIL, rotatePIL, warpAffineCv, type Raster } from "./raster";

export const SLEEVES_VERSION = 1;
export const ARM_N = 224;
export const ARM_BAND = 0.3;

export const ARM_POSITIVE = ["bare skin of a man's upper arm", "a bare muscular bicep", "a bare arm", "skin"];
export const ARM_NEGATIVE = ["a t-shirt sleeve", "a long sleeve shirt sleeve", "a hoodie sleeve", "fabric", "a sweater sleeve"];
export const PERSON_POSITIVE = ["a man wearing a sleeveless tank top", "a shirtless man", "a man in a sleeveless shirt with bare arms"];
export const PERSON_NEGATIVE = [
  "a man wearing a t-shirt",
  "a man wearing a hoodie",
  "a man wearing a long sleeve shirt",
  "a man wearing a jacket",
  "a man wearing a sweater",
];
const PERSON_POINTS = ["nose", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist", "left_hip", "right_hip"];
const GRAY: [number, number, number] = [128, 128, 128];

/** The arm being shown: wrist farther from the nose (the phone hand sits near the face). */
export function shownArm(pts: PointsDict): "left" | "right" {
  const n = xy(pts.nose);
  const dl = norm(sub(xy(pts.left_wrist), n));
  const dr = norm(sub(xy(pts.right_wrist), n));
  return dl > dr ? "left" : "right";
}

/** Upper arm turned upright (shoulder at the top), outside a band around it painted gray. */
export function armCrop(img: Raster, pts: PointsDict, side: "left" | "right"): Raster | null {
  const sh = pts[`${side}_shoulder`];
  const el = pts[`${side}_elbow`];
  if (sh.visibility < 0.5 || el.visibility < 0.5) return null;
  const a = xy(sh);
  const b = xy(el);
  const ua = norm(sub(b, a));
  if (ua < 15) return null;
  const N = ARM_N;
  const dstA = [N / 2, 0.08 * N];
  const dstB = [N / 2, 0.92 * N];
  const ds = sub(b, a);
  const dd = [dstB[0] - dstA[0], dstB[1] - dstA[1]];
  const sc = Math.hypot(dd[0], dd[1]) / Math.hypot(ds[0], ds[1]);
  const ang = Math.atan2(dd[1], dd[0]) - Math.atan2(ds[1], ds[0]);
  // float32 like the desktop's np.float32 matrix
  const f = Math.fround;
  const c = f(sc * Math.cos(ang));
  const s = f(sc * Math.sin(ang));
  const tx = f(dstA[0] - (c * a[0] - s * a[1]));
  const ty = f(dstA[1] - (s * a[0] + c * a[1]));
  const arr = warpAffineCv(img, [c, -s, tx, s, c, ty], N, N, GRAY);
  const half = Math.trunc(ARM_BAND * 0.84 * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (x < N / 2 - half || x >= N / 2 + half) {
        const q = (y * N + x) * 4;
        arr.data[q] = arr.data[q + 1] = arr.data[q + 2] = 128;
      }
    }
  }
  return arr;
}

/** The whole person, rotated upright about the hips when the photo is tilted. */
export function personCrop(img: Raster, pts: PointsDict): Raster | null {
  let P = PERSON_POINTS.filter((n) => pts[n].visibility >= 0.3).map((n) => xy(pts[n]));
  if (P.length < 4) return null;
  const sm = mid(xy(pts.left_shoulder), xy(pts.right_shoulder));
  const hm = mid(xy(pts.left_hip), xy(pts.right_hip));
  const v = sub(sm, hm);
  const ang = (Math.atan2(v[0], -v[1]) * 180) / Math.PI; // 0 when upright
  const rotate = Math.abs(ang) > 10;
  if (rotate) {
    const t = (ang * Math.PI) / 180;
    const cs = Math.cos(t);
    const sn = Math.sin(t);
    P = P.map(([x, y]) => {
      const dx = x - hm[0];
      const dy = y - hm[1];
      return [cs * dx + sn * dy + hm[0], -sn * dx + cs * dy + hm[1]];
    });
  }
  const xs = P.map((p) => p[0]);
  const ys = P.map((p) => p[1]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const pad = 0.15 * Math.max(x1 - x0, y1 - y0);
  const box: [number, number, number, number] = [
    Math.trunc(Math.max(0, x0 - pad)),
    Math.trunc(Math.max(0, y0 - pad)),
    Math.trunc(Math.min(img.w, x1 + pad)),
    Math.trunc(Math.min(img.h, y1 + pad)),
  ];
  if (box[2] - box[0] < 10 || box[3] - box[1] < 10) return null;
  return rotate ? rotatePIL(img, ang, hm[0], hm[1], GRAY, box) : crop(img, ...box);
}

export function cropsFor(img: Raster, pts: PointsDict): [Raster | null, Raster | null] {
  const side = shownArm(pts);
  const other = side === "left" ? "right" : "left";
  const arm = armCrop(img, pts, side) ?? armCrop(img, pts, other);
  const person = personCrop(img, pts);
  return [arm, person ? resizeLongSidePIL(person, 448) : null];
}

export async function jobDetectSleeves(ctx: JobContext, params: Record<string, unknown>) {
  const force = !!params.force;
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const idSet = ids?.length ? new Set(ids) : null;
  const todo = db
    .where(
      "photos",
      (p) => p.landmarks_status === "ok" && (idSet ? idSet.has(p.id) : force || p.sleeves_score === null || p.sleeves_version !== SLEEVES_VERSION),
    )
    .map((p) => p.id)
    .sort((a, b) => a - b);
  const total = todo.length;
  if (!total) return { message: "All photos already checked for sleeves", checked: 0 };
  ctx.progress(0, total, "Loading image model");
  let found = 0;
  for (let i = 0; i < total; i += 16) {
    await ctx.checkCancelled();
    const threshold = loadSettings().sleeves_threshold;
    const arms: (Raster | null)[] = [];
    const persons: (Raster | null)[] = [];
    const photos: PhotoRow[] = [];
    for (const pid of todo.slice(i, i + 16)) {
      await ctx.checkCancelled();
      const p = db.get("photos", pid);
      if (!p) continue;
      const data = loadForPhoto(p);
      if (!data || !data.detected) continue;
      const pts = pointsDict(data);
      let arm: Raster | null = null;
      let person: Raster | null = null;
      try {
        [arm, person] = cropsFor(await photoRaster(p.id), pts);
      } catch (e) {
        console.warn(`[sleeves] photo ${pid} unreadable`, e);
      }
      photos.push(p);
      arms.push(arm);
      persons.push(person);
    }
    const armImgs = arms.filter((a): a is Raster => a !== null);
    const personImgs = persons.filter((a): a is Raster => a !== null);
    const armSc = armImgs.length ? await positiveProbability(armImgs, ARM_POSITIVE, ARM_NEGATIVE) : [];
    const personSc = personImgs.length ? await positiveProbability(personImgs, PERSON_POSITIVE, PERSON_NEGATIVE) : [];
    let ai = 0;
    let pi = 0;
    for (let j = 0; j < photos.length; j++) {
      const p = photos[j];
      const scores: number[] = [];
      if (arms[j]) scores.push(armSc[ai++]);
      if (persons[j]) scores.push(personSc[pi++]);
      const bare = scores.length ? Math.min(...scores) : 1.0; // nothing to look at: do not hide the photo
      p.sleeves_score = round4(bare);
      p.sleeves_version = SLEEVES_VERSION;
      if (p.sleeves_source !== "manual") {
        p.sleeves = bare < threshold;
        p.sleeves_source = "auto";
      }
      found += p.sleeves ? 1 : 0;
      p.updated_at = now();
      db.put("photos", p);
    }
    const done = Math.min(total, i + 16);
    ctx.progress(done, total, `Checked ${done}/${total} · ${found} with sleeves`);
  }
  return { message: `Checked ${total} photos: ${found} have sleeves covering the arms`, checked: total, found };
}

export function sleevesSummary() {
  return {
    sleeves: db.count("photos", (p) => p.sleeves === true),
    checked: db.count("photos", (p) => p.sleeves_score !== null),
    unchecked: db.count("photos", (p) => p.landmarks_status === "ok" && p.sleeves_score === null),
  };
}
