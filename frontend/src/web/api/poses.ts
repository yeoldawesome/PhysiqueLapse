/** Pose categories: CRUD, reference photo, examples, classification and alignment jobs (port of api/poses.py). */
import { blobs, db, now, type PoseCategoryRow } from "../db";
import { enqueue, hasJob, jobToDict } from "../jobs";
import { apiPath, BlobReply, HttpError, route, type Req } from "../router";
import { categoryOut, countsByPose } from "../schemas";
import { loadSettings } from "../settings";
import { exampleReport } from "../services/classify";
import { addUpload, deleteExample, exampleKey, thumbKey } from "../services/examples";
import { applyPatch } from "./core";

const ANCHOR_MODES = ["auto", "ears", "face"];
const SCALE_BASES = ["head", "nose_hip", "torso"];
const ROTATION_BASES = ["eyes", "none", "shoulders", "torso"];
const IMMUTABLE = "private, max-age=31536000, immutable";

export function intParam(req: Req, name: string): number {
  const v = req.params[name];
  if (!/^\d+$/.test(v ?? "")) throw new HttpError(422, `${name}: Input should be a valid integer`);
  return parseInt(v, 10);
}

export function getCategory(cid: number): PoseCategoryRow {
  const c = db.get("categories", cid);
  if (!c) throw new HttpError(404, "pose category not found");
  return c;
}

function markCategoryStale(cid: number): void {
  for (const a of db.where("alignments", (r) => r.pose_category_id === cid)) {
    a.stale = true;
    db.put("alignments", a);
  }
}

const pyList = (xs: string[]) => `[${xs.map((x) => `'${x}'`).join(", ")}]`;

interface CategoryIn {
  name?: string | null;
  sort_order?: number | null;
  anchor_mode?: string | null;
  scale_basis?: string | null;
  rotation_basis?: string | null;
  align_method?: string | null;
  normalize_facing?: boolean | null;
  framing_zoom?: number | null;
  framing_dx?: number | null;
  framing_dy?: number | null;
}

function applyBody(c: PoseCategoryRow, body: CategoryIn): void {
  const has = (v: unknown) => v !== null && v !== undefined;
  if (has(body.name) && String(body.name).trim()) c.name = String(body.name).trim();
  if (has(body.sort_order)) c.sort_order = Number(body.sort_order);
  if (has(body.anchor_mode)) {
    if (!ANCHOR_MODES.includes(body.anchor_mode!)) throw new HttpError(422, `anchor_mode must be one of ${pyList(ANCHOR_MODES)}`);
    c.anchor_mode = body.anchor_mode!;
  }
  if (has(body.scale_basis)) {
    if (!SCALE_BASES.includes(body.scale_basis!)) throw new HttpError(422, `scale_basis must be one of ${pyList(SCALE_BASES)}`);
    c.scale_basis = body.scale_basis!;
  }
  if (has(body.rotation_basis)) {
    if (!ROTATION_BASES.includes(body.rotation_basis!)) throw new HttpError(422, `rotation_basis must be one of ${pyList(ROTATION_BASES)}`);
    c.rotation_basis = body.rotation_basis!;
  }
  if (has(body.align_method)) {
    if (!["joints", "body", "head"].includes(body.align_method!)) throw new HttpError(422, "align_method must be joints, body or head");
    c.align_method = body.align_method!;
  }
  if (has(body.normalize_facing)) c.normalize_facing = Boolean(body.normalize_facing);
  if (has(body.framing_zoom)) c.framing_zoom = Math.max(0.25, Math.min(4.0, Number(body.framing_zoom)));
  if (has(body.framing_dx)) c.framing_dx = Math.max(-1.0, Math.min(1.0, Number(body.framing_dx)));
  if (has(body.framing_dy)) c.framing_dy = Math.max(-1.0, Math.min(1.0, Number(body.framing_dy)));
}

const nameTaken = (name: string) => db.first("categories", (c) => c.name.toLowerCase() === name.toLowerCase());

route("GET", "/poses", () => {
  const counts = countsByPose();
  const labels = new Map<number, number>();
  for (const l of db.all("labels")) labels.set(l.pose_category_id, (labels.get(l.pose_category_id) ?? 0) + 1);
  return db
    .all("categories")
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((c) => ({ ...categoryOut(c, counts.get(c.id) ?? 0), label_count: labels.get(c.id) ?? 0 }));
});

route("POST", "/poses", (req) => {
  const body = req.json<CategoryIn>();
  const name = (body.name ?? "").trim();
  if (!name) throw new HttpError(422, "name is required");
  if (nameTaken(name)) throw new HttpError(409, "a category with that name exists");
  const maxOrder = db.all("categories").reduce((m, c) => Math.max(m, c.sort_order), 0);
  const c: PoseCategoryRow = {
    id: 0,
    name,
    sort_order: maxOrder + 1,
    reference_photo_id: null,
    anchor_mode: "auto",
    scale_basis: "torso",
    rotation_basis: "torso",
    align_method: "joints",
    normalize_facing: false,
    framing_zoom: 1.0,
    framing_dx: 0.0,
    framing_dy: 0.0,
    rule_key: null,
    created_at: now(),
  };
  applyBody(c, body);
  db.put("categories", c);
  return categoryOut(c, 0);
});

route("PATCH", "/poses/:cid", (req) => {
  const cid = intParam(req, "cid");
  const c = getCategory(cid);
  const body = req.json<CategoryIn>();
  const snap = (x: PoseCategoryRow) => JSON.stringify([x.align_method, x.anchor_mode, x.scale_basis, x.rotation_basis, x.normalize_facing, x.framing_zoom, x.framing_dx, x.framing_dy]);
  const before = snap(c);
  if (body.name && body.name.trim().toLowerCase() !== c.name.toLowerCase() && nameTaken(body.name.trim()))
    throw new HttpError(409, "a category with that name exists");
  applyBody(c, body);
  if (snap(c) !== before) markCategoryStale(cid);
  db.put("categories", c);
  return categoryOut(c, countsByPose().get(c.id) ?? 0);
});

route("DELETE", "/poses/:cid", async (req) => {
  const cid = intParam(req, "cid");
  const c = getCategory(cid);
  if (c.rule_key === "other") throw new HttpError(422, "the Other category cannot be deleted");
  const other = db.first("categories", (r) => r.rule_key === "other");
  let moved = 0;
  for (const p of db.where("photos", (r) => r.pose_category_id === cid)) {
    p.pose_category_id = other ? other.id : null;
    p.pose_source = p.pose_source === "manual" ? "manual" : "none";
    p.pose_confidence = null;
    p.updated_at = now();
    db.put("photos", p);
    moved++;
  }
  db.deleteWhere("labels", (l) => l.pose_category_id === cid);
  for (const ex of db.where("examples", (e) => e.pose_category_id === cid)) await deleteExample(ex);
  markCategoryStale(cid);
  db.delete("categories", cid);
  return { deleted: cid, moved_to_other: moved };
});

route("POST", "/poses/:cid/reference", (req) => {
  const cid = intParam(req, "cid");
  const c = getCategory(cid);
  const pid = req.json<{ photo_id?: number | null }>().photo_id;
  if (pid === null || pid === undefined) c.reference_photo_id = null;
  else {
    const p = db.get("photos", Number(pid));
    if (!p) throw new HttpError(404, "photo not found");
    if (p.pose_category_id !== cid) {
      // assigning a reference also assigns the pose (manual)
      applyPatch(p, { pose_category_id: cid });
    }
    c.reference_photo_id = p.id;
  }
  markCategoryStale(cid);
  db.put("categories", c);
  return categoryOut(c, countsByPose().get(c.id) ?? 0);
});

function enqueueOr501(type: string, params: Record<string, unknown>) {
  if (!hasJob(type)) throw new HttpError(501, `${type} is not available in this build`);
  return jobToDict(enqueue(type, params));
}

route("POST", "/poses/classify", (req) => {
  const body = req.json<{ ids?: number[] | null; force?: boolean }>();
  return enqueueOr501("classify_poses", { ids: body.ids ?? null, force: Boolean(body.force ?? false) });
});

route("GET", "/poses/examples", () => {
  const rep = exampleReport(loadSettings());
  for (const r of rep) {
    if (r.kind === "photo") {
      const p = db.get("photos", r.id as number);
      r.thumb_url = apiPath(`/photos/${r.id}/thumb`);
      r.flip_horizontal = Boolean(p && p.flip_horizontal);
      r.title = p ? p.original_filename : `photo ${r.id}`;
    } else {
      const ex = db.get("examples", r.id as number);
      r.thumb_url = apiPath(`/poses/examples/${r.id}/thumb`);
      r.flip_horizontal = false;
      r.title = ex ? ex.original_filename : `upload ${r.id}`;
    }
  }
  return rep;
});

route("POST", "/poses/:cid/examples", async (req) => {
  const cat = getCategory(intParam(req, "cid"));
  const st = loadSettings();
  const form = await req.formData();
  const files = form.getAll("files").filter((f): f is File => typeof f !== "string");
  if (!files.length) throw new HttpError(422, "files: Field required");
  const added: number[] = [];
  const rejected: { file: string; reason: string }[] = [];
  for (const f of files) {
    const name = f.name || "image";
    try {
      const ex = await addUpload(cat, name, f, { longSide: st.landmark_input_long_side, tta: st.flip_tta });
      added.push(ex.id);
    } catch (e) {
      if (e instanceof RangeError) rejected.push({ file: name, reason: e.message });
      else rejected.push({ file: name, reason: `could not read: ${(e as Error)?.message ?? e}` });
    }
  }
  return { added, rejected };
});

route("DELETE", "/poses/examples/:eid", async (req) => {
  const ex = db.get("examples", intParam(req, "eid"));
  if (!ex) throw new HttpError(404, "example not found");
  await deleteExample(ex);
  return { ok: true };
});

async function exampleFile(req: Req, key: (id: number) => string) {
  const eid = intParam(req, "eid");
  const b = db.get("examples", eid) ? await blobs.get(key(eid)) : undefined;
  if (!b) throw new HttpError(404, "example not found");
  return new BlobReply(b, "image/jpeg", { cache: IMMUTABLE });
}

route("GET", "/poses/examples/:eid/thumb", (req) => exampleFile(req, thumbKey));
route("GET", "/poses/examples/:eid/image", (req) => exampleFile(req, exampleKey));

route("POST", "/poses/:cid/align", (req) => {
  const cid = intParam(req, "cid");
  getCategory(cid);
  const body = req.json<{ force?: boolean }>();
  return enqueueOr501("align_photos", { pose_category_id: cid, force: Boolean(body.force ?? false) });
});

route("POST", "/poses/align-all", (req) => {
  const body = req.json<{ force?: boolean }>();
  return enqueueOr501("align_photos", { force: Boolean(body.force ?? false) });
});
