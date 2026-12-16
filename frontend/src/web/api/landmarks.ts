/** Landmark extraction trigger (port of api/landmarks.py). Registers the extract_landmarks job. */
import { enqueue, hasJob, jobToDict } from "../jobs";
import { HttpError, route } from "../router";
import "../services/landmarks_job";

route("POST", "/landmarks/extract", (req) => {
  const body = req.json<{ ids?: number[] | null; force?: boolean }>();
  if (!hasJob("extract_landmarks")) throw new HttpError(501, "landmark extraction is not available");
  return jobToDict(enqueue("extract_landmarks", { ids: body.ids ?? null, force: Boolean(body.force ?? false) }));
});
