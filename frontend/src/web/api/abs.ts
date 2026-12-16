/** Abs group (port of api/abs.py) + the detect_abs and render_closeups jobs. */
import { db } from "../db";
import { fusedJob } from "../services/checks";
import { enqueue, jobToDict, registerJob } from "../jobs";
import { route } from "../router";
import { absSequence, absSummary, ensureCloseup as ensureAbs } from "../services/abs_view";
import { ensureCloseup as ensureFace } from "../services/face_view";

registerJob("detect_abs", { lane: "cv", title: "Find visible abs" }, (ctx, params) => fusedJob("detect_abs", ctx, params));

/**
 * After a manual abs/face toggle or a flip (api/core.ts): render the close-ups of the photos that
 * are flagged visible (photos.py's ensure_closeup calls, done in the background here).
 */
registerJob("render_closeups", { lane: "cv", title: "Render close-ups" }, async (ctx, params) => {
  const ids = ((params.ids as number[] | undefined) ?? []).filter((id) => db.get("photos", id));
  let n = 0;
  for (const [i, id] of ids.entries()) {
    await ctx.checkCancelled();
    const p = db.get("photos", id);
    if (!p) continue;
    try {
      if (p.face_visible && (await ensureFace(p))) n++;
    } catch (e) {
      console.warn(`face close-up failed for ${id}`, e); // a convenience; the flag itself is saved regardless
    }
    try {
      if (p.abs_visible && (await ensureAbs(p))) n++;
    } catch (e) {
      console.warn(`abs close-up failed for ${id}`, e);
    }
    ctx.progress(i + 1, ids.length);
  }
  return { message: `Rendered ${n} close-ups`, rendered: n };
});

route("POST", "/abs/detect", (req) => {
  const b = req.json<{ force?: boolean; ids?: number[] | null }>();
  return jobToDict(enqueue("detect_abs", { force: !!b.force, ids: b.ids ?? null }));
});

route("GET", "/abs/sequence", (req) => absSequence(req.str("from"), req.str("to")));

route("GET", "/abs/summary", () => absSummary());
