/**
 * Face group (port of services/face_view.py): a face close-up per photo, aligned so the eyes
 * and mouth land in the same spots (720 x 720), for a face time-lapse across every pose type.
 *
 * Visible check: CLIP on two crops of the aligned close-up, the face centre (face vs. phone /
 * flash) and the mouth and chin (mouth vs. phone / fingers); the lower probability wins.
 * Manual overrides (face_source = "manual") are never overwritten.
 */
import { blobs, daysBetween, db, now, type PhotoRow } from "../db";
import type { JobContext } from "../jobs";
import { apiPath } from "../router";
import { loadSettings } from "../settings";
import { round4, visibleInRange } from "./abs_view";
import { BG_RGB, photoRaster, saveRasterJpeg, verOf } from "./ai_common";
import { positiveProbability } from "./clip";
import { mid, norm, solveTwoPoint, sub, xy, type Transform, type Vec } from "./geom";
import { loadForPhoto, pointsDict, type PointsDict } from "./landmarks";
import { crop, flipH, pyRound, warpWithPreshrink, type Raster } from "./raster";
import { statsForDates } from "./stats";

export const FACE_VERSION = 1;
export const CANVAS = 720;
export const EYE_Y = 0.42;
export const MOUTH_Y = 0.62;
export const FACE_POINTS = ["left_eye", "right_eye", "nose", "mouth_left", "mouth_right"];
export const MIN_EYE_MOUTH_PX = 12;

export const CENTER_BOX = [0.293, 0.313, 0.707, 0.727];
export const MOUTH_BOX = [0.324, 0.488, 0.676, 0.781];
export const CENTER_POSITIVE = ["a man's face", "a person's eyes, nose and mouth", "a close-up of a face"];
export const CENTER_NEGATIVE = ["a black smartphone", "a phone", "a hand holding a phone", "a bright camera flash", "a blurry dark photo"];
export const MOUTH_POSITIVE = ["a man's mouth and chin", "lips and a mustache", "the lower half of a face"];
export const MOUTH_NEGATIVE = ["a black smartphone", "a phone case", "a hand holding a phone", "fingers", "a camera flash"];

export const faceKey = (id: number) => `face/${id}`;

const eyeMid = (pts: PointsDict) => mid(xy(pts.left_eye), xy(pts.right_eye));
const mouthMid = (pts: PointsDict) => mid(xy(pts.mouth_left), xy(pts.mouth_right));

export function facePointsOk(pts: PointsDict): boolean {
  if (FACE_POINTS.some((n) => !pts[n] || pts[n].visibility < 0.5)) return false;
  return norm(sub(mouthMid(pts), eyeMid(pts))) >= MIN_EYE_MOUTH_PX;
}

export function closeupTransform(pts: PointsDict): Transform {
  return solveTwoPoint(eyeMid(pts), mouthMid(pts), [CANVAS / 2, EYE_Y * CANVAS] as Vec, [CANVAS / 2, MOUTH_Y * CANVAS] as Vec);
}

/** The aligned close-up of an (already flipped when needed) image. */
export function closeupRaster(img: Raster, pts: PointsDict): Raster {
  const tr = closeupTransform(pts);
  return warpWithPreshrink(img, tr.matrix(), tr.scale, CANVAS, CANVAS, BG_RGB);
}

/** A fractional box of an image (Pillow crop with Python rounding). */
export function box(im: Raster, frac: number[]): Raster {
  return crop(im, pyRound(frac[0] * im.w), pyRound(frac[1] * im.h), pyRound(frac[2] * im.w), pyRound(frac[3] * im.h));
}

/** Render, store and return the close-up (flip applied like everywhere else). */
export async function renderCloseup(photo: PhotoRow, pts: PointsDict): Promise<Raster> {
  let img = await photoRaster(photo.id);
  if (photo.flip_horizontal) img = flipH(img);
  const out = closeupRaster(img, pts);
  await saveRasterJpeg(faceKey(photo.id), out, 0.9);
  return out;
}

export async function ensureCloseup(p: PhotoRow): Promise<boolean> {
  const data = loadForPhoto(p);
  if (!data || !data.detected) return false;
  const pts = pointsDict(data);
  if (!facePointsOk(pts)) return false;
  await renderCloseup(p, pts);
  return true;
}

export async function jobDetectFaces(ctx: JobContext, params: Record<string, unknown>) {
  const force = !!params.force;
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const idSet = ids?.length ? new Set(ids) : null;
  const todo = db
    .where(
      "photos",
      (p) => p.landmarks_status === "ok" && (idSet ? idSet.has(p.id) : force || p.face_score === null || p.face_version !== FACE_VERSION),
    )
    .map((p) => p.id)
    .sort((a, b) => a - b);
  const total = todo.length;
  if (!total) return { message: "All photos already checked for faces", checked: 0 };
  ctx.progress(0, total, "Loading image model");
  let found = 0;
  for (let i = 0; i < total; i += 16) {
    await ctx.checkCancelled();
    const threshold = loadSettings().face_threshold;
    const photos: PhotoRow[] = [];
    const centers: Raster[] = [];
    const mouths: Raster[] = [];
    for (const pid of todo.slice(i, i + 16)) {
      await ctx.checkCancelled();
      const p = db.get("photos", pid);
      if (!p) continue;
      const data = loadForPhoto(p);
      const pts = data && data.detected ? pointsDict(data) : null;
      if (!pts || !facePointsOk(pts)) {
        p.face_score = 0;
        p.face_version = FACE_VERSION;
        if (p.face_source !== "manual") {
          p.face_visible = false;
          p.face_source = "auto";
        }
        db.put("photos", p);
        continue;
      }
      let im: Raster;
      try {
        im = await renderCloseup(p, pts);
      } catch (e) {
        console.warn(`face close-up failed for ${p.id}`, e);
        continue;
      }
      photos.push(p);
      centers.push(box(im, CENTER_BOX));
      mouths.push(box(im, MOUTH_BOX));
    }
    if (photos.length) {
      const cSc = await positiveProbability(centers, CENTER_POSITIVE, CENTER_NEGATIVE);
      const mSc = await positiveProbability(mouths, MOUTH_POSITIVE, MOUTH_NEGATIVE);
      photos.forEach((p, j) => {
        const sc = Math.min(cSc[j], mSc[j]);
        p.face_score = round4(sc);
        p.face_version = FACE_VERSION;
        if (p.face_source !== "manual") {
          p.face_visible = sc >= threshold;
          p.face_source = "auto";
        }
        found += p.face_visible ? 1 : 0;
        p.updated_at = now();
        db.put("photos", p);
      });
    }
    const done = Math.min(total, i + 16);
    ctx.progress(done, total, `Checked ${done}/${total} · ${found} faces visible`);
  }
  return { message: `Checked ${total} photos: ${found} show the face`, checked: total, found };
}

/** The face time-lapse (same dict as face_view.sequence). */
export async function faceSequence(from?: string | null, to?: string | null) {
  const photos = visibleInRange("face_visible", from, to);
  const closeupKeys = new Set(await blobs.keys("face/"));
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
    let has = closeupKeys.has(faceKey(p.id));
    if (!has) {
      try {
        has = await ensureCloseup(p);
      } catch (e) {
        console.warn(`face close-up failed for ${p.id}`, e);
        has = false;
      }
      if (!has) missing++;
    }
    frames.push({
      id: p.id,
      taken_at: p.taken_at,
      days_since_start: daysBetween(first!.slice(0, 10), p.taken_at!.slice(0, 10)),
      aligned_url: has ? apiPath(`/photos/${p.id}/face?v=${verOf(p.updated_at)}`) : null,
      preview_url: apiPath(`/photos/${p.id}/preview`),
      flags: {},
      method: "face",
      stale: false,
      flip_horizontal: p.flip_horizontal,
      stats: st[i],
      measurements: {},
      pose_diff_pct: null,
      face_score: p.face_score,
      sleeves: p.sleeves,
    });
  }
  return {
    pose_category_id: -2,
    group: "face",
    canvas_w: CANVAS,
    canvas_h: CANVAS,
    reference_photo_id: null,
    frames,
    unaligned: missing,
    without_date: db.count("photos", (p) => p.face_visible === true && p.taken_at === null),
  };
}

export function faceSummary() {
  return {
    visible: db.count("photos", (p) => p.face_visible === true),
    checked: db.count("photos", (p) => p.face_score !== null),
    unchecked: db.count("photos", (p) => p.landmarks_status === "ok" && p.face_score === null),
  };
}
