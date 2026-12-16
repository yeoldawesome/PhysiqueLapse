/**
 * Decide whether a Snapchat memory is a physique photo (port of services/physique_filter.py).
 *
 * score = clip_weight * clip + pose_weight * pose
 *   clip: zero-shot probability mass on the positive prompts
 *   pose: 0 without a person; otherwise presence x fraction of core points visible
 *         x size factor (person >= 25% of image height -> 1) x 0.5 if two people
 * Pose only runs when clip >= gate, which skips obvious non-physique images fast.
 */
import type { AppSettings } from "../settings";

export const CORE = ["nose", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_hip", "right_hip"];
export const VIS = 0.5;

export interface PosePt {
  name: string;
  x_px: number;
  y_px: number;
  visibility: number;
  presence: number;
}

const r4 = (x: number) => Math.round(x * 10000) / 10000;

export function poseScore(poses: PosePt[][], imageH: number): number {
  if (!poses.length) return 0;
  const extent = (p: PosePt[]) => Math.max(...p.map((q) => q.y_px)) - Math.min(...p.map((q) => q.y_px));
  let main = poses[0];
  for (const p of poses) if (extent(p) > extent(main)) main = p; // max(): first of equals
  const by = new Map(main.map((q) => [q.name, q]));
  const core = CORE.filter((n) => by.has(n)).map((n) => by.get(n)!);
  const presence = core.length ? core.reduce((a, q) => a + q.presence, 0) / core.length : 0;
  const visible = core.filter((q) => q.visibility >= VIS).length / CORE.length;
  let ys = main.filter((q) => q.visibility >= VIS).map((q) => q.y_px);
  if (!ys.length) ys = main.map((q) => q.y_px);
  const heightFrac = (Math.max(...ys) - Math.min(...ys)) / Math.max(1, imageH);
  const size = Math.min(1, heightFrac / 0.25);
  let s = presence * visible * size;
  if (poses.length > 1) s *= 0.5;
  return r4(s);
}

type FilterSettings = Pick<AppSettings, "filter_clip_weight" | "filter_pose_weight" | "filter_accept" | "filter_reject">;

export function combine(clip: number, pose: number | null, settings: FilterSettings): number {
  const p = pose ?? 0;
  const w = settings.filter_clip_weight + settings.filter_pose_weight;
  if (w <= 0) return clip;
  return r4((settings.filter_clip_weight * clip + settings.filter_pose_weight * p) / w);
}

export function decide(score: number, settings: FilterSettings): "auto_accept" | "auto_reject" | "review" {
  if (score >= settings.filter_accept) return "auto_accept";
  if (score < settings.filter_reject) return "auto_reject";
  return "review";
}
