/** Body-size estimates: run, per-photo values + overlay, series with trend and calibration (port of api/measurements.py). */
import { db } from "../db";
import { enqueue, jobToDict } from "../jobs";
import { BlobReply, HttpError, route } from "../router";
import { loadSettings } from "../settings";
import * as M from "../services/measure";
import { intParam } from "./poses";

route("GET", "/measurements/summary", () => M.summary());

route("GET", "/measurements/series", (req) => {
  const name = req.str("name");
  if (!name) throw new HttpError(422, "name: Field required");
  const st = loadSettings();
  const poseId = req.int("pose_id") ?? null;
  const smooth = req.int("smooth_days");
  try {
    return M.series(name, poseId, smooth || st.measure_smooth_days, st.stats_window_days);
  } catch (e) {
    if (e instanceof RangeError) throw new HttpError(404, `unknown measurement ${name}`);
    throw e;
  }
});

route("POST", "/measurements/run", (req) => {
  const body = req.json<{ force?: boolean; ids?: number[] | null }>();
  return jobToDict(enqueue("measure_photos", { force: Boolean(body.force), ids: body.ids ?? null }));
});

route("GET", "/photos/:photo_id/measurements", (req) => {
  const pid = intParam(req, "photo_id");
  if (!db.get("photos", pid)) throw new HttpError(404, "photo not found");
  const pm = db.get("measurements", pid);
  if (!pm) return { photo_id: pid, measured: false, items: {} };
  const items: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pm.data ?? {}))
    if (typeof v === "object" && v !== null && !Array.isArray(v)) items[k] = { ...(v as object), label: M.DEFINITIONS[k]?.[0] ?? k };
  return { photo_id: pid, measured: true, torso_px: pm.torso_px, reason: (pm.data as Record<string, unknown>)?.reason ?? null, items };
});

route("GET", "/photos/:photo_id/measure-overlay", async (req) => {
  const p = db.get("photos", intParam(req, "photo_id"));
  if (!p) throw new HttpError(404, "photo not found");
  const blob = await M.overlay(p, db.get("measurements", p.id));
  return new BlobReply(blob, "image/jpeg", { cache: "no-cache" });
});
