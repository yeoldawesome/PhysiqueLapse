/** Face group (port of api/faces.py) + the detect_faces job. */
import { fusedJob } from "../services/checks";
import { enqueue, jobToDict, registerJob } from "../jobs";
import { route } from "../router";
import { faceSequence, faceSummary } from "../services/face_view";

registerJob("detect_faces", { lane: "cv", title: "Find faces" }, (ctx, params) => fusedJob("detect_faces", ctx, params));

route("POST", "/faces/detect", (req) => {
  const b = req.json<{ force?: boolean; ids?: number[] | null }>();
  return jobToDict(enqueue("detect_faces", { force: !!b.force, ids: b.ids ?? null }));
});

route("GET", "/faces/sequence", (req) => faceSequence(req.str("from"), req.str("to")));

route("GET", "/faces/summary", () => faceSummary());
