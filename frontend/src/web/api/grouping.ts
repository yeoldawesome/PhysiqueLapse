/** Automatic, unlabeled pose groups based on alignment similarity (port of api/grouping.py). */
import { enqueueChain, jobToDict } from "../jobs";
import { HttpError, route } from "../router";
import { loadSettings } from "../settings";
import * as G from "../services/grouping";
import { intParam } from "./poses";

route("GET", "/grouping", () => {
  const s = loadSettings();
  return { active: s.grouping_active, threshold: s.grouping_threshold, min_size: s.grouping_min_size };
});

function validate(threshold: number, minSize: number): void {
  if (!Number.isFinite(threshold) || !Number.isFinite(minSize)) throw new HttpError(422, "threshold or min_size is not a number");
  if (!(threshold >= 0.02 && threshold <= 0.6) || !(minSize >= 1 && minSize <= 50))
    throw new HttpError(422, "threshold or min_size is outside the supported range");
}

route("GET", "/grouping/preview", async (req) => {
  const threshold = req.num("threshold") ?? 0.15;
  const minSize = req.int("min_size") ?? 20;
  validate(threshold, minSize);
  return G.preview(threshold, minSize);
});

route("POST", "/grouping/apply", (req) => {
  const body = req.json<{ threshold?: number; min_size?: number }>();
  const threshold = body.threshold ?? 0.15;
  const minSize = body.min_size ?? 20;
  validate(threshold, minSize);
  const j = enqueueChain([
    ["group_poses", { threshold, min_size: minSize }],
    ["align_photos", { force: true }],
  ]);
  return { job: jobToDict(j) };
});

route("POST", "/grouping/merge/:cid", (req) => {
  const cid = intParam(req, "cid");
  const into = req.json<{ into?: number }>().into;
  if (typeof into !== "number") throw new HttpError(422, "into: Field required");
  let moved: number;
  try {
    moved = G.merge(cid, into);
  } catch (e) {
    if (e instanceof ReferenceError) throw new HttpError(404, e.message);
    if (e instanceof RangeError) throw new HttpError(422, e.message);
    throw e;
  }
  G.clearCache();
  const j = enqueueChain([["align_photos", { force: true }]]);
  return { moved, job: jobToDict(j) };
});
