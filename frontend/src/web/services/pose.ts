/**
 * Pose detection in the page (port of services/pose_backend.py + the detection half of
 * services/landmarks.py): MediaPipe PoseLandmarker, IMAGE mode, the model variant chosen in
 * Settings (pose_model), GPU delegate with a CPU fallback. Model and WebAssembly come from this
 * app (public/models, public/mediapipe); nothing is fetched from Google.
 *
 * Note: MediaPipe's JavaScript API does not expose a landmark's `presence` (the desktop's Python
 * API does). We store visibility in its place.
 */
import type {
  PoseLandmarker,
  PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";
import { blobs, type LandmarkPointRow } from "../db";
import {
  decode,
  makeCanvas,
  ctx2d,
  resizeLongSide,
  type AnyCanvas,
} from "../imaging";
import { loadSettings } from "../settings";
import { LANDMARK_NAMES, MIRROR_PERM, type LandmarkData } from "./landmarks";
import { pyRound } from "./features";
import { perfAdd, timed } from "../perf";

export type PosePoint = LandmarkPointRow;
export interface PoseMask {
  data: Float32Array;
  width: number;
  height: number;
}
export type DetectInput = ImageBitmap | OffscreenCanvas | HTMLCanvasElement;

const BASE = (import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");

type Variant = "lite" | "full" | "heavy";
let currentVariant: Variant | null = null;
// one instance per (numPoses, masks): segmentation masks are only computed and read back by the
// instance that is asked for them (the model graph is cheaper without that output)
const landmarkers = new Map<string, Promise<PoseLandmarker>>();
let activeDelegate: "GPU" | "CPU" | null = null;
let gpuBroken = false;

/** The delegate in use ("GPU"/"CPU"), once a model is loaded. */
export const poseDelegate = () => activeDelegate;

/** Use the CPU (WebAssembly) delegate from now on (tests; or after GPU trouble). Recreates the models. */
export function usePoseCpu(on = true): void {
  if (gpuBroken === on) return;
  gpuBroken = on;
  closePose();
}

/** Create a standalone landmarker (not cached). Used by getLandmarker and by the benchmarks. */
export async function createLandmarker(
  variant: Variant,
  numPoses: number,
  masks: boolean,
  delegateOverride?: "GPU" | "CPU",
): Promise<PoseLandmarker> {
  const { FilesetResolver, PoseLandmarker } =
    await import("@mediapipe/tasks-vision");
  const files = await FilesetResolver.forVisionTasks(`${BASE}mediapipe`);
  const make = (delegate: "GPU" | "CPU") =>
    PoseLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: `${BASE}models/pose_landmarker_${variant}.task`,
        delegate,
      },
      runningMode: "IMAGE",
      numPoses,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      outputSegmentationMasks: masks,
    });
  if (delegateOverride) return make(delegateOverride);
  if (!gpuBroken) {
    try {
      const lm = await make("GPU");
      activeDelegate = "GPU";
      return lm;
    } catch (e) {
      console.warn("[pose] GPU delegate unavailable, using CPU", e);
      gpuBroken = true;
    }
  }
  const lm = await make("CPU");
  activeDelegate = "CPU";
  return lm;
}

/** The landmarker for the current Settings variant (recreated when the variant changes). */
export function getLandmarker(
  numPoses = 1,
  variant: Variant = loadSettings().pose_model,
  masks = true,
): Promise<PoseLandmarker> {
  if (currentVariant !== variant) {
    closePose();
    currentVariant = variant;
  }
  const key = `${numPoses}:${masks ? 1 : 0}`;
  let p = landmarkers.get(key);
  if (!p) {
    p = createLandmarker(variant, numPoses, masks);
    landmarkers.set(key, p);
    p.catch(() => landmarkers.delete(key)); // let a later call retry
  }
  return p;
}

/** Free every model instance (e.g. before switching variant). */
export function closePose(): void {
  for (const p of landmarkers.values())
    p.then((lm) => lm.close()).catch(() => {});
  landmarkers.clear();
  currentVariant = null;
}

/**
 * Compile the GPU programs / allocate the model before the first real photo (the first detect()
 * costs seconds on a cold GPU, ~0.1 s afterwards). Runs one detect on a blank frame.
 * Call it as early as is convenient; idempotent per (numPoses, masks) instance.
 */
const warmed = new Set<string>();
export async function warmPose(opts: { numPoses?: number; masks?: boolean } = {}): Promise<void> {
  const numPoses = opts.numPoses ?? 1;
  const masks = opts.masks ?? true;
  const lm = await getLandmarker(numPoses, undefined, masks);
  const key = `${currentVariant}:${numPoses}:${masks ? 1 : 0}:${activeDelegate}`;
  if (warmed.has(key)) return;
  warmed.add(key);
  const c = makeCanvas(512, 512);
  const g = ctx2d(c);
  g.fillStyle = "#777";
  g.fillRect(0, 0, 512, 512);
  const t = performance.now();
  try {
    lm.detect(c as DetectInput);
  } catch {
    /* the first real call reports/handles a broken delegate */
  }
  perfAdd("pose.warm", performance.now() - t);
}

/**
 * Detect up to numPoses poses. Coordinates are pixels of the given image. With masks, each pose
 * gets its body-outline probability mask (same size as the image), copied out of MediaPipe.
 */
export async function detectPoses(
  img: DetectInput,
  opts: { numPoses?: number; masks?: boolean } = {},
): Promise<{ poses: PosePoint[][]; masks: (PoseMask | null)[] }> {
  const numPoses = opts.numPoses ?? 1;
  const wantMasks = Boolean(opts.masks);
  const lm = await getLandmarker(numPoses, undefined, wantMasks);
  const tPose = performance.now();
  try {
    const w = img.width;
    const h = img.height;
    const poses: PosePoint[][] = [];
    const masks: (PoseMask | null)[] = [];
    const run = (target: PoseLandmarker) =>
      target.detect(img, (res: PoseLandmarkerResult) => {
        for (const pose of res.landmarks ?? []) {
          poses.push(
            pose.map((p, i) => ({
              name: LANDMARK_NAMES[i],
              x_px: p.x * w,
              y_px: p.y * h,
              z: p.z,
              visibility: p.visibility ?? 0,
              presence: p.visibility ?? 0,
            })),
          );
        }
        if (wantMasks) {
          const seg = res.segmentationMasks ?? [];
          for (let i = 0; i < poses.length; i++) {
            const m = seg[i];
            masks.push(
              m
                ? {
                    data: m.getAsFloat32Array().slice(),
                    width: m.width,
                    height: m.height,
                  }
                : null,
            );
          }
        } else for (let i = 0; i < poses.length; i++) masks.push(null);
      });
    try {
      run(lm);
    } catch (e) {
      if (activeDelegate !== "GPU") throw e;
      // GPU context lost (iOS backgrounding) or similar: fall back to CPU once
      console.warn("[pose] GPU detection failed, retrying on CPU", e);
      gpuBroken = true;
      closePose();
      poses.length = 0;
      masks.length = 0;
      run(await getLandmarker(numPoses, undefined, wantMasks));
    }
    return { poses, masks };
  } finally {
    perfAdd("pose.detect", performance.now() - tPose);
  }
}

// ----------------------------------------------------------------------------- landmarks.py

/** Pose detected on a mirrored image -> pose in original image coordinates. */
function mirrorPose(pts: PosePoint[], w: number): PosePoint[] {
  return LANDMARK_NAMES.map((name, i) => {
    const src = pts[MIRROR_PERM[i]];
    return {
      name,
      x_px: w - src.x_px,
      y_px: src.y_px,
      z: src.z,
      visibility: src.visibility,
      presence: src.presence,
    };
  });
}

function largestIndex(poses: PosePoint[][]): number {
  let best = 0;
  let bestArea = -Infinity;
  poses.forEach((p, k) => {
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity;
    for (const q of p) {
      x0 = Math.min(x0, q.x_px);
      x1 = Math.max(x1, q.x_px);
      y0 = Math.min(y0, q.y_px);
      y1 = Math.max(y1, q.y_px);
    }
    const a = (x1 - x0) * (y1 - y0);
    if (a > bestArea) {
      bestArea = a;
      best = k;
    }
  });
  return best;
}

let mirrorCanvas: AnyCanvas | null = null;

/** Mirror image on a reused canvas (iPhone: avoid allocating a canvas per photo). */
function mirrored(img: DetectInput): AnyCanvas {
  if (
    !mirrorCanvas ||
    mirrorCanvas.width !== img.width ||
    mirrorCanvas.height !== img.height
  )
    mirrorCanvas = makeCanvas(img.width, img.height);
  const g = ctx2d(mirrorCanvas);
  g.setTransform(-1, 0, 0, 1, img.width, 0);
  g.drawImage(img as CanvasImageSource, 0, 0);
  g.setTransform(1, 0, 0, 1, 0, 0);
  return mirrorCanvas;
}

/** (largest pose in image pixels or null, number of people seen, body-outline mask or null). */
export async function detectImage(
  img: DetectInput,
  opts: { tta: boolean; numPoses?: number; masks?: boolean },
): Promise<{ pose: PosePoint[] | null; n: number; mask: PoseMask | null }> {
  const { poses, masks } = await detectPoses(img, {
    numPoses: opts.numPoses ?? 1,
    masks: opts.masks ?? true,
  });
  if (!poses.length) return { pose: null, n: 0, mask: null };
  const i = largestIndex(poses);
  let main = poses[i];
  const mask = masks[i] ?? null;
  if (opts.tta) {
    const w = img.width;
    const { poses: mp } = await detectPoses(mirrored(img) as DetectInput, {
      numPoses: 1,
    });
    if (mp.length) {
      const m = mirrorPose(mp[0], w);
      main = main.map((a, k) => {
        const b = m[k];
        return {
          name: a.name,
          x_px: (a.x_px + b.x_px) / 2,
          y_px: (a.y_px + b.y_px) / 2,
          z: (a.z + b.z) / 2,
          visibility: (a.visibility + b.visibility) / 2,
          presence: (a.presence + b.presence) / 2,
        };
      });
    }
  }
  return { pose: main, n: poses.length, mask };
}

/** Point.as_dict(): the rounding the desktop stores. */
export function pointAsDict(p: PosePoint): PosePoint {
  return {
    name: p.name,
    x_px: pyRound(p.x_px, 2),
    y_px: pyRound(p.y_px, 2),
    z: pyRound(p.z, 4),
    visibility: pyRound(p.visibility, 4),
    presence: pyRound(p.presence, 4),
  };
}

/** The photo's original decoded upright (falls back to the JPEG copy of a HEIC original). */
export async function decodePhoto(photoId: number): Promise<ImageBitmap> {
  const orig = await blobs.get(`original/${photoId}`);
  if (orig) {
    try {
      return await decode(orig);
    } catch (e) {
      const full = await blobs.get(`fullres/${photoId}`);
      if (!full) throw e;
      return decode(full);
    }
  }
  const full = await blobs.get(`fullres/${photoId}`);
  if (!full) throw new Error(`photo ${photoId}: original file missing`);
  return decode(full);
}

/** Body-outline mask -> PNG (0..255 grayscale, like save_mask). */
export async function maskToPng(mask: PoseMask): Promise<Blob> {
  const { width, height, data } = mask;
  const c = makeCanvas(width, height);
  const g = ctx2d(c);
  const im = g.createImageData(width, height);
  const px = new Uint32Array(im.data.buffer); // one store per pixel (little-endian ABGR)
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const b = v <= 0 ? 0 : v >= 1 ? 255 : Math.floor(v * 255); // astype(uint8) truncates
    px[i] = 0xff000000 | (b << 16) | (b << 8) | b;
  }
  g.putImageData(im, 0, 0);
  if ("convertToBlob" in c) return c.convertToBlob({ type: "image/png" });
  return new Promise((res, rej) =>
    (c as HTMLCanvasElement).toBlob(
      (b) => (b ? res(b) : rej(new Error("png encode failed"))),
      "image/png",
    ),
  );
}

export async function saveMask(photoId: number, mask: PoseMask): Promise<void> {
  await blobs.put(`mask/${photoId}`, await maskToPng(mask));
}

/** A photo decoded and downscaled for detection (see preparePhoto). */
export interface PreparedPhoto {
  img: DetectInput;
  W: number;
  H: number;
  sx: number;
  sy: number;
  release(): void;
}

/** Decode one photo upright and resize to landmark_input_long_side. No model work, so it can run while another photo is detected. */
export async function preparePhoto(
  photoId: number,
  longSide: number,
): Promise<PreparedPhoto> {
  const bmp = await timed("lm.decode", () => decodePhoto(photoId));
  const W = bmp.width;
  const H = bmp.height;
  try {
    const small = Math.max(W, H) > longSide ? resizeLongSide(bmp, longSide) : bmp;
    return {
      img: small as DetectInput,
      W,
      H,
      sx: W / small.width,
      sy: H / small.height,
      release() {
        if (small !== bmp) (small as AnyCanvas).width = 1; // release the pixels now (Safari keeps canvases around)
        else bmp.close();
      },
    };
  } finally {
    if (Math.max(W, H) > longSide) bmp.close();
  }
}

/** Detect on a prepared photo (releases it). The mask, if any, is returned for the caller to save. */
export async function detectPrepared(
  prep: PreparedPhoto,
  opts: { variant: string; tta: boolean },
): Promise<{ data: LandmarkData; mask: PoseMask | null }> {
  let res: Awaited<ReturnType<typeof detectImage>>;
  try {
    res = await timed("lm.detect", () => detectImage(prep.img, { tta: opts.tta }));
  } finally {
    prep.release();
  }
  const data: LandmarkData = {
    model: `mediapipe-pose-${opts.variant}`,
    image_w: prep.W,
    image_h: prep.H,
    detected: false,
    num_people: res.n,
    points: [],
  };
  if (res.pose) {
    data.detected = true;
    data.points = res.pose.map((p) =>
      pointAsDict({ ...p, x_px: p.x_px * prep.sx, y_px: p.y_px * prep.sy }),
    );
  }
  return { data, mask: res.mask };
}

/** Decode one photo, detect at landmark_input_long_side, scale back to original pixels (extract_for_photo). */
export async function extractForPhoto(
  photoId: number,
  opts: { variant: string; longSide: number; tta: boolean },
): Promise<LandmarkData> {
  const prep = await preparePhoto(photoId, opts.longSide);
  const { data, mask } = await detectPrepared(prep, opts);
  if (mask) await timed("lm.savemask", () => saveMask(photoId, mask));
  return data;
}
