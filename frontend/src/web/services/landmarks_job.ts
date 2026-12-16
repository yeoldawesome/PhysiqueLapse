/** The extract_landmarks job (port of job_extract_landmarks in services/landmarks.py). */
import { db, now, type PhotoRow } from "../db";
import { registerJob } from "../jobs";
import { loadSettings } from "../settings";
import { pyRound } from "./features";
import { quality, saveRaw, type LandmarkData } from "./landmarks";
import { computeForPhoto } from "./measure";
import { timed } from "../perf";
import { detectPrepared, getLandmarker, preparePhoto, saveMask, warmPose, type PoseMask, type PreparedPhoto } from "./pose";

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
  await warmPose(); // compile the GPU programs now rather than inside photo 1's progress
  const counts: Record<string, number> = { ok: 0, none: 0, failed: 0 };
  let done = 0;

  // Pipeline: photo i+1 is decoded/resized (browser threads) while photo i is detected, and photo i's
  // mask encode / measurements / DB writes (async, off-thread work) overlap photo i+1's detect.
  const prefetch = (pid: number): Promise<PreparedPhoto | Error> =>
    preparePhoto(pid, settings.landmark_input_long_side).catch((e) => (e instanceof Error ? e : new Error(String(e))));
  let next: Promise<PreparedPhoto | Error> | null = prefetch(todo[0]);
  let tail: Promise<void> = Promise.resolve();
  const finish = async (pid: number, photo: PhotoRow, data: LandmarkData | null, mask: PoseMask | null) => {
    try {
      if (!data) throw new Error("no detection result");
      if (mask) await timed("lm.savemask", () => saveMask(pid, mask));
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
        await timed("lm.measure", () => computeForPhoto(photo, { redetect: false }));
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
    done++;
    ctx.progress(done, total, `${done}/${total} · ${counts.ok} detected, ${counts.none} no person, ${counts.failed} failed`);
  };
  try {
    for (let i = 0; i < todo.length; i++) {
      const pid = todo[i];
      const prepP = next!;
      next = i + 1 < todo.length ? prefetch(todo[i + 1]) : null;
      await ctx.checkCancelled();
      const prep = await prepP;
      const photo = db.get("photos", pid);
      if (!photo) {
        if (!(prep instanceof Error)) prep.release();
        continue;
      }
      let data: LandmarkData | null = null;
      let mask: PoseMask | null = null;
      if (!(prep instanceof Error)) {
        try {
          ({ data, mask } = await detectPrepared(prep, { variant: settings.pose_model, tta: settings.flip_tta }));
        } catch (e) {
          console.warn(`landmarks failed for photo ${pid}`, e);
        }
      } else console.warn(`landmarks failed for photo ${pid}`, prep);
      await tail; // at most one photo's post-processing in flight
      tail = finish(pid, photo, data, mask);
    }
  } finally {
    // on cancel: let the photo already detected finish; drop a prefetched one
    await tail;
    const left = await next;
    if (left && !(left instanceof Error)) left.release();
  }
  let msg = `Landmarks: ${counts.ok} detected, ${counts.none} without a person`;
  if (counts.failed) msg += `, ${counts.failed} failed`;
  return { message: msg, counts, next: "classify_poses" };
});
