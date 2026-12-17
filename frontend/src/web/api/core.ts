/**
 * Core routes (port of backend/app/api/{dashboard,photos,settings,jobs}.py): health, dashboard,
 * the photo library (list / get / edit / bulk / delete / files), settings, system info and jobs.
 * Also seeds a fresh library like the desktop's db._seed (built-in pose groups, Weight metric).
 */
import { blobs, db, now, type PhotoRow, type PoseCategoryRow } from "../db";
import { onBoot } from "../hooks";
import { decode, makeCanvas, ctx2d, toJpeg, MIME } from "../imaging";
import { cancel, enqueue, hasJob, jobToDict } from "../jobs";
import { apiPath, BASE, BlobReply, HttpError, route, type Req } from "../router";
import { alignmentOut, byTakenAt, categoryOut, photoOut } from "../schemas";
import { DEFAULTS, DEFAULT_NEGATIVE_PROMPTS, DEFAULT_POSITIVE_PROMPTS, kvGet, kvSet, loadSettings, saveSettings } from "../settings";
import { applyFlip } from "../services/landmarks";
import { addDaysNaive, dateFromExif, dateFromFilename, dateFromMtime, parseIsoInput, readExif, resolveDate, type DateResult } from "../services/dates";
import { deletePhoto, queueCloseups } from "../services/ingest";
import { setWeightUnits } from "../services/stats";
import pkg from "../../../package.json";

const IMMUTABLE = "private, max-age=31536000, immutable";
const YEAR = "private, max-age=31536000";

/** FastAPI-style bool query parsing (true/1/yes/on, false/0/no/off). */
export function qBool(req: Req, name: string): boolean | undefined {
  const v = req.query.get(name);
  if (v === null || v === "") return undefined;
  const s = v.toLowerCase();
  if (["true", "1", "yes", "on", "t", "y"].includes(s)) return true;
  if (["false", "0", "no", "off", "f", "n"].includes(s)) return false;
  throw new HttpError(422, `${name}: Input should be a valid boolean`);
}

export function qInt(req: Req, name: string, def?: number): number | undefined {
  const v = req.query.get(name);
  if (v === null || v === "") return def;
  if (!/^\s*[-+]?\d+\s*$/.test(v)) throw new HttpError(422, `${name}: Input should be a valid integer`);
  return parseInt(v, 10);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export function qDate(req: Req, name: string): string | undefined {
  const v = req.query.get(name);
  if (v === null || v === "") return undefined;
  if (!ISO_DATE.test(v) || !parseIsoInput(v)) throw new HttpError(422, `${name}: Input should be a valid date`);
  return v;
}

const idParam = (req: Req, name = "id"): number => {
  const v = req.params[name];
  if (!/^\d+$/.test(v)) throw new HttpError(422, `${name}: Input should be a valid integer`);
  return parseInt(v, 10);
};

function getPhoto(id: number): PhotoRow {
  const p = db.get("photos", id);
  if (!p) throw new HttpError(404, "photo not found");
  return p;
}

// ============================================================================= seeding (db._seed)

export const BUILTIN_CATEGORIES: [string, string, string][] = [
  // name, rule_key, anchor_mode
  ["Front Double Bicep", "front_double_bicep", "auto"],
  ["Back Double Bicep", "back_double_bicep", "ears"],
  ["Front Relaxed", "front_relaxed", "auto"],
  ["Front Lat Spread", "front_lat_spread", "auto"],
  ["Side Arm Down Flex - Left", "side_left", "auto"],
  ["Side Arm Down Flex - Right", "side_right", "auto"],
  ["Mirror Selfie - Front (Phone in Left Hand)", "selfie_front_left", "auto"],
  ["Mirror Selfie - Front (Phone in Right Hand)", "selfie_front_right", "auto"],
  ["Mirror Selfie - Flex (Left Arm)", "selfie_flex_left", "auto"],
  ["Mirror Selfie - Flex (Right Arm)", "selfie_flex_right", "auto"],
  ["Mirror Selfie - Side (Arm Down) - Left Side", "selfie_side_down_left", "auto"],
  ["Mirror Selfie - Side (Arm Down) - Right Side", "selfie_side_down_right", "auto"],
  ["Mirror Selfie - Side (Arm 90) - Left Side", "selfie_side_90_left", "auto"],
  ["Mirror Selfie - Side (Arm 90) - Right Side", "selfie_side_90_right", "auto"],
  ["Other", "other", "auto"],
];

export function newCategory(fields: Partial<PoseCategoryRow> & { name: string }): PoseCategoryRow {
  return {
    id: 0,
    sort_order: 0,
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
    ...fields,
  };
}

/** Same as the desktop's _seed: built-in groups offered once, "Other" always, the Weight metric. */
export function seedLibrary(): void {
  const byKey = (k: string) => db.first("categories", (c) => c.rule_key === k);
  const renames: [string, string, string][] = [
    ["selfie_side", "selfie_side_down", "Mirror Selfie - Side"],
    ["selfie_side_down", "selfie_side_down_right", "Mirror Selfie - Side (Arm Down)"],
    ["selfie_side_90", "selfie_side_90_right", "Mirror Selfie - Side (Arm 90)"],
    ["selfie_flex", "selfie_flex_right", "Mirror Selfie - Flex"],
    ["selfie_front", "selfie_front_right", "Mirror Selfie - Front"],
  ];
  for (const [oldKey, newKey, oldName] of renames) {
    const c = byKey(oldKey);
    if (c && !byKey(newKey)) {
      c.rule_key = newKey;
      if (c.name === oldName) c.name = BUILTIN_CATEGORIES.find(([, k]) => k === newKey)?.[0] ?? c.name;
      if (oldKey !== "selfie_side") c.reference_photo_id = null;
      db.put("categories", c);
    }
  }
  // once: automatic groups were made at 25% framing; they start at 100% now (realign to refresh)
  if (!kvGet("framing_100_migrated", false)) {
    const moved = new Set<number>();
    for (const c of db.where("categories", (x) => x.rule_key === null && x.framing_zoom === 0.25)) {
      c.framing_zoom = 1.0;
      db.put("categories", c);
      moved.add(c.id);
    }
    for (const a of db.where("alignments", (x) => x.pose_category_id !== null && moved.has(x.pose_category_id))) {
      a.stale = true;
      db.put("alignments", a);
    }
    kvSet("framing_100_migrated", true);
  }
  const offeredRow = db.get("settings", "builtin_categories_offered");
  const existing = db.all("categories");
  let offered: Set<string>;
  if (offeredRow) offered = new Set((offeredRow.value?.v as string[]) ?? []);
  else if (existing.length) offered = new Set(BUILTIN_CATEGORIES.map(([, k]) => k));
  else offered = new Set();
  const have = new Set(existing.map((c) => c.rule_key).filter(Boolean) as string[]);
  const names = new Set(existing.map((c) => c.name.toLowerCase()));
  let nextOrder = Math.max(-1, ...existing.map((c) => c.sort_order)) + 1;
  BUILTIN_CATEGORIES.forEach(([name, key, anchor], i) => {
    if (offered.has(key) || have.has(key)) {
      offered.add(key);
      return;
    }
    offered.add(key);
    if (names.has(name.toLowerCase())) {
      const c = db.first("categories", (x) => x.name === name);
      if (c && c.rule_key === null) {
        c.rule_key = key;
        db.put("categories", c);
      }
      return;
    }
    db.insert("categories", newCategory({ name, rule_key: key, sort_order: existing.length ? nextOrder : i, anchor_mode: anchor }));
    nextOrder++;
  });
  db.put("settings", { key: "builtin_categories_offered", value: { v: [...offered].sort() } });
  if (!have.has("other") && !byKey("other")) {
    db.insert("categories", newCategory({ name: "Other", rule_key: "other", sort_order: nextOrder, anchor_mode: "auto" }));
  }
  if (db.count("metrics") === 0) {
    db.insert("metrics", { name: "Weight", unit: "lb", is_builtin: true, sort_order: 0, decimals: 1, kind: "weight" });
  }
}

onBoot(() => seedLibrary(), 0);

// ============================================================================= dashboard

route("GET", "/health", () => ({ status: "ok" }));

const newestFirst = (a: PhotoRow, b: PhotoRow) => {
  // taken_at desc nulls last, id desc
  if (a.taken_at !== b.taken_at) {
    if (a.taken_at === null) return 1;
    if (b.taken_at === null) return -1;
    return a.taken_at < b.taken_at ? 1 : -1;
  }
  return b.id - a.id;
};

function pickNewest(pred: (p: PhotoRow) => boolean): PhotoRow | undefined {
  let best: PhotoRow | undefined;
  for (const p of db.all("photos")) if (pred(p) && (!best || newestFirst(p, best) < 0)) best = p;
  return best;
}

function cover(c: PoseCategoryRow) {
  let p = c.reference_photo_id ? db.get("photos", c.reference_photo_id) : undefined;
  if (!p || p.pose_category_id !== c.id) p = pickNewest((x) => x.pose_category_id === c.id && !x.excluded);
  return p ? { photo_id: p.id, thumb_url: apiPath(`/photos/${p.id}/thumb`), flip_horizontal: p.flip_horizontal } : null;
}

function closeupCover(field: "abs_visible" | "face_visible", kind: string): string | null {
  const p = pickNewest((x) => x[field] === true && !x.excluded);
  return p ? apiPath(`/photos/${p.id}/${kind}`) : null;
}

export function absSummary() {
  const photos = db.all("photos");
  return {
    visible: photos.filter((p) => p.abs_visible === true).length,
    checked: photos.filter((p) => p.abs_score !== null && p.abs_score !== undefined).length,
    unchecked: photos.filter((p) => p.landmarks_status === "ok" && (p.abs_score === null || p.abs_score === undefined)).length,
  };
}

export function faceSummary() {
  const photos = db.all("photos");
  return {
    visible: photos.filter((p) => p.face_visible === true).length,
    checked: photos.filter((p) => p.face_score !== null && p.face_score !== undefined).length,
    unchecked: photos.filter((p) => p.landmarks_status === "ok" && (p.face_score === null || p.face_score === undefined)).length,
  };
}

export function peopleSummary() {
  const c: Record<string, number> = { me: 0, not_me: 0, unsure: 0, no_face: 0, unscanned: 0 };
  let examples = 0;
  const photos = db.all("photos");
  for (const p of photos) {
    const k = p.person_status || "unscanned";
    c[k] = (c[k] ?? 0) + 1;
    if (p.person_label === "me") examples++;
  }
  // the face models ship with the web app (public/models)
  return { ...c, me_examples: examples, total: photos.length, models: 1 };
}

route("GET", "/dashboard", () => {
  const photos = db.all("photos");
  const perPose = new Map<number | null, number>();
  for (const p of photos) perPose.set(p.pose_category_id, (perPose.get(p.pose_category_id) ?? 0) + 1);
  const cats = db.all("categories").sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  let first: string | null = null;
  let last: string | null = null;
  for (const p of photos) {
    if (!p.taken_at) continue;
    if (first === null || p.taken_at < first) first = p.taken_at;
    if (last === null || p.taken_at > last) last = p.taken_at;
  }
  const latest = [...photos].sort((a, b) => (a.created_at === b.created_at ? b.id - a.id : a.created_at < b.created_at ? 1 : -1)).slice(0, 8);
  const activeImports = new Set(db.where("import_sessions", (s) => s.status === "queued" || s.status === "running").map((s) => s.id));
  const alignments = db.all("alignments");
  const counts = {
    photos: photos.length,
    unassigned: perPose.get(null) ?? 0,
    no_date: photos.filter((p) => p.taken_at === null).length,
    low_confidence_date: photos.filter((p) => p.taken_at_confidence === "low").length,
    needs_review: photos.filter((p) => p.pose_needs_review).length,
    landmarks_pending: photos.filter((p) => p.landmarks_status === "pending").length,
    landmarks_missing: photos.filter((p) => p.landmarks_status === "none" || p.landmarks_status === "failed").length,
    aligned: alignments.filter((a) => !a.stale).length,
    alignment_stale: alignments.filter((a) => a.stale).length,
    review_queue: db.count("candidates", (c) => c.decision === "review" && (c.session_id === null || !activeImports.has(c.session_id))),
    active_jobs: db.count("jobs", (j) => j.status === "queued" || j.status === "running"),
    excluded: photos.filter((p) => p.excluded).length,
  };
  let weight = null;
  const wm = db.first("metrics", (m) => m.kind === "weight");
  if (wm) {
    const entries = db.where("metric_entries", (e) => e.metric_id === wm.id).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (entries.length) {
      const f = entries[0];
      const l = entries[entries.length - 1];
      weight = {
        unit: wm.unit,
        latest: l.value,
        latest_date: l.date,
        first: f.value,
        first_date: f.date,
        change: Math.round((l.value - f.value) * 100) / 100,
        entries: entries.length,
      };
    }
  }
  return {
    counts,
    categories: cats.map((c) => ({ ...categoryOut(c, perPose.get(c.id) ?? 0), cover: cover(c) })),
    abs: { ...absSummary(), cover_url: closeupCover("abs_visible", "abs") },
    face: { ...faceSummary(), cover_url: closeupCover("face_visible", "face") },
    people: peopleSummary(),
    date_span: { first, last },
    latest: latest.map((p) => photoOut(p)),
    weight,
  };
});

// ============================================================================= photos: list

type Cmp = (a: PhotoRow, b: PhotoRow) => number;
const str = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const SORTS: Record<string, Cmp> = {
  taken_at_desc: newestFirst,
  taken_at_asc: byTakenAt,
  created_desc: (a, b) => str(b.created_at, a.created_at) || b.id - a.id,
  created_asc: (a, b) => str(a.created_at, b.created_at) || a.id - b.id,
  filename: (a, b) => str(a.original_filename, b.original_filename) || a.id - b.id,
};

/** Photos matching the list filters of GET /photos (query params as in api/photos.py). */
export function filterPhotos(req: Req): PhotoRow[] {
  const conds: ((p: PhotoRow) => boolean)[] = [];
  const poseId = req.query.get("pose_id");
  if (poseId) {
    if (poseId === "none") conds.push((p) => p.pose_category_id === null);
    else {
      if (!/^\s*[-+]?\d+\s*$/.test(poseId)) throw new HttpError(422, "pose_id must be an id or 'none'");
      const id = parseInt(poseId, 10);
      conds.push((p) => p.pose_category_id === id);
    }
  }
  const from = qDate(req, "from");
  if (from) {
    const lo = `${from}T00:00:00`;
    conds.push((p) => p.taken_at !== null && p.taken_at >= lo);
  }
  const to = qDate(req, "to");
  if (to) {
    const hi = `${addDaysNaive(`${to}T00:00:00`, 1)}`;
    conds.push((p) => p.taken_at !== null && p.taken_at < hi);
  }
  const source = req.str("source");
  if (source) conds.push((p) => p.source === source);
  const ds = req.str("date_source");
  if (ds) {
    if (ds === "low_confidence") conds.push((p) => p.taken_at_confidence === "low");
    else conds.push((p) => p.taken_at_source === ds);
  }
  const needsReview = qBool(req, "needs_review");
  if (needsReview !== undefined) conds.push((p) => p.pose_needs_review === needsReview);
  if (qBool(req, "no_date")) conds.push((p) => p.taken_at === null);
  const excluded = req.query.get("excluded") || "all";
  if (excluded === "only") conds.push((p) => p.excluded === true);
  else if (excluded === "hide") conds.push((p) => p.excluded === false);
  const landmarks = req.str("landmarks");
  if (landmarks) conds.push((p) => p.landmarks_status === landmarks);
  const abs = req.str("abs");
  if (abs === "visible") conds.push((p) => p.abs_visible === true);
  else if (abs === "hidden") conds.push((p) => p.abs_visible === false);
  const person = req.str("person");
  if (person === "unscanned") conds.push((p) => p.person_status === null || p.person_status === undefined);
  else if (person && ["me", "not_me", "unsure", "no_face"].includes(person)) conds.push((p) => p.person_status === person);
  if (req.str("face") === "visible") conds.push((p) => p.face_visible === true);
  const sleeves = req.str("sleeves");
  if (sleeves === "hide") conds.push((p) => p.sleeves === null || p.sleeves === undefined || p.sleeves === false);
  else if (sleeves === "only") conds.push((p) => p.sleeves === true);
  const q = req.query.get("q");
  if (q) {
    const needle = q.trim().toLowerCase();
    conds.push((p) => p.original_filename.toLowerCase().includes(needle) || (p.notes ?? "").toLowerCase().includes(needle));
  }
  const flagged = qBool(req, "flagged");
  if (flagged !== undefined) {
    const flaggedIds = new Set(
      db.where("alignments", (a) => a.stale || (a.flags !== null && a.flags !== undefined && Object.keys(a.flags).length > 0)).map((a) => a.photo_id),
    );
    const isFlagged = (p: PhotoRow) => p.landmarks_status === "none" || p.landmarks_status === "failed" || flaggedIds.has(p.id);
    conds.push(flagged ? isFlagged : (p) => !isFlagged(p));
  }
  return db.where("photos", (p) => conds.every((c) => c(p)));
}

route("GET", "/photos", (req) => {
  const page = qInt(req, "page", 1)!;
  const pageSize = qInt(req, "page_size", 120)!;
  if (pageSize > 1000) throw new HttpError(422, "page_size: Input should be less than or equal to 1000");
  const rows = filterPhotos(req);
  const sort = SORTS[req.query.get("sort") ?? ""] ?? SORTS.taken_at_desc;
  rows.sort(sort);
  const total = rows.length;
  const start = Math.max(0, (page - 1) * pageSize);
  const items = pageSize > 0 ? rows.slice(start, start + pageSize) : [];
  return {
    items: items.map((p) => photoOut(p)),
    total,
    page,
    page_size: pageSize,
    pages: Math.max(1, pageSize > 0 ? Math.ceil(total / pageSize) : 1),
  };
});

route("GET", "/photos/:id", (req) => {
  const p = getPhoto(idParam(req));
  const out: Record<string, unknown> = photoOut(p);
  const cat = p.pose_category_id ? db.get("categories", p.pose_category_id) : undefined;
  out.pose_category_name = cat ? cat.name : null;
  out.is_reference = !!(cat && cat.reference_photo_id === p.id);
  out.has_label = !!db.first("labels", (l) => l.photo_id === p.id);
  out.original_path = `Stored in this browser (${p.original_filename})`;
  return out;
});

// ============================================================================= photos: edits

export interface PhotoPatch {
  taken_at?: string | null;
  clear_date?: boolean;
  flip_horizontal?: boolean | null;
  pose_category_id?: number | null;
  clear_pose?: boolean;
  excluded?: boolean | null;
  abs_visible?: boolean | null;
  abs_auto?: boolean;
  sleeves?: boolean | null;
  sleeves_auto?: boolean;
  face_visible?: boolean | null;
  face_auto?: boolean;
  notes?: string | null;
}

const has = (v: unknown) => v !== null && v !== undefined;

/** Validate a PhotoPatch body like pydantic would (types), normalizing taken_at. */
export function parsePatch(raw: unknown): PhotoPatch {
  if (!raw || typeof raw !== "object") throw new HttpError(422, "patch must be an object");
  const b = raw as Record<string, unknown>;
  const out: PhotoPatch = {};
  const bool = (k: keyof PhotoPatch, nullable: boolean) => {
    const v = b[k];
    if (v === undefined || (nullable && v === null)) return;
    if (typeof v !== "boolean") throw new HttpError(422, `${k}: Input should be a valid boolean`);
    (out as Record<string, unknown>)[k] = v;
  };
  if (has(b.taken_at)) {
    const t = parseIsoInput(b.taken_at);
    if (!t) throw new HttpError(422, "taken_at: Input should be a valid datetime");
    out.taken_at = t;
  }
  for (const k of ["clear_date", "clear_pose", "abs_auto", "sleeves_auto", "face_auto"] as const) bool(k, false);
  for (const k of ["flip_horizontal", "excluded", "abs_visible", "sleeves", "face_visible"] as const) bool(k, true);
  if (has(b.pose_category_id)) {
    if (typeof b.pose_category_id !== "number" || !Number.isInteger(b.pose_category_id)) throw new HttpError(422, "pose_category_id: Input should be a valid integer");
    out.pose_category_id = b.pose_category_id;
  }
  if (has(b.notes)) {
    if (typeof b.notes !== "string") throw new HttpError(422, "notes: Input should be a valid string");
    out.notes = b.notes;
  }
  return out;
}

function markAlignmentStale(photoId: number): void {
  const a = db.get("alignments", photoId);
  if (a) {
    a.stale = true;
    db.put("alignments", a);
  }
}

function upsertLabel(p: PhotoRow, categoryId: number): void {
  const feats = db.get("features", p.id);
  const lab = db.first("labels", (l) => l.photo_id === p.id);
  if (!lab) {
    db.insert("labels", { photo_id: p.id, pose_category_id: categoryId, vector: feats ? feats.vector : [], created_at: now() });
  } else {
    lab.pose_category_id = categoryId;
    lab.vector = feats ? feats.vector : lab.vector;
    lab.created_at = now();
    db.put("labels", lab);
  }
}

/**
 * apply_patch from api/photos.py. Returns true when an abs/face close-up should be (re)rendered
 * (the desktop renders it inline; here a "render_closeups" job does, see queueCloseups).
 */
export function applyPatch(p: PhotoRow, patch: PhotoPatch): boolean {
  let changed = false;
  let closeup = false;
  if (patch.clear_date) {
    p.taken_at = null;
    p.taken_at_source = "none";
    p.taken_at_confidence = "low";
    changed = true;
  } else if (has(patch.taken_at)) {
    p.taken_at = patch.taken_at!;
    p.taken_at_source = "manual";
    p.taken_at_confidence = "high";
    changed = true;
  }
  if (has(patch.flip_horizontal) && patch.flip_horizontal !== p.flip_horizontal) {
    p.flip_horizontal = patch.flip_horizontal!;
    p.flip_source = "manual";
    db.delete("features", p.id); // recomputed from the cached landmarks by the next classify job
    if (p.pose_source !== "manual") p.pose_confidence = null; // the pose may have changed side
    markAlignmentStale(p.id);
    changed = true;
  }
  if (patch.clear_pose) {
    p.pose_category_id = null;
    p.pose_confidence = null;
    p.pose_source = "none";
    p.pose_needs_review = false;
    db.deleteWhere("labels", (l) => l.photo_id === p.id);
    markAlignmentStale(p.id);
    changed = true;
  } else if (has(patch.pose_category_id)) {
    const target = patch.pose_category_id!;
    if (!db.get("categories", target)) throw new HttpError(404, "pose category not found");
    if (p.pose_category_id !== target) {
      const cat = p.pose_category_id ? db.get("categories", p.pose_category_id) : undefined;
      if (cat && cat.reference_photo_id === p.id) {
        cat.reference_photo_id = null;
        db.put("categories", cat);
      }
      markAlignmentStale(p.id);
    }
    p.pose_category_id = target;
    p.pose_confidence = 1.0;
    p.pose_source = "manual";
    p.pose_needs_review = false;
    upsertLabel(p, target);
    changed = true;
  }
  if (has(patch.excluded)) {
    p.excluded = patch.excluded!;
    changed = true;
  }
  const st = () => loadSettings();
  if (patch.abs_auto) {
    p.abs_source = has(p.abs_score) ? "auto" : "none";
    if (has(p.abs_score)) p.abs_visible = p.abs_score! >= st().abs_threshold;
    changed = true;
  } else if (has(patch.abs_visible)) {
    p.abs_visible = patch.abs_visible!;
    p.abs_source = "manual";
    changed = true;
  }
  if (patch.sleeves_auto) {
    p.sleeves_source = has(p.sleeves_score) ? "auto" : "none";
    p.sleeves = has(p.sleeves_score) ? p.sleeves_score! < st().sleeves_threshold : null;
    changed = true;
  } else if (has(patch.sleeves)) {
    p.sleeves = patch.sleeves!;
    p.sleeves_source = "manual";
    changed = true;
  }
  if (patch.face_auto) {
    p.face_source = has(p.face_score) ? "auto" : "none";
    p.face_visible = has(p.face_score) ? p.face_score! >= st().face_threshold : null;
    changed = true;
  } else if (has(patch.face_visible)) {
    p.face_visible = patch.face_visible!;
    p.face_source = "manual";
    changed = true;
  }
  if (changed && p.face_visible && (patch.face_visible || patch.face_auto || has(patch.flip_horizontal))) closeup = true;
  if (changed && p.abs_visible && (patch.abs_visible || patch.abs_auto || has(patch.flip_horizontal))) closeup = true;
  if (has(patch.notes)) {
    p.notes = patch.notes || null;
    changed = true;
  }
  if (changed) {
    p.updated_at = now();
    db.put("photos", p);
  }
  return closeup;
}

route("PATCH", "/photos/:id", (req) => {
  const p = getPhoto(idParam(req));
  const patch = parsePatch(req.json());
  if (applyPatch(p, patch)) queueCloseups([p.id]);
  return photoOut(p);
});

/** _rederive: the date again from EXIF / the file name / the file's time / all of them. */
async function rederive(p: PhotoRow, how: string): Promise<DateResult> {
  let exif = {};
  if (how === "exif" || how === "auto") {
    const blob = await blobs.get(`original/${p.id}`);
    if (blob) exif = await readExif(blob);
  }
  const mtime = p.file_mtime_ms ?? null;
  if (how === "exif") {
    const dt = dateFromExif(exif);
    return dt ? { taken_at: dt, source: "exif", confidence: "high" } : { taken_at: null, source: "none", confidence: "low" };
  }
  if (how === "filename") {
    const dt = dateFromFilename(p.original_filename);
    return dt ? { taken_at: dt, source: "filename", confidence: "medium" } : { taken_at: null, source: "none", confidence: "low" };
  }
  if (how === "mtime") {
    const dt = dateFromMtime(mtime);
    return dt ? { taken_at: dt, source: "file_mtime", confidence: "low" } : { taken_at: null, source: "none", confidence: "low" };
  }
  return resolveDate({ exif, filename: p.original_filename, mtimeMs: mtime });
}

route("POST", "/photos/bulk", async (req) => {
  const body = req.json<Record<string, unknown>>();
  if (!Array.isArray(body.ids)) throw new HttpError(422, "ids: Field required");
  const ids = new Set((body.ids as unknown[]).map(Number));
  const patch = has(body.patch) ? parsePatch(body.patch) : null;
  const shift = has(body.date_shift_days) ? Number(body.date_shift_days) : null;
  if (shift !== null && !isFinite(shift)) throw new HttpError(422, "date_shift_days: Input should be a valid number");
  const rederiveFrom = has(body.rederive_date_from) ? String(body.rederive_date_from) : null;
  // validate before touching anything (the desktop rolls back on this error)
  if (patch && !patch.clear_pose && has(patch.pose_category_id) && !db.get("categories", patch.pose_category_id!))
    throw new HttpError(404, "pose category not found");
  const photos = db.where("photos", (p) => ids.has(p.id));
  let touched = 0;
  let skipped = 0;
  const closeups: number[] = [];
  for (const p of photos) {
    if (body.delete) {
      await deletePhoto(p);
      touched++;
      continue;
    }
    if (patch && applyPatch(p, patch)) closeups.push(p.id);
    if (body.accept_pose) {
      if (p.pose_category_id === null) skipped++;
      else if (applyPatch(p, { pose_category_id: p.pose_category_id })) closeups.push(p.id);
    }
    if (body.toggle_flip && applyPatch(p, { flip_horizontal: !p.flip_horizontal })) closeups.push(p.id);
    if (shift) {
      if (p.taken_at === null) skipped++;
      else {
        p.taken_at = addDaysNaive(p.taken_at, shift);
        p.taken_at_source = "manual";
        p.taken_at_confidence = "high";
      }
    }
    if (rederiveFrom) {
      const dr = await rederive(p, rederiveFrom);
      if (dr.taken_at === null) skipped++;
      else {
        p.taken_at = dr.taken_at;
        p.taken_at_source = dr.source;
        p.taken_at_confidence = dr.confidence;
      }
    }
    p.updated_at = now();
    db.put("photos", p);
    touched++;
  }
  queueCloseups(closeups);
  await db.flush();
  return { updated: touched, skipped };
});

route("POST", "/photos/delete-all", (req) => {
  const body = req.json<{ confirm?: string }>();
  if (body.confirm !== "DELETE") throw new HttpError(422, "type DELETE to confirm");
  return jobToDict(enqueue("delete_all_photos", {}, true));
});

route("DELETE", "/photos/:id", async (req) => {
  const id = idParam(req);
  const p = getPhoto(id);
  await deletePhoto(p, { remember: !qBool(req, "forget") });
  return { deleted: id };
});

route("POST", "/photos/:id/reprocess", (req) => {
  const id = idParam(req);
  getPhoto(id);
  const what = (req.json<{ what?: string }>().what ?? "landmarks") as string;
  const type = ({ landmarks: "extract_landmarks", align: "align_photos" } as Record<string, string>)[what];
  if (!type) throw new HttpError(422, "what must be landmarks or align");
  if (!hasJob(type)) throw new HttpError(501, `${what} is not available yet`);
  return jobToDict(enqueue(type, { ids: [id], force: true }, false));
});

// ============================================================================= photos: files

async function blobOr404(key: string, type: string, cache: string, filename?: string): Promise<BlobReply> {
  const b = await blobs.get(key);
  if (!b) throw new HttpError(404, "file missing on disk");
  return new BlobReply(b, type, { cache, filename });
}

route("GET", "/photos/:id/thumb", (req) => {
  const id = idParam(req);
  getPhoto(id);
  return blobOr404(`thumb/${id}`, "image/jpeg", IMMUTABLE);
});

route("GET", "/photos/:id/preview", (req) => {
  const id = idParam(req);
  getPhoto(id);
  return blobOr404(`preview/${id}`, "image/jpeg", IMMUTABLE);
});

const baseName = (n: string) => n.split("/").pop()!.split("\\").pop()!;
const withJpg = (n: string) => {
  const b = baseName(n);
  const i = b.lastIndexOf(".");
  return (i > 0 ? b.slice(0, i) : b) + ".jpg";
};

/** A full-resolution upright JPEG copy of the original (cached as fullres/{id}). */
async function fullresJpeg(p: PhotoRow): Promise<Blob> {
  const key = `fullres/${p.id}`;
  const cached = await blobs.get(key);
  if (cached) return cached;
  const src = await blobs.get(`original/${p.id}`);
  if (!src) throw new HttpError(404, "file missing on disk");
  let bmp: ImageBitmap;
  try {
    bmp = await decode(src);
  } catch {
    throw new HttpError(415, "this browser can't decode the original (HEIC needs Safari)");
  }
  const c = makeCanvas(bmp.width, bmp.height);
  ctx2d(c).drawImage(bmp, 0, 0);
  bmp.close();
  const jpg = await toJpeg(c, 0.92);
  await blobs.put(key, jpg);
  return jpg;
}

route("GET", "/photos/:id/original", async (req) => {
  const p = getPhoto(idParam(req));
  const download = !!qBool(req, "download");
  if (qBool(req, "as_jpeg") || ["heic", "heif"].includes(p.ext.toLowerCase())) {
    return new BlobReply(await fullresJpeg(p), "image/jpeg", { cache: IMMUTABLE, filename: download ? withJpg(p.original_filename) : undefined });
  }
  return blobOr404(`original/${p.id}`, p.mime || MIME[p.ext] || "application/octet-stream", IMMUTABLE, download ? baseName(p.original_filename) : undefined);
});

route("GET", "/photos/:id/aligned", (req) => {
  const id = idParam(req);
  const a = db.get("alignments", id);
  if (!a || !a.has_output) throw new HttpError(404, "not aligned yet");
  return blobOr404(`aligned/${id}`, "image/jpeg", YEAR);
});

route("GET", "/photos/:id/face", (req) => {
  const id = idParam(req);
  getPhoto(id);
  return blobOr404(`face/${id}`, "image/jpeg", YEAR);
});

route("GET", "/photos/:id/abs", (req) => {
  const id = idParam(req);
  getPhoto(id);
  return blobOr404(`abs/${id}`, "image/jpeg", YEAR);
});

route("GET", "/photos/:id/landmarks", (req) => {
  const p = getPhoto(idParam(req));
  const raw = db.get("landmarks", p.id);
  if (!raw) throw new HttpError(404, "no landmarks");
  const { photo_id: _omit, ...data } = applyFlip(raw, p.flip_horizontal) as typeof raw;
  void _omit;
  return { ...data, flip_horizontal: p.flip_horizontal };
});

route("GET", "/photos/:id/alignment", (req) => {
  const id = idParam(req);
  getPhoto(id);
  return alignmentOut(db.get("alignments", id));
});

// ============================================================================= settings

route("GET", "/settings", () => loadSettings());

route("PUT", "/settings", (req) => {
  const patch = req.json<Record<string, unknown>>();
  if ("units" in patch && !["lb", "kg"].includes(patch.units as string)) throw new HttpError(422, "Input should be 'lb' or 'kg'");
  if ("pose_model" in patch && !["lite", "full", "heavy"].includes(patch.pose_model as string)) throw new HttpError(422, "Input should be 'lite', 'full' or 'heavy'");
  for (const k of ["clip_positive_prompts", "clip_negative_prompts"]) {
    if (k in patch && (!Array.isArray(patch[k]) || (patch[k] as unknown[]).some((x) => typeof x !== "string"))) throw new HttpError(422, `${k} must be a list of strings`);
  }
  const before = loadSettings().units;
  const saved = saveSettings(patch);
  if (saved.units !== before) setWeightUnits(saved.units);
  return saved;
});

route("GET", "/settings/defaults", () => ({
  ...structuredClone(DEFAULTS),
  clip_positive_prompts: [...DEFAULT_POSITIVE_PROMPTS],
  clip_negative_prompts: [...DEFAULT_NEGATIVE_PROMPTS],
}));

// ============================================================================= system

const MODEL_FILES: Record<string, string> = {
  pose_lite: "pose_landmarker_lite.task",
  pose_full: "pose_landmarker_full.task",
  pose_heavy: "pose_landmarker_heavy.task",
  face_detector: "face_detection_yunet_2023mar.onnx",
  face_recognizer: "face_recognition_sface_2021dec.onnx",
};

export async function headSize(url: string): Promise<{ present: boolean; bytes: number }> {
  const ctIsHtml = (r: Response) => (r.headers.get("content-type") ?? "").toLowerCase().includes("text/html");
  const length = (r: Response) => {
    const n = Number(r.headers.get("content-length") ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    let r: Response;
    try {
      r = await fetch(url, { method: "HEAD", signal: ctrl.signal });
    } finally {
      clearTimeout(t);
    }
    if (r.ok) {
      if (ctIsHtml(r)) return { present: false, bytes: 0 };
      return { present: true, bytes: length(r) };
    }
  } catch {
    // Try a one-byte range below for servers that reject HEAD.
  }

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    const r = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" }, signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok || ctIsHtml(r)) return { present: false, bytes: 0 };
    const cr = r.headers.get("content-range");
    const total = cr?.match(/\/(\d+)$/);
    if (total) return { present: true, bytes: Number(total[1]) };
    return { present: true, bytes: length(r) };
  } catch {
    return { present: false, bytes: 0 };
  }
}

export async function storageEstimate(): Promise<{ usage: number; quota: number; persisted: boolean }> {
  let usage = 0;
  let quota = 0;
  let persisted = false;
  try {
    const e = await navigator.storage?.estimate?.();
    usage = e?.usage ?? 0;
    quota = e?.quota ?? 0;
  } catch {
    /* not available */
  }
  try {
    persisted = (await navigator.storage?.persisted?.()) ?? false;
  } catch {
    /* not available */
  }
  return { usage, quota, persisted };
}

route("POST", "/system/storage/persist", async () => ({
  persisted: (await navigator.storage?.persist?.()) ?? false,
}));

type ModelInfo = Record<string, { path: string; present: boolean; bytes: number; name?: string }>;

async function clipModelStatus(): Promise<{ present: boolean; bytes: number }> {
  const files = ["clip_web.json", "visual.int8w.onnx", "textual.int8.onnx"];
  const checks = await Promise.all(files.map((f) => headSize(`${BASE}models/clip/${f}`)));
  return {
    present: checks.every((c) => c.present),
    bytes: checks.reduce((n, c) => n + c.bytes, 0),
  };
}

async function webGpuName(): Promise<string | null> {
  try {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string; description?: string } } | null> } }).gpu;
    if (!gpu) return null;
    const a = await gpu.requestAdapter();
    if (!a) return null;
    const i = a.info;
    return [i?.vendor, i?.architecture, i?.description].filter(Boolean).join(" ") || "WebGPU";
  } catch {
    return null;
  }
}

function webGlAvailable(): boolean {
  try {
    const c = makeCanvas(1, 1) as OffscreenCanvas;
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}

route("GET", "/system", async () => {
  const st = loadSettings();
  const est = await storageEstimate();
  const out: ModelInfo = {};
  await Promise.all(
    Object.entries(MODEL_FILES).map(async ([k, f]) => {
      const path = `${BASE}models/${f}`;
      out[k] = { path, ...(await headSize(path)) };
    }),
  );
  out.clip = { path: `${BASE}models/clip/`, ...(await clipModelStatus()), name: "ViT-B-32 / laion2b_s34b_b79k (loaded on first use)" };
  const gpu = await webGpuName();
  const deps = (pkg as { dependencies?: Record<string, string> }).dependencies ?? {};
  const free = est.quota ? Math.max(0, est.quota - est.usage) : 0;
  return {
    data_dir: "Browser storage (IndexedDB)",
    db_path: "IndexedDB: physiquelapse",
    disk_free_gb: Math.round((free / 1e9) * 10) / 10,
    data_size_mb: Math.round((est.usage / 1e6) * 10) / 10,
    quota_mb: Math.round((est.quota / 1e6) * 10) / 10,
    persisted: est.persisted,
    photos: db.count("photos"),
    models: out,
    active_pose_model: st.pose_model,
    ffmpeg: null,
    acceleration: {
      clip: gpu ? `WebGPU (${gpu})` : "WebAssembly (CPU)",
      video: typeof (globalThis as { VideoEncoder?: unknown }).VideoEncoder !== "undefined" ? "WebCodecs" : "not available",
      pose: webGlAvailable() ? "WebGL (MediaPipe)" : "CPU (MediaPipe)",
    },
    versions: {
      app: (pkg as { version?: string }).version ?? null,
      browser: typeof navigator !== "undefined" ? navigator.userAgent : null,
      "onnxruntime-web": deps["onnxruntime-web"] ?? null,
      mediapipe: deps["@mediapipe/tasks-vision"] ?? null,
      react: deps.react ?? null,
    },
    bind: typeof location !== "undefined" ? location.origin + BASE : BASE,
  };
});

interface GpuTestResult {
  ok: boolean;
  device: string;
  on_gpu: boolean;
  wanted: "GPU" | "CPU";
  gpu_names?: string[];
  error: string | null;
}
let gpuTest: GpuTestResult | null = null;

async function runGpuTest(): Promise<GpuTestResult> {
  const gpu = await webGpuName();
  if (gpu) return { ok: true, device: "WebGPU", on_gpu: true, wanted: "GPU", gpu_names: [gpu], error: null };
  if (webGlAvailable()) return { ok: true, device: "WebAssembly (CPU); WebGL for pose detection", on_gpu: false, wanted: "CPU", error: null };
  return { ok: true, device: "WebAssembly (CPU)", on_gpu: false, wanted: "CPU", error: null };
}

route("GET", "/system/gpu-test", () => ({ image_model: gpuTest }));
route("POST", "/system/gpu-test", async (req) => {
  if (!gpuTest || qBool(req, "force")) gpuTest = await runGpuTest();
  return { image_model: gpuTest };
});

// Model files ship with the web app; report deployment availability, never offer a download.
route("GET", "/system/models", async () => {
  const st = loadSettings();
  const variant = st.pose_model === "lite" || st.pose_model === "heavy" ? st.pose_model : "full";
  const poseKey = `pose_${variant}`;
  const poseFile = MODEL_FILES[poseKey];
  const poseCheck = await headSize(`${BASE}models/${poseFile}`);
  const faceDetector = await headSize(`${BASE}models/${MODEL_FILES.face_detector}`);
  const faceRecognizer = await headSize(`${BASE}models/${MODEL_FILES.face_recognizer}`);
  const clip = await clipModelStatus();
  const approx: Record<string, number> = {
    pose_lite: 6,
    pose_full: 10,
    pose_heavy: 31,
    face_detector: 1,
    face_recognizer: 37,
    clip: 576,
  };
  const labels: Record<string, string> = {
    pose_lite: "pose model (lite)",
    pose_full: "pose model (full)",
    pose_heavy: "pose model (heavy)",
    face_detector: "face detector",
    face_recognizer: "face recognizer",
    clip: "image model (CLIP)",
  };
  const checks: [string, boolean][] = [
    [poseKey, poseCheck.present],
    ["face_detector", faceDetector.present],
    ["face_recognizer", faceRecognizer.present],
    ["clip", clip.present],
  ];
  const missing = checks
    .filter(([, present]) => !present)
    .map(([key]) => ({ key, label: labels[key], approx_mb: approx[key] }));
  return { missing, missing_mb: missing.reduce((n, m) => n + m.approx_mb, 0) };
});
route("POST", "/system/models/download", () => {
  throw new HttpError(501, "the web app downloads its models automatically on first use");
});

// ============================================================================= jobs

route("GET", "/jobs", (req) => {
  const active = qBool(req, "active");
  const limit = qInt(req, "limit", 30)!;
  let rows = db.all("jobs");
  if (active) rows = rows.filter((j) => j.status === "queued" || j.status === "running");
  rows.sort((a, b) => b.id - a.id);
  return rows.slice(0, Math.max(0, limit)).map(jobToDict);
});

route("GET", "/jobs/:id", (req) => {
  const j = db.get("jobs", idParam(req));
  if (!j) throw new HttpError(404, "job not found");
  return jobToDict(j);
});

route("POST", "/jobs/:id/cancel", (req) => {
  const j = cancel(idParam(req));
  if (!j) throw new HttpError(404, "job not found");
  return jobToDict(j);
});

/** Remove a finished job (failed, cancelled or done) from the list. */
route("DELETE", "/jobs/:id", (req) => {
  const j = db.get("jobs", idParam(req));
  if (!j) throw new HttpError(404, "job not found");
  if (j.status === "queued" || j.status === "running") throw new HttpError(409, "job is still active: cancel it first");
  db.delete("jobs", j.id);
  return { deleted: 1 };
});

/** Remove every failed and cancelled job. */
route("POST", "/jobs/clear-failed", () => {
  const n = db.deleteWhere("jobs", (j) => j.status === "failed" || j.status === "cancelled");
  return { deleted: n };
});

route("POST", "/jobs/:id/retry", (req) => {
  const j = db.get("jobs", idParam(req));
  if (!j) throw new HttpError(404, "job not found");
  if (j.status === "queued" || j.status === "running") throw new HttpError(409, "job is still active");
  const { _resumed: _r, ...params } = (j.params ?? {}) as Record<string, unknown>;
  void _r;
  if (!hasJob(j.type)) throw new HttpError(501, `${j.type.replace(/_/g, " ")} is not available in the web app`);
  return jobToDict(enqueue(j.type, params, true));
});
