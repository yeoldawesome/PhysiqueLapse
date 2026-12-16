/**
 * Every crop the fused AI checks (services/checks.ts) feed to CLIP, built from one decoded photo:
 * abs torso crop, sleeves arm + person crops, face close-up (+ centre/mouth boxes) and the
 * downscaled raster the face scan reads. Pure pixel code (no db, no DOM beyond canvas), so it runs
 * identically on a Web Worker (checks_crop_worker.ts) and on the page (the fallback).
 *
 * The geometry functions are copies of abs_view.torsoCrop, sleeves.{shownArm,armCrop,personCrop,
 * cropsFor} and face_view.{closeupRaster,box,facePointsOk}: those modules import the database and
 * the job runner, which a worker must not pull in. __tests__/checks_crop.test.ts asserts the copies
 * give the same pixels as the originals.
 */
import { getImageData, resizeLongSide } from "../imaging";
import { mid, norm, solveTwoPoint, sub, xy, type Vec } from "./geom";
import type { PointsDict } from "./landmarks";
import { crop, flipH, fromImageData, pyRound, resizeAreaCv, resizeLongSidePIL, rotatePIL, warpAffineCv, warpWithPreshrink, type Raster } from "./raster";

// ----------------------------------------------------------------------------- constants (as in the originals)
export const ANALYSE_LONG_SIDE = 1280; // people_core.ANALYSE_LONG_SIDE
const BG_RGB: [number, number, number] = [24, 24, 27]; // ai_common.BG_RGB
const TORSO = ["left_shoulder", "right_shoulder", "left_hip", "right_hip"];
const ARM_N = 224;
const ARM_BAND = 0.3;
const PERSON_POINTS = ["nose", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist", "left_hip", "right_hip"];
const GRAY: [number, number, number] = [128, 128, 128];
const FACE_CANVAS = 720;
const EYE_Y = 0.42;
const MOUTH_Y = 0.62;
const FACE_POINTS = ["left_eye", "right_eye", "nose", "mouth_left", "mouth_right"];
const MIN_EYE_MOUTH_PX = 12;
export const CENTER_BOX = [0.293, 0.313, 0.707, 0.727];
export const MOUTH_BOX = [0.324, 0.488, 0.676, 0.781];

// ----------------------------------------------------------------------------- abs
/** Torso box in image pixels (shoulders to just below the hips), or null. */
export function torsoBox(w: number, h: number, pts: PointsDict): [number, number, number, number] | null {
  if (TORSO.some((n) => !pts[n] || pts[n].visibility < 0.5)) return null;
  const sm = mid(xy(pts.left_shoulder), xy(pts.right_shoulder));
  const hm = mid(xy(pts.left_hip), xy(pts.right_hip));
  const T = norm(sub(sm, hm));
  if (T < 20) return null;
  const c = mid(sm, hm);
  const half = 0.7 * T;
  const box: [number, number, number, number] = [
    Math.trunc(Math.max(0, c[0] - half)),
    Math.trunc(Math.max(0, sm[1] - 0.1 * T)),
    Math.trunc(Math.min(w, c[0] + half)),
    Math.trunc(Math.min(h, hm[1] + 0.2 * T)),
  ];
  if (box[2] - box[0] < 10 || box[3] - box[1] < 10) return null;
  return box;
}
export const torsoCrop = (img: Raster, pts: PointsDict): Raster | null => {
  const b = torsoBox(img.w, img.h, pts);
  return b && crop(img, b[0], b[1], b[2], b[3]);
};
/** torsoCrop(flipH(img), pts) without flipping the whole image: crop the mirrored box, flip the crop. Pixel-identical. */
export function torsoCropOfFlipped(img: Raster, pts: PointsDict): Raster | null {
  const b = torsoBox(img.w, img.h, pts);
  return b && flipH(crop(img, img.w - b[2], b[1], img.w - b[0], b[3]));
}

// ----------------------------------------------------------------------------- sleeves
export function shownArm(pts: PointsDict): "left" | "right" {
  const n = xy(pts.nose);
  const dl = norm(sub(xy(pts.left_wrist), n));
  const dr = norm(sub(xy(pts.right_wrist), n));
  return dl > dr ? "left" : "right";
}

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

export function personCrop(img: Raster, pts: PointsDict): Raster | null {
  let P = PERSON_POINTS.filter((n) => pts[n].visibility >= 0.3).map((n) => xy(pts[n]));
  if (P.length < 4) return null;
  const sm = mid(xy(pts.left_shoulder), xy(pts.right_shoulder));
  const hm = mid(xy(pts.left_hip), xy(pts.right_hip));
  const v = sub(sm, hm);
  const ang = (Math.atan2(v[0], -v[1]) * 180) / Math.PI;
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

export function sleeveCrops(img: Raster, pts: PointsDict): [Raster | null, Raster | null] {
  const side = shownArm(pts);
  const other = side === "left" ? "right" : "left";
  const arm = armCrop(img, pts, side) ?? armCrop(img, pts, other);
  const person = personCrop(img, pts);
  return [arm, person ? resizeLongSidePIL(person, 448) : null];
}

// ----------------------------------------------------------------------------- face
const eyeMid = (pts: PointsDict) => mid(xy(pts.left_eye), xy(pts.right_eye));
const mouthMid = (pts: PointsDict) => mid(xy(pts.mouth_left), xy(pts.mouth_right));

export function facePointsOk(pts: PointsDict): boolean {
  if (FACE_POINTS.some((n) => !pts[n] || pts[n].visibility < 0.5)) return false;
  return norm(sub(mouthMid(pts), eyeMid(pts))) >= MIN_EYE_MOUTH_PX;
}

export function closeupRaster(img: Raster, pts: PointsDict): Raster {
  const tr = solveTwoPoint(eyeMid(pts), mouthMid(pts), [FACE_CANVAS / 2, EYE_Y * FACE_CANVAS] as Vec, [FACE_CANVAS / 2, MOUTH_Y * FACE_CANVAS] as Vec);
  return warpWithPreshrink(img, tr.matrix(), tr.scale, FACE_CANVAS, FACE_CANVAS, BG_RGB);
}

/**
 * closeupRaster(flipH(img), pts) without flipping the full-size image: the INTER_AREA pre-shrink
 * is exactly mirror-symmetric, so shrink first and flip the small result (bit-identical, tested).
 */
export function closeupRasterOfFlipped(img: Raster, pts: PointsDict): Raster {
  const tr = solveTwoPoint(eyeMid(pts), mouthMid(pts), [FACE_CANVAS / 2, EYE_Y * FACE_CANVAS] as Vec, [FACE_CANVAS / 2, MOUTH_Y * FACE_CANVAS] as Vec);
  if (tr.scale >= 0.95) return closeupRaster(flipH(img), pts);
  const f = Math.max(tr.scale, 1e-3) * 1.05;
  const sw = Math.max(1, pyRound(img.w * f));
  const sh = Math.max(1, pyRound(img.h * f));
  const small = flipH(resizeAreaCv(img, sw, sh));
  const m = tr.matrix();
  const fx = sw / img.w;
  const fy = sh / img.h;
  return warpAffineCv(small, [m[0] / fx, m[1] / fy, m[2], m[3] / fx, m[4] / fy, m[5]], FACE_CANVAS, FACE_CANVAS, BG_RGB);
}

export function box(im: Raster, frac: number[]): Raster {
  return crop(im, pyRound(frac[0] * im.w), pyRound(frac[1] * im.h), pyRound(frac[2] * im.w), pyRound(frac[3] * im.h));
}

// ----------------------------------------------------------------------------- one photo
export interface CropWant {
  abs: boolean;
  sleeves: boolean;
  face: boolean;
  /** build the downscaled raster for the face scan */
  people: boolean;
}
export type CropTag = "abs" | "armc" | "person" | "center" | "mouth";
export interface CropResult {
  crops: Raster[];
  tags: CropTag[];
  absZero: boolean;
  sleevesWanted: boolean;
  faceCloseup: Raster | null;
  /** the face-scan raster and bitmap-width / raster-width (see checks.prepare) */
  small: Raster | null;
  scale: number;
  /** false when a wanted check found the image or its points unusable (left as the main-thread path leaves it) */
  faceWanted: boolean;
  ms: { pixels: number; abs: number; sleeves: number; face: number };
}

/**
 * What checks.prepare() builds from one decoded photo. `flip`: the photo is mirrored in the app
 * (abs and face crops are taken from the mirrored image; sleeves from the stored one, like the desktop).
 * `pts` are the landmarks as displayed.
 */
export function buildCrops(bmp: ImageBitmap, want: CropWant, pts: PointsDict | null, flip: boolean): CropResult {
  const out: CropResult = { crops: [], tags: [], absZero: false, sleevesWanted: false, faceCloseup: null, small: null, scale: 1, faceWanted: false, ms: { pixels: 0, abs: 0, sleeves: 0, face: 0 } };
  const doAbs = want.abs && !!pts;
  const doSleeves = want.sleeves && !!pts;
  const doFace = want.face && !!pts && facePointsOk(pts);
  const needFull = doAbs || doSleeves || doFace;
  const t = () => performance.now();
  let t0 = t();
  let full: Raster | null = null;
  const long = Math.max(bmp.width, bmp.height);
  if (needFull || (want.people && long <= ANALYSE_LONG_SIDE)) full = fromImageData(getImageData(bmp));
  if (want.people) {
    if (long <= ANALYSE_LONG_SIDE) out.small = full;
    else {
      out.small = fromImageData(getImageData(resizeLongSide(bmp, ANALYSE_LONG_SIDE)));
      out.scale = bmp.width / out.small.w;
    }
  }
  out.ms.pixels = t() - t0;

  if (doAbs) {
    t0 = t();
    const c = pts && full ? (flip ? torsoCropOfFlipped(full, pts) : torsoCrop(full, pts)) : null;
    if (c) {
      out.crops.push(resizeLongSidePIL(c, 448));
      out.tags.push("abs");
    } else out.absZero = true;
    out.ms.abs = t() - t0;
  }
  if (doSleeves) {
    t0 = t();
    out.sleevesWanted = true;
    const [arm, person] = sleeveCrops(full!, pts!);
    if (arm) (out.crops.push(arm), out.tags.push("armc"));
    if (person) (out.crops.push(person), out.tags.push("person"));
    out.ms.sleeves = t() - t0;
  }
  if (doFace) {
    t0 = t();
    const closeup = flip ? closeupRasterOfFlipped(full!, pts!) : closeupRaster(full!, pts!);
    out.faceWanted = true;
    out.faceCloseup = closeup;
    out.crops.push(box(closeup, CENTER_BOX), box(closeup, MOUTH_BOX));
    out.tags.push("center", "mouth");
    out.ms.face = t() - t0;
  }
  return out;
}

/** Every distinct buffer in a result (for postMessage transfer). */
export function resultBuffers(r: CropResult): ArrayBuffer[] {
  const set = new Set<ArrayBuffer>();
  for (const x of [...r.crops, r.faceCloseup, r.small]) if (x) set.add(x.data.buffer as ArrayBuffer);
  return [...set];
}
