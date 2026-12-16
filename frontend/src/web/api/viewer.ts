/** Viewer: the ordered, aligned frame sequence of one pose category (port of api/viewer.py). */
import { daysBetween, db, isoDate, parseLocal, type PhotoRow } from "../db";
import { apiPath, HttpError, route } from "../router";
import { loadSettings } from "../settings";
import { categoryContext, NoReference } from "../services/align";
import { pyRound } from "../services/features";
import { frameValues } from "../services/measure";
import { statsForDates } from "../services/stats";
import { getCategory, intParam } from "./poses";

const byTakenAtThenId = (a: PhotoRow, b: PhotoRow) => (a.taken_at! < b.taken_at! ? -1 : a.taken_at! > b.taken_at! ? 1 : a.id - b.id);

/** Photos of a category with a date, not excluded, in time order; from/to are "YYYY-MM-DD" (inclusive). */
export function sequencePhotos(cid: number, from?: string | null, to?: string | null): PhotoRow[] {
  return db
    .where("photos", (p) => {
      if (p.pose_category_id !== cid || p.excluded || p.taken_at === null) return false;
      const d = isoDate(p.taken_at);
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    })
    .sort(byTakenAtThenId);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
function dateQuery(v: string | undefined, name: string): string | null {
  if (v === undefined) return null;
  if (!ISO_DATE.test(v)) throw new HttpError(422, `${name}: Input should be a valid date`);
  return v;
}

route("GET", "/poses/:cid/sequence", (req) => {
  const cid = intParam(req, "cid");
  const cat = getCategory(cid);
  const settings = loadSettings();
  const photos = sequencePhotos(cid, dateQuery(req.str("from"), "from"), dateQuery(req.str("to"), "to"));
  let torsoCanvas: number | null = null;
  try {
    torsoCanvas = categoryContext(cat, settings, { autoPick: false }).target.lengths.torso;
  } catch (e) {
    if (!(e instanceof NoReference)) throw e;
  }
  const first = photos.length ? isoDate(photos[0].taken_at!) : null;
  const meas = frameValues(photos.map((p) => p.id));
  const stats = statsForDates(
    photos.map((p) => isoDate(p.taken_at!)),
    settings.stats_window_days,
    first,
  );
  let unaligned = 0;
  const frames = photos.map((p, i) => {
    const a = db.get("alignments", p.id);
    const ok = !!a && a.has_output && a.pose_category_id === cid;
    if (!ok || a!.stale) unaligned++;
    const v = ok && a!.computed_at ? Math.floor(parseLocal(a!.computed_at).getTime() / 1000) : 0;
    return {
      id: p.id,
      taken_at: p.taken_at,
      days_since_start: first ? daysBetween(first, isoDate(p.taken_at!)) : null,
      aligned_url: ok ? apiPath(`/photos/${p.id}/aligned?v=${v}`) : null,
      preview_url: apiPath(`/photos/${p.id}/preview`),
      flags: ok ? (a!.flags ?? {}) : {},
      method: ok ? a!.method : null,
      stale: ok ? Boolean(a!.stale) : true,
      flip_horizontal: p.flip_horizontal,
      sleeves: p.sleeves,
      stats: stats[i],
      measurements: meas.get(p.id) ?? {},
      pose_diff_pct: ok && a!.joint_residual_px !== null && torsoCanvas ? pyRound((100 * a!.joint_residual_px) / torsoCanvas, 1) : null,
    };
  });
  const noDate = db.count("photos", (p) => p.pose_category_id === cid && !p.excluded && p.taken_at === null);
  return {
    pose_category_id: cid,
    canvas_w: settings.canvas_w,
    canvas_h: settings.canvas_h,
    reference_photo_id: cat.reference_photo_id,
    frames,
    unaligned,
    without_date: noDate,
  };
});
