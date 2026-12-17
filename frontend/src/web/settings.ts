/** User settings (port of backend/app/settings.py): typed defaults, one `settings` row per override. */
import { db } from "./db";
import { HttpError } from "./router";

export const DEFAULT_POSITIVE_PROMPTS = [
  "a shirtless man flexing his muscles in a mirror",
  "a bodybuilding progress photo",
  "a physique pose showing muscles",
  "a man flexing his biceps",
  "a fitness progress selfie showing abs",
  "a shirtless man posing in a gym",
  "a back double biceps bodybuilding pose",
  "a person showing their physique in a bathroom mirror",
];
export const DEFAULT_NEGATIVE_PROMPTS = [
  "a photo of food",
  "a landscape",
  "a group of friends",
  "a screenshot of a phone app",
  "a selfie of a face",
  "a pet",
  "a document or text",
  "a car",
  "a city street",
  "a video game",
  "a meme",
  "a party",
  "a fully clothed person",
  "a building",
];

export const DEFAULTS = {
  canvas_w: 1080,
  canvas_h: 1350,
  rotation_clamp_deg: 45.0,
  bg_removal: false,
  units: "lb" as "lb" | "kg",
  stats_window_days: 7,
  measure_smooth_days: 21,
  abs_threshold: 0.5,
  face_threshold: 0.85,
  sleeves_threshold: 0.5,
  timezone: "local",
  phash_threshold: 6,
  pose_model: "heavy" as "lite" | "full" | "heavy",
  landmark_input_long_side: 1280,
  flip_tta: false,
  review_confidence: 0.6,
  knn_k: 2,
  knn_min_labels: 2,
  knn_min_categories: 2,
  filter_accept: 0.7,
  filter_reject: 0.3,
  filter_clip_weight: 0.65,
  filter_pose_weight: 0.35,
  filter_pose_gate: 0.15,
  // web: run the physique filter on photo uploads too (auto-reject / review go to the review queue)
  filter_uploads: true,
  clip_positive_prompts: DEFAULT_POSITIVE_PROMPTS,
  clip_negative_prompts: DEFAULT_NEGATIVE_PROMPTS,
  playback_fps: 2.0,
  playback_crossfade: true,
  // off: similar-looking progress shots are real photos; exact copies are always skipped
  skip_near_duplicates: false,
  // web: process new photos automatically after an import (landmarks -> group -> align)
  auto_process_uploads: true as boolean | null,
  tutorial_seen: false,
  pose_setup_done: false,
  pose_setup_skipped: [] as number[],
  grouping_active: false,
  grouping_threshold: 0.15,
  grouping_min_size: 20,
};
export type AppSettings = typeof DEFAULTS;

const RANGES: Partial<Record<keyof AppSettings, [number, number]>> = {
  grouping_threshold: [0.02, 0.6],
  grouping_min_size: [1, 50],
};

export function loadSettings(): AppSettings {
  const out = structuredClone(DEFAULTS) as Record<string, unknown>;
  for (const r of db.all("settings")) if (r.key in DEFAULTS) out[r.key] = r.value?.v;
  return out as AppSettings;
}

export function saveSettings(patch: Partial<Record<string, unknown>>): AppSettings {
  const cur = loadSettings() as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULTS)) continue;
    const def = (DEFAULTS as Record<string, unknown>)[k];
    if (typeof def === "number" && typeof v !== "number") throw new HttpError(422, `${k} must be a number`);
    if (typeof def === "boolean" && typeof v !== "boolean" && !(k === "auto_process_uploads" && v === null))
      throw new HttpError(422, `${k} must be true or false`);
    const rng = RANGES[k as keyof AppSettings];
    if (rng && typeof v === "number" && (v < rng[0] || v > rng[1])) throw new HttpError(422, `${k} must be between ${rng[0]} and ${rng[1]}`);
    cur[k] = v;
    db.put("settings", { key: k, value: { v } });
  }
  return cur as AppSettings;
}

/** Web-only bookkeeping values (not user settings). */
export function kvGet<T>(key: string, fallback: T): T {
  const r = db.get("kv", key);
  return r ? (r.value as T) : fallback;
}
export function kvSet(key: string, value: unknown): void {
  db.put("kv", { key, value });
}
