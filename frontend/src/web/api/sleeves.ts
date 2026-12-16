/** Sleeves check (port of api/sleeves.py) + the detect_sleeves job. */
import { enqueue, jobToDict, registerJob } from "../jobs";
import { route } from "../router";
import { jobDetectSleeves, sleevesSummary } from "../services/sleeves";

registerJob("detect_sleeves", { lane: "cv", title: "Check for sleeves" }, jobDetectSleeves);

route("POST", "/sleeves/detect", (req) => {
  const b = req.json<{ force?: boolean; ids?: number[] | null }>();
  return jobToDict(enqueue("detect_sleeves", { force: !!b.force, ids: b.ids ?? null }));
});

route("GET", "/sleeves/summary", () => sleevesSummary());
