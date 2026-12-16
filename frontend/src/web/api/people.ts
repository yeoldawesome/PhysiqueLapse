/** Filter people (port of api/people.py) + the scan_people job. */
import { blobs, db, type PhotoRow } from "../db";
import { fusedJob } from "../services/checks";
import { enqueue, jobToDict, registerJob } from "../jobs";
import { apiPath, BlobReply, HttpError, route } from "../router";
import { faceCropIds, faceCropKey, setLabel, suggestions, summary } from "../services/people";

registerJob("scan_people", { lane: "cv", title: "Find faces (filter people)" }, (ctx, params) => fusedJob("scan_people", ctx, params));

function item(p: PhotoRow, crops: Set<number>) {
  return {
    id: p.id,
    taken_at: p.taken_at,
    thumb_url: apiPath(`/photos/${p.id}/thumb`),
    face_url: crops.has(p.id) ? apiPath(`/people/face/${p.id}`) : null,
    flip_horizontal: p.flip_horizontal,
    status: p.person_status,
    label: p.person_label,
    score: p.person_score,
    original_filename: p.original_filename,
  };
}

route("POST", "/people/scan", (req) => {
  const b = req.json<{ force?: boolean }>();
  return jobToDict(enqueue("scan_people", { force: !!b.force }));
});

route("GET", "/people/summary", () => summary());

route("GET", "/people/suggestions", async (req) => {
  const crops = await faceCropIds();
  const out = [];
  for (const pid of suggestions(req.int("limit") ?? 60)) {
    const p = db.get("photos", pid);
    if (p && p.person_label === null) out.push(item(p, crops));
  }
  return out;
});

route("GET", "/people/list", async (req) => {
  const status = req.str("status") ?? "";
  if (!["me", "not_me", "unsure", "no_face", "examples"].includes(status)) throw new HttpError(422, "unknown status");
  const photos = db.where("photos", (p) => (status === "examples" ? p.person_label === "me" : p.person_status === status));
  photos.sort((a, b) => (a.person_score ?? 9) - (b.person_score ?? 9) || a.id - b.id);
  const crops = await faceCropIds();
  return photos.map((p) => item(p, crops));
});

route("POST", "/people/label", (req) => {
  const b = req.json<{ ids?: unknown; label?: unknown }>();
  const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is number => Number.isInteger(x)) : [];
  if (!ids.length || ids.length > 5000) throw new HttpError(422, "ids: 1 to 5000 photo ids");
  const label = b.label ?? null;
  if (label !== null && label !== "me" && label !== "not_me") throw new HttpError(422, "label must be me, not_me or null");
  return setLabel(ids, label as string | null);
});

route("GET", "/people/face/:id", async (req) => {
  const b = await blobs.get(faceCropKey(Number(req.params.id)));
  if (!b) throw new HttpError(404, "no face crop");
  return new BlobReply(b, "image/jpeg", { cache: "private, max-age=3600" });
});
