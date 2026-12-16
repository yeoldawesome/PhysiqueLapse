/** The extract_landmarks job (port of job_extract_landmarks in services/landmarks.py). */
import { db, now } from "../db";
import { registerJob } from "../jobs";
import { loadSettings } from "../settings";
import { pyRound } from "./features";
import { quality, saveRaw } from "./landmarks";
import { computeForPhoto } from "./measure";
import { extractForPhoto, getLandmarker } from "./pose";

registerJob("extract_landmarks", { lane: "cv", title: "Extract landmarks" }, async (ctx, params) => {
  const ids = (params.ids as number[] | null | undefined) ?? null;
  const force = Boolean(params.force);
  const settings = loadSettings();
  const idSet = ids?.length ? new Set(ids) : null;
  const todo = db
    .where("photos", (p) => {
      if (idSet) return idSet.has(p.id) && (force || p.landmarks_status !== "ok");
      if (force) return true;
      return p.landmarks_status === "pending" || p.landmarks_status === "failed";
    })
    .map((p) => p.id)
    .sort((a, b) => a - b);
  const total = todo.length;
  if (total === 0) return { message: "All photos already have landmarks", processed: 0 };
  ctx.progress(0, total, "Loading pose model");
  await getLandmarker(1, settings.pose_model); // fails early with a clear message
  const counts: Record<string, number> = { ok: 0, none: 0, failed: 0 };
  let i = 0;
  for (const pid of todo) {
    i++;
    await ctx.checkCancelled();
    const photo = db.get("photos", pid);
    if (!photo) continue;
    try {
      const data = await extractForPhoto(pid, {
        variant: settings.pose_model,
        longSide: settings.landmark_input_long_side,
        tta: settings.flip_tta,
      });
      saveRaw(pid, data);
      photo.landmarks_status = data.detected ? "ok" : "none";
      photo.landmarks_quality = data.detected ? pyRound(quality(data), 4) : 0.0;
    } catch (e) {
      console.warn(`landmarks failed for photo ${pid}`, e);
      photo.landmarks_status = "failed";
      photo.landmarks_quality = null;
    }
    counts[photo.landmarks_status] += 1;
    photo.updated_at = now();
    db.delete("features", pid);
    if (photo.landmarks_status === "ok") {
      try {
        await computeForPhoto(photo, { redetect: false });
      } catch (e) {
        console.warn(`measure failed for photo ${pid}`, e); // a bonus; never fail landmarking for it
      }
    }
    const a = db.get("alignments", pid);
    if (a && a.method === "auto") {
      a.stale = true;
      db.put("alignments", a);
    }
    db.put("photos", photo);
    ctx.progress(i, total, `${i}/${total} · ${counts.ok} detected, ${counts.none} no person, ${counts.failed} failed`);
  }
  let msg = `Landmarks: ${counts.ok} detected, ${counts.none} without a person`;
  if (counts.failed) msg += `, ${counts.failed} failed`;
  return { message: msg, counts, next: "classify_poses" };
});
