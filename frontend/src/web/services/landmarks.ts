/**
 * Landmark cache access and the flip transform (from services/landmarks.py + pose_backend.py).
 * Detection itself (MediaPipe in the browser) lives in services/pose.ts and the
 * extract_landmarks job in services/landmarks_job.ts.
 */
import { db, type LandmarksRow, type LandmarkPointRow, type PhotoRow } from "../db";

export const VIS = 0.5; // a landmark counts as visible at or above this
export const QUALITY_POINTS = ["nose", "left_shoulder", "right_shoulder", "left_hip", "right_hip"];

export const LANDMARK_NAMES = [
  "nose", "left_eye_inner", "left_eye", "left_eye_outer", "right_eye_inner", "right_eye", "right_eye_outer",
  "left_ear", "right_ear", "mouth_left", "mouth_right", "left_shoulder", "right_shoulder", "left_elbow",
  "right_elbow", "left_wrist", "right_wrist", "left_pinky", "right_pinky", "left_index", "right_index",
  "left_thumb", "right_thumb", "left_hip", "right_hip", "left_knee", "right_knee", "left_ankle", "right_ankle",
  "left_heel", "right_heel", "left_foot_index", "right_foot_index",
];
export const NAME_TO_INDEX = new Map(LANDMARK_NAMES.map((n, i) => [n, i]));

export function mirrorName(name: string): string {
  if (name.startsWith("left_")) return "right_" + name.slice(5);
  if (name.startsWith("right_")) return "left_" + name.slice(6);
  return name;
}
/** Index permutation that swaps left/right labels. */
export const MIRROR_PERM = LANDMARK_NAMES.map((n) => NAME_TO_INDEX.get(mirrorName(n))!);

/** Landmark data as stored (no photo_id needed by consumers). */
export type LandmarkData = Omit<LandmarksRow, "photo_id"> & { photo_id?: number };
export type PointsDict = Record<string, LandmarkPointRow>;

/** Mirror x and swap left/right labels. Returns a new object; input untouched. */
export function applyFlip(data: LandmarkData, flip: boolean): LandmarkData {
  if (!flip || !data.points?.length) return { ...data };
  const w = data.image_w;
  const byName = new Map(data.points.map((p) => [p.name, p]));
  const pts = data.points.map((p) => {
    const src = byName.get(mirrorName(p.name)) ?? p;
    return { ...src, name: p.name, x_px: Math.round((w - src.x_px) * 100) / 100 };
  });
  return { ...data, points: pts };
}

export function pointsDict(data: LandmarkData | null | undefined): PointsDict {
  const out: PointsDict = {};
  for (const p of data?.points ?? []) out[p.name] = p;
  return out;
}

export function quality(data: LandmarkData): number {
  const pts = pointsDict(data);
  const v = QUALITY_POINTS.filter((n) => n in pts).map((n) => pts[n].visibility);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
}

/** Raw cached landmarks (un-flipped), or null. */
export function loadRaw(photoId: number): LandmarksRow | null {
  return db.get("landmarks", photoId) ?? null;
}

/** Landmarks as displayed (the photo's flip applied), or null. */
export function loadForPhoto(photo: PhotoRow): LandmarkData | null {
  const raw = loadRaw(photo.id);
  return raw ? applyFlip(raw, photo.flip_horizontal) : null;
}

export function saveRaw(photoId: number, data: LandmarkData): void {
  db.put("landmarks", { ...data, photo_id: photoId } as LandmarksRow);
}
