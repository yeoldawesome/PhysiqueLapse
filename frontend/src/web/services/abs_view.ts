/**
 * Abs group (port of services/abs_view.py): which photos show visible abs, plus a torso
 * close-up per photo aligned for an abs time-lapse across all pose types.
 *
 * Detection: CLIP zero-shot on a crop of the torso (shoulders to just below the hips). The user
 * can override per photo (abs_source = "manual"), which detection never overwrites.
 * Close-up: a rigid move putting the shoulder midpoint and hip midpoint at fixed spots on a
 * 1080 x 1080 canvas.
 */
import { blobs, daysBetween, db, now, type PhotoRow } from "../db";
import { toJpeg, warpAffine } from "../imaging";
import type { JobContext } from "../jobs";
import { apiPath } from "../router";
import { loadSettings } from "../settings";
import { BG_RGB, photoRaster, verOf } from "./ai_common";
import { positiveProbability } from "./clip";
import { mid, norm, solveTwoPoint, sub, xy, type Transform, type Vec } from "./geom";
import { loadForPhoto, pointsDict, type PointsDict } from "./landmarks";
import { decodePhoto } from "./pose";
import { crop, flipH, resizeLongSidePIL, type Raster } from "./raster";
import { statsForDates } from "./stats";

export const ABS_VERSION = 1;
export const CANVAS = 1080;
export const SHOULDER_Y = 0.1;
export const HIP_Y = 0.86;

export const POSITIVE = [
  "a shirtless man's bare stomach showing his abs",
  "a six pack of abdominal muscles",
  "a bare male torso with visible abs",
  "a shirtless male torso",
];
export const NEGATIVE = ["a man wearing a tank top", "a man wearing a t-shirt", "a torso covered by a shirt", "clothing", "a hoodie or jacket"];

const TORSO = ["left_shoulder", "right_shoulder", "left_hip", "right_hip"];

export const absKey = (id: number) => `abs/${id}`;

/** Axis-aligned crop around the torso (for scoring), or null. */
export function torsoCrop(img: Raster, pts: PointsDict): Raster | null {
  if (TORSO.some((n) => !pts[n] || pts[n].visibility < 0.5)) return null;
  const sm = mid(xy(pts.left_shoulder), xy(pts.right_shoulder));
  const hm = mid(xy(pts.left_hip), xy(pts.right_hip));
  const T = norm(sub(sm, hm));
  if (T < 20) return null;
  const c = mid(sm, hm);
  const half = 0.7 * T;
  const box = [
    Math.trunc(Math.max(0, c[0] - half)),
    Math.trunc(Math.max(0, sm[1] - 0.1 * T)),
    Math.trunc(Math.min(img.w, c[0] + half)),
    Math.trunc(Math.min(img.h, hm[1] + 0.2 * T)),
  ];
  if (box[2] - box[0] < 10 || box[3] - box[1] < 10) return null;
  return crop(img, box[0], box[1], box[2], box[3]);
}

export function closeupTransform(pts: PointsDict): Transform {
  const sm = mid(xy(pts.left_shoulder), xy(pts.right_shoulder));
  const hm = mid(xy(pts.left_hip), xy(pts.right_hip));
  return solveTwoPoint(sm, hm, [CANVAS / 2, SHOULDER_Y * CANVAS] as Vec, [CANVAS / 2, HIP_Y * CANVAS] as Vec);
}

/** Render and store the close-up (the photo's flip applied, like everywhere else). */
export async function renderCloseup(photo: PhotoRow, pts: PointsDict): Promise<void> {
  const bmp = await decodePhoto(photo.id);
  try {
    const out = warpAffine(bmp, closeupTransform(pts).matrix(), CANVAS, CANVAS, { flip: photo.flip_horizontal, bg: `rgb(${BG_RGB.join(",")})` });
    await blobs.put(absKey(photo.id), await toJpeg(out, 0.9));
  } finally {
    bmp.close?.();
  }
}

/** Render the close-up on demand (manual "abs visible" or a flip change). */
export async function ensureCloseup(p: PhotoRow): Promise<boolean> {
  const data = loadForPhoto(p);
  if (!data || !data.detected) return false;
  const pts = pointsDict(data);
  if (TORSO.some((n) => !pts[n] || pts[n].visibility < 0.5)) return false;
  await renderCloseup(p, pts);
  return true;
}

export async function jobDetectAbs(ctx: JobContext, params: Record<string, unknown>) {
  const force = !!params.force;
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const idSet = ids?.length ? new Set(ids) : null;
  const todo = db
    .where("photos", (p) => p.landmarks_status === "ok" && (idSet ? idSet.has(p.id) : force || p.abs_score === null || p.abs_version !== ABS_VERSION))
    .map((p) => p.id)
    .sort((a, b) => a - b);
  const total = todo.length;
  if (!total) return { message: "All photos already checked for abs", checked: 0 };
  ctx.progress(0, total, "Loading image model");
  const settings = loadSettings();
  let found = 0;
  for (let i = 0; i < total; i += 16) {
    await ctx.checkCancelled();
    const crops: Raster[] = [];
    const photos: PhotoRow[] = [];
    const ptsList: PointsDict[] = [];
    for (const pid of todo.slice(i, i + 16)) {
      await ctx.checkCancelled();
      const p = db.get("photos", pid);
      if (!p) continue; // deleted while the job was running
      const data = loadForPhoto(p);
      if (!data || !data.detected) continue;
      const pts = pointsDict(data);
      let c: Raster | null = null;
      try {
        let img = await photoRaster(p.id);
        if (p.flip_horizontal) img = flipH(img);
        c = torsoCrop(img, pts);
      } catch (e) {
        console.warn(`[abs] photo ${pid} unreadable`, e);
      }
      if (!c) {
        p.abs_score = 0;
        p.abs_version = ABS_VERSION;
        if (p.abs_source !== "manual") p.abs_visible = false;
        db.put("photos", p);
        continue;
      }
      crops.push(resizeLongSidePIL(c, 448));
      photos.push(p);
      ptsList.push(pts);
    }
    const scores = crops.length ? await positiveProbability(crops, POSITIVE, NEGATIVE) : [];
    for (let j = 0; j < photos.length; j++) {
      const p = photos[j];
      const sc = scores[j];
      p.abs_score = round4(sc);
      p.abs_version = ABS_VERSION;
      if (p.abs_source !== "manual") {
        p.abs_visible = sc >= settings.abs_threshold;
        p.abs_source = "auto";
      }
      if (p.abs_visible) {
        found++;
        try {
          await renderCloseup(p, ptsList[j]);
        } catch (e) {
          console.warn(`abs close-up failed for ${p.id}`, e);
        }
      }
      p.updated_at = now();
      db.put("photos", p);
    }
    const done = Math.min(total, i + 16);
    ctx.progress(done, total, `Checked ${done}/${total} · ${found} with visible abs`);
  }
  return { message: `Checked ${total} photos: ${found} show visible abs`, checked: total, found };
}

export const round4 = (x: number) => Math.round(x * 10000) / 10000;

/** Photos flagged visible with a date, in [from, to] (YYYY-MM-DD, inclusive), by taken_at. */
export function visibleInRange(flag: "abs_visible" | "face_visible", from?: string | null, to?: string | null): PhotoRow[] {
  return db
    .where(
      "photos",
      (p) =>
        p[flag] === true &&
        !p.excluded &&
        p.taken_at !== null &&
        (!from || p.taken_at.slice(0, 10) >= from) &&
        (!to || p.taken_at.slice(0, 10) <= to),
    )
    .sort((a, b) => (a.taken_at! < b.taken_at! ? -1 : a.taken_at! > b.taken_at! ? 1 : a.id - b.id));
}

/** The abs time-lapse (same dict as abs_view.sequence). */
export async function absSequence(from?: string | null, to?: string | null) {
  const photos = visibleInRange("abs_visible", from, to);
  const closeupKeys = new Set(await blobs.keys("abs/"));
  const first = photos[0]?.taken_at ?? null;
  const settings = loadSettings();
  const st = await statsForDates(
    photos.map((p) => p.taken_at!.slice(0, 10)),
    settings.stats_window_days,
    first ? first.slice(0, 10) : null,
  );
  const frames = [];
  let missing = 0;
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    let has = closeupKeys.has(absKey(p.id));
    if (!has) {
      try {
        has = await ensureCloseup(p);
      } catch (e) {
        console.warn(`abs close-up failed for ${p.id}`, e);
        has = false;
      }
      if (!has) missing++;
    }
    frames.push({
      id: p.id,
      taken_at: p.taken_at,
      days_since_start: daysBetween(first!.slice(0, 10), p.taken_at!.slice(0, 10)),
      aligned_url: has ? apiPath(`/photos/${p.id}/abs?v=${verOf(p.updated_at)}`) : null,
      preview_url: apiPath(`/photos/${p.id}/preview`),
      flags: {},
      method: "abs",
      stale: false,
      flip_horizontal: p.flip_horizontal,
      stats: st[i],
      measurements: {},
      pose_diff_pct: null,
      abs_score: p.abs_score,
      sleeves: p.sleeves,
    });
  }
  return {
    pose_category_id: -1,
    group: "abs",
    canvas_w: CANVAS,
    canvas_h: CANVAS,
    reference_photo_id: null,
    frames,
    unaligned: missing,
    without_date: db.count("photos", (p) => p.abs_visible === true && p.taken_at === null),
  };
}

export function absSummary() {
  return {
    visible: db.count("photos", (p) => p.abs_visible === true),
    checked: db.count("photos", (p) => p.abs_score !== null),
    unchecked: db.count("photos", (p) => p.landmarks_status === "ok" && p.abs_score === null),
  };
}
