/** First-run tutorial and automatic pose grouping status (port of api/onboarding.py). */
import { db } from "../db";
import { enqueueChain, jobToDict } from "../jobs";
import { HttpError, route } from "../router";
import { saveSettings } from "../settings";
import * as O from "../services/onboarding";
import { getCategory, intParam } from "./poses";

route("GET", "/onboarding", () => O.status());

route("PATCH", "/onboarding", (req) => {
  const body = req.json<{ tutorial_seen?: boolean | null; skipped?: number[] | null }>();
  const patch: Record<string, unknown> = {};
  if (body.tutorial_seen !== null && body.tutorial_seen !== undefined) patch.tutorial_seen = body.tutorial_seen;
  if (body.skipped !== null && body.skipped !== undefined) patch.pose_setup_skipped = body.skipped;
  if (Object.keys(patch).length) saveSettings(patch);
  return O.status();
});

const activeJob = (types: string[]) => db.first("jobs", (j) => types.includes(j.type) && (j.status === "queued" || j.status === "running"));

route("POST", "/onboarding/prepare", () => {
  const running = activeJob(["extract_landmarks"]);
  if (running) return { job: jobToDict(running) };
  return { job: jobToDict(enqueueChain([["extract_landmarks", {}]])) };
});

route("GET", "/onboarding/poses", () => O.poses());

route("GET", "/onboarding/poses/:cid/candidates", (req) => {
  const cat = getCategory(intParam(req, "cid"));
  const limit = req.int("limit") ?? O.MAX_CANDIDATES;
  if (Number.isNaN(limit)) throw new HttpError(422, "limit: Input should be a valid integer");
  return O.candidates(cat, Math.max(1, Math.min(200, limit)));
});

route("POST", "/onboarding/finish", () => {
  saveSettings({ pose_setup_done: true, pose_setup_skipped: [] });
  const j = enqueueChain([
    ["group_poses", {}],
    ["align_photos", { force: true }],
  ]);
  return { job: jobToDict(j), status: O.status() };
});

route("POST", "/onboarding/process-all", () => {
  saveSettings({ pose_setup_skipped: [] });
  const j = enqueueChain([
    ["extract_landmarks", { force: true }],
    ["group_poses", {}],
    ["align_photos", { force: true }],
  ]);
  return { job: jobToDict(j), status: O.status() };
});
