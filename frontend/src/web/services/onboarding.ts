/**
 * First run: the tutorial, then automatic pose grouping (port of services/onboarding.py).
 * 1. import photos and find body landmarks; 2. preview groups; 3. apply groups and align.
 */
import { db, type PhotoRow, type PoseCategoryRow } from "../db";
import { registerJob } from "../jobs";
import { loadSettings } from "../settings";
import * as F from "./features";
import { ensureFeatures, ruleScores } from "./classify";
import { siblingMap } from "./examples";

export const MAX_CANDIDATES = 60;

export function poseSetupDone(): boolean {
  const s = loadSettings();
  return Boolean(s.grouping_active || s.pose_setup_done);
}

/** Photos that show the user's body: a person was found, not excluded, not marked as someone else. */
export const isPhysique = (p: PhotoRow) => p.landmarks_status === "ok" && !p.excluded && (p.person_status === null || p.person_status !== "not_me");

export function status() {
  const st = loadSettings();
  const photos = db.count("photos");
  const pending = db.count("photos", (p) => p.landmarks_status === "pending");
  const physique = db.count("photos", isPhysique);
  const done = poseSetupDone();
  const stage = photos === 0 ? "import" : done ? "done" : pending ? "prepare" : "group";
  return {
    stage,
    show_tutorial: !st.tutorial_seen && photos === 0,
    tutorial_seen: st.tutorial_seen,
    pose_setup_done: done,
    skipped: st.pose_setup_skipped,
    photos,
    landmarks_pending: pending,
    physique_photos: physique,
    features_ready: physique,
  };
}

/** The poses to ask about, in order, with their mirror partner and the examples picked so far. */
export function poses() {
  const cats = db.where("categories", (c) => c.rule_key === null || c.rule_key !== "other").sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const sib = siblingMap();
  const labels = new Map<number, number[]>();
  for (const lab of db.all("labels").sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))) {
    if (!labels.has(lab.pose_category_id)) labels.set(lab.pose_category_id, []);
    labels.get(lab.pose_category_id)!.push(lab.photo_id);
  }
  const uploads = new Map<number, number>();
  for (const e of db.all("examples")) uploads.set(e.pose_category_id, (uploads.get(e.pose_category_id) ?? 0) + 1);
  return cats.map((c) => ({
    id: c.id,
    name: c.name,
    rule_key: c.rule_key,
    mirror_id: sib.get(c.id) ?? null,
    examples: labels.get(c.id) ?? [],
    uploaded: uploads.get(c.id) ?? 0,
  }));
}

/** The user's physique photos most likely to show this pose, best first (photos picked for another pose left out). */
export function candidates(cat: PoseCategoryRow, limit = MAX_CANDIDATES) {
  const labeled = new Map(db.all("labels").map((l) => [l.photo_id, l.pose_category_id]));
  const n = F.FEATURE_NAMES.length;
  const rows: [PhotoRow, number[]][] = [];
  for (const p of db.where("photos", isPhysique)) {
    const f = db.get("features", p.id);
    if (f) rows.push([p, f.vector]);
  }
  const mine = rows.filter(([p, v]) => labeled.get(p.id) === cat.id && v.length === n).map(([, v]) => v);
  const out: { photo_id: number; score: number; picked: boolean; taken_at: string | null }[] = [];
  for (const [p, vec] of rows) {
    if (labeled.has(p.id) && labeled.get(p.id) !== cat.id) continue;
    if (!vec?.length || vec.length !== n) continue;
    let score = cat.rule_key ? (ruleScores(vec)[cat.rule_key] ?? 0.0) : 0.0;
    if (mine.length) {
      const d = Math.min(...mine.map((m) => Math.sqrt(m.reduce((s, x, i) => s + (vec[i] - x) ** 2, 0))));
      score = 0.5 * score + 0.5 / (1.0 + d);
    }
    out.push({ photo_id: p.id, score: F.pyRound(score, 4), picked: labeled.get(p.id) === cat.id, taken_at: p.taken_at });
  }
  out.sort((a, b) => Number(a.picked === false) - Number(b.picked === false) || b.score - a.score || ((a.taken_at ?? "") < (b.taken_at ?? "") ? -1 : (a.taken_at ?? "") > (b.taken_at ?? "") ? 1 : 0));
  return out.slice(0, limit);
}

registerJob("pose_setup_prepare", { lane: "cv", title: "Prepare pose setup" }, async (ctx) => {
  const photos = db.where("photos", (p) => p.landmarks_status === "ok");
  const total = photos.length;
  let i = 0;
  for (const p of photos) {
    i++;
    await ctx.checkCancelled();
    ensureFeatures(p);
    if (i % 50 === 0) ctx.progress(i, total, `Reading poses: ${i}/${total}`);
  }
  const n = db.count("photos", isPhysique);
  return { message: `${n} photos show your physique, ready for the pose examples`, physique_photos: n };
});
