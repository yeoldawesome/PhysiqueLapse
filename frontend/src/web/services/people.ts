/**
 * Filter people (port of services/people.py): find the photos that are not of the library's owner.
 *
 * 1. Scan: for every photo, find the subject's face (YuNet; the face around the nose the pose
 *    model found, else the largest) and its 128-number fingerprint (SFace).
 * 2. The user marks some photos "me" (and optionally "not me").
 * 3. Every other photo with a face gets a score: its best similarity to a "me" face. High -> "me",
 *    lower -> "unsure" (never "not me" automatically). "not_me" comes only from the user's
 *    labels and faces matching someone the user marked.
 *
 * Both networks run with onnxruntime-web. What OpenCV does around them is ported here:
 * FaceDetectorYN (input padded to a multiple of 32, BGR, strides 8/16/32, score sqrt(cls * obj),
 * box/landmark decoding, NMS 0.3 on integer boxes, score 0.6) and FaceRecognizerSF (alignCrop:
 * similarity transform of the 5 landmarks onto the 112 x 112 template; feature: RGB input, as
 * OpenCV's blobFromImage(swapRB=true) feeds it). Checked against cv2 4.11 on the user's photos.
 */
import { blobs, db, now, type PhotoRow } from "../db";
import { getImageData, resizeLongSide } from "../imaging";
import type { JobContext } from "../jobs";
import { saveRasterJpeg } from "./ai_common";
import { getOrt } from "./clip";
import { loadRaw } from "./landmarks";
import { decodePhoto } from "./pose";
import {
  ANALYSE_LONG_SIDE,
  MIN_FACE_PX,
  NMS_THRESHOLD,
  SCORE_THRESHOLD,
  TOP_K,
  TEMPLATE,
  alignCrop,
  analyseWith,
  createEngine,
  detectFacesWith,
  faceFeatureWith,
  fetchModel,
  freeIoShapes,
  nmsBoxes,
  padTo32,
  similarityTransform,
  yunetDecode,
  type Analysis,
  type Engine,
  type Face,
} from "./people_core";
import { fromImageData, type Raster } from "./raster";

export const PEOPLE_VERSION = 1;
export const ME_SIM = 0.4;

export const faceCropKey = (id: number) => `person_face/${id}`;

// ----------------------------------------------------------------------------- model loading

const env = (import.meta as unknown as { env?: Record<string, string> }).env ?? {};
const BASE = (env.BASE_URL || "/").replace(/\/?$/, "/");

let loadModel: (name: string) => Promise<Uint8Array> = (name) => fetchModel(BASE, name);

/** Node scripts / tests: read the model files from disk. */
export function setPeopleModelLoader(fn: (name: string) => Promise<Uint8Array>): void {
  loadModel = fn;
  sessions = null;
}

let sessions: Promise<Engine> | null = null;

function getEngine(): Promise<Engine> {
  sessions ??= (async () => createEngine(await getOrt(), loadModel))().catch((e) => {
    sessions = null;
    throw e;
  });
  return sessions;
}

export async function modelsAvailable(): Promise<boolean> {
  try {
    await getEngine();
    return true;
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------------- YuNet / SFace

export { freeIoShapes, yunetDecode, nmsBoxes, padTo32, TEMPLATE, similarityTransform, alignCrop, ANALYSE_LONG_SIDE, MIN_FACE_PX, SCORE_THRESHOLD, NMS_THRESHOLD, TOP_K };
export type { Face, Analysis };

export async function detectFaces(img: Raster): Promise<Face[]> {
  return detectFacesWith(await getEngine(), img);
}

export async function faceFeature(aligned: Raster): Promise<number[]> {
  return faceFeatureWith(await getEngine(), aligned);
}

/**
 * Find the subject's face in a photo and fingerprint it. `small` is the photo with its long side
 * at most 1280 px; `scale` = original width / small width; `nose` in original pixels (or null).
 */
export async function analyseRaster(small: Raster, scale: number, nose: { x_px: number; y_px: number } | null): Promise<Analysis> {
  return analyseWith(await getEngine(), small, scale, nose);
}

export async function analysePhoto(photo: PhotoRow): Promise<Analysis> {
  const bmp = await decodePhoto(photo.id);
  let small: Raster;
  let scale: number;
  try {
    const long = Math.max(bmp.width, bmp.height);
    if (long <= ANALYSE_LONG_SIDE) {
      small = fromImageData(getImageData(bmp));
      scale = 1;
    } else {
      const c = resizeLongSide(bmp, ANALYSE_LONG_SIDE);
      small = fromImageData(getImageData(c));
      scale = bmp.width / small.w;
    }
  } finally {
    bmp.close?.();
  }
  const raw = loadRaw(photo.id);
  const nose = raw && raw.detected ? (raw.points.find((q) => q.name === "nose") ?? null) : null;
  return analyseRaster(small, scale, nose);
}

// ----------------------------------------------------------------------------- jobs

export async function jobScanPeople(ctx: JobContext, params: Record<string, unknown>) {
  const force = !!params.force;
  const done = new Set(db.where("person_faces", (r) => r.version === PEOPLE_VERSION).map((r) => r.photo_id));
  const todo = db
    .all("photos")
    .map((p) => p.id)
    .sort((a, b) => a - b)
    .filter((id) => force || !done.has(id));
  const total = todo.length;
  if (total) {
    ctx.progress(0, total, "Loading face models");
    await getEngine();
  }
  let found = 0;
  for (let i = 0; i < total; i++) {
    await ctx.checkCancelled();
    const pid = todo[i];
    const p = db.get("photos", pid);
    if (!p) continue;
    let r: Analysis;
    try {
      r = await analysePhoto(p);
    } catch (e) {
      console.warn(`face scan failed for ${pid}`, e); // unreadable: record "no face" so it is not retried forever
      r = { n_faces: 0, feature: [], det_score: null, face_px: null, aligned: null };
    }
    if (r.aligned) await saveRasterJpeg(faceCropKey(pid), r.aligned, 0.95);
    db.put("person_faces", {
      photo_id: pid,
      n_faces: r.n_faces,
      feature: r.feature,
      det_score: r.det_score,
      face_px: r.face_px,
      version: PEOPLE_VERSION,
      computed_at: now(),
    });
    found += r.feature.length ? 1 : 0;
    if ((i + 1) % 10 === 0 || i + 1 === total) ctx.progress(i + 1, total, `Scanned ${i + 1}/${total} · ${found} faces`);
  }
  const s = recompute();
  let msg = total ? `Scanned ${total} photos (${found} with a usable face)` : "All photos already scanned";
  if (s.me_examples) msg += `: ${s.not_me} not you, ${s.unsure} not sure`;
  return { message: msg, scanned: total, faces: found, ...s };
}

// ----------------------------------------------------------------------------- matching

function features(): { ids: number[]; F: Float64Array[] } {
  const rows = db.all("person_faces").filter((r) => r.feature?.length);
  return { ids: rows.map((r) => r.photo_id), F: rows.map((r) => Float64Array.from(r.feature)) };
}

const dotv = (a: Float64Array, b: Float64Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/** Best similarity of every face to the example faces (a photo is not its own example). */
function bestMatch(F: Float64Array[], examples: number[]): Float64Array {
  const out = new Float64Array(F.length);
  for (let i = 0; i < F.length; i++) {
    let best = -Infinity;
    for (const j of examples) best = Math.max(best, i === j ? -1 : dotv(F[i], F[j]));
    out[i] = best;
  }
  return out;
}

const r4 = (x: number) => Math.round(x * 10000) / 10000;

/** Set person_status / person_score on every photo from the faces and the user's labels. */
export function recompute() {
  const { ids, F } = features();
  const idx = new Map(ids.map((id, i) => [id, i]));
  const photos = db.all("photos");
  const scanned = new Set(db.all("person_faces").map((r) => r.photo_id));
  const me = photos.filter((p) => p.person_label === "me" && idx.has(p.id)).map((p) => idx.get(p.id)!);
  const other = photos.filter((p) => p.person_label === "not_me" && idx.has(p.id)).map((p) => idx.get(p.id)!);
  const meScore = me.length ? bestMatch(F, me) : null;
  const otherScore = other.length ? bestMatch(F, other) : null;
  for (const p of photos) {
    const i = idx.get(p.id);
    const score = meScore && i !== undefined ? r4(meScore[i]) : null;
    let status: string | null;
    if (p.person_label === "me" || p.person_label === "not_me") status = p.person_label;
    else if (!scanned.has(p.id)) status = null;
    else if (i === undefined) status = "no_face";
    else if (!meScore) status = "unsure";
    else if (otherScore && otherScore[i] >= ME_SIM && otherScore[i] > meScore[i]) status = "not_me";
    else if (meScore[i] >= ME_SIM) status = "me";
    else status = "unsure";
    if (p.person_status !== status || p.person_score !== score) {
      p.person_status = status;
      p.person_score = score;
      db.put("photos", p);
    }
  }
  return summary();
}

export function summary() {
  const c: Record<string, number> = { me: 0, not_me: 0, unsure: 0, no_face: 0, unscanned: 0 };
  let examples = 0;
  const photos = db.all("photos");
  for (const p of photos) {
    const k = p.person_status || "unscanned";
    c[k] = (c[k] ?? 0) + 1;
    examples += p.person_label === "me" ? 1 : 0;
  }
  return { ...c, me_examples: examples, total: photos.length, models: 1 } as {
    me: number;
    not_me: number;
    unsure: number;
    no_face: number;
    unscanned: number;
    me_examples: number;
    total: number;
    models: number;
  };
}

/** Before any "me" is marked: faces most like the library's most common face, best first. */
export function suggestions(limit = 60): number[] {
  const { ids, F } = features();
  if (!ids.length) return [];
  let medoid = 0;
  let bestCount = -1;
  for (let i = 0; i < F.length; i++) {
    let n = 0;
    for (let j = 0; j < F.length; j++) if (dotv(F[i], F[j]) >= ME_SIM) n++;
    if (n > bestCount) {
      bestCount = n;
      medoid = i;
    }
  }
  const sims = F.map((f, i) => [dotv(F[medoid], f), i] as [number, number]);
  sims.sort((a, b) => b[0] - a[0]);
  return sims.slice(0, limit).map(([, i]) => ids[i]);
}

export function setLabel(ids: number[], label: string | null) {
  for (const id of ids) {
    const p = db.get("photos", id);
    if (p) {
      p.person_label = label;
      p.updated_at = now();
      db.put("photos", p);
    }
  }
  return recompute();
}

/** Keys of the stored aligned face crops (one IndexedDB call for a whole list). */
export async function faceCropIds(): Promise<Set<number>> {
  return new Set((await blobs.keys("person_face/")).map((k) => Number(k.slice("person_face/".length))));
}
