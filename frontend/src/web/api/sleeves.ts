/** Sleeves check (port of api/sleeves.py) + the detect_sleeves job. */
import { fusedJob } from "../services/checks";
import { enqueue, jobToDict, registerJob } from "../jobs";
import { route } from "../router";
import { sleevesSummary } from "../services/sleeves";

registerJob("detect_sleeves", { lane: "cv", title: "Check for sleeves" }, (ctx, params) => fusedJob("detect_sleeves", ctx, params));

route("POST", "/sleeves/detect", (req) => {
  const b = req.json<{ force?: boolean; ids?: number[] | null }>();
  return jobToDict(enqueue("detect_sleeves", { force: !!b.force, ids: b.ids ?? null }));
});

route("GET", "/sleeves/summary", () => sleevesSummary());
