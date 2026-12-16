/** Response shapes (port of backend/app/schemas.py). URLs carry the app's base path. */
import { db, type AlignmentRow, type ImportCandidateRow, type ImportSessionRow, type PhotoRow, type PoseCategoryRow } from "./db";
import { apiPath } from "./router";

const ver = (iso: string | null | undefined) => (iso ? Math.floor(new Date(iso).getTime() / 1000) : 0);

export function photoOut(p: PhotoRow, a: AlignmentRow | null | undefined = db.get("alignments", p.id)) {
  const aligned_url = a && a.has_output && !a.stale ? apiPath(`/photos/${p.id}/aligned?v=${ver(a.computed_at)}`) : null;
  return {
    id: p.id,
    sha256: p.sha256,
    original_filename: p.original_filename,
    ext: p.ext,
    source: p.source,
    source_ref: p.source_ref,
    width: p.width,
    height: p.height,
    taken_at: p.taken_at,
    taken_at_source: p.taken_at_source,
    taken_at_confidence: p.taken_at_confidence,
    flip_horizontal: p.flip_horizontal,
    flip_source: p.flip_source,
    pose_category_id: p.pose_category_id,
    pose_confidence: p.pose_confidence,
    pose_source: p.pose_source,
    pose_needs_review: p.pose_needs_review,
    landmarks_status: p.landmarks_status,
    landmarks_quality: p.landmarks_quality,
    excluded: p.excluded,
    abs_visible: p.abs_visible,
    abs_score: p.abs_score,
    abs_source: p.abs_source,
    sleeves: p.sleeves,
    sleeves_score: p.sleeves_score,
    sleeves_source: p.sleeves_source,
    face_visible: p.face_visible,
    person_label: p.person_label,
    person_status: p.person_status,
    person_score: p.person_score,
    face_score: p.face_score,
    face_source: p.face_source,
    notes: p.notes,
    created_at: p.created_at,
    updated_at: p.updated_at,
    thumb_url: apiPath(`/photos/${p.id}/thumb`),
    preview_url: apiPath(`/photos/${p.id}/preview`),
    original_url: apiPath(`/photos/${p.id}/original`),
    aligned_url,
    alignment: a ? alignmentOut(a) : null,
  };
}

export function alignmentOut(a: AlignmentRow | null | undefined) {
  if (!a) return null;
  return {
    photo_id: a.photo_id,
    reference_photo_id: a.reference_photo_id,
    pose_category_id: a.pose_category_id,
    canvas_w: a.canvas_w,
    canvas_h: a.canvas_h,
    scale: a.scale,
    rotation_deg: a.rotation_deg,
    tx: a.tx,
    ty: a.ty,
    method: a.method,
    scale_basis_used: a.scale_basis_used,
    flags: a.flags ?? {},
    residual_px: a.residual_px,
    joint_residual_px: a.joint_residual_px,
    stale: a.stale,
    has_output: a.has_output,
    computed_at: a.computed_at,
  };
}

export function categoryOut(c: PoseCategoryRow, count = 0) {
  return {
    id: c.id,
    name: c.name,
    sort_order: c.sort_order,
    reference_photo_id: c.reference_photo_id,
    anchor_mode: c.anchor_mode,
    scale_basis: c.scale_basis,
    rotation_basis: c.rotation_basis,
    align_method: c.align_method ?? "joints",
    normalize_facing: c.normalize_facing,
    framing_zoom: c.framing_zoom,
    framing_dx: c.framing_dx,
    framing_dy: c.framing_dy,
    rule_key: c.rule_key,
    is_builtin: c.rule_key !== null,
    photo_count: count,
  };
}

export function sessionOut(s: ImportSessionRow) {
  return {
    id: s.id,
    kind: s.kind,
    root_path: s.root_path,
    status: s.status,
    counts: s.counts ?? {},
    options: s.options ?? {},
    job_id: s.job_id,
    created_at: s.created_at,
    finished_at: s.finished_at,
  };
}

export function candidateOut(c: ImportCandidateRow) {
  return {
    id: c.id,
    session_id: c.session_id,
    file_path: c.file_path,
    file_name: c.file_name,
    sha256: c.sha256,
    source_date: c.source_date,
    date_source: c.date_source,
    media_type: c.media_type,
    clip_score: c.clip_score,
    pose_score: c.pose_score,
    score: c.score,
    decision: c.decision,
    decided_by: c.decided_by,
    photo_id: c.photo_id,
    duplicate_of_photo_id: c.duplicate_of_photo_id,
    error: c.error,
    created_at: c.created_at,
    decided_at: c.decided_at,
    thumb_url: c.media_type === "image" ? apiPath(`/imports/candidates/${c.id}/thumb`) : null,
  };
}

/** Photo counts per pose category id (null key = unassigned). */
export function countsByPose(): Map<number | null, number> {
  const m = new Map<number | null, number>();
  for (const p of db.all("photos")) m.set(p.pose_category_id, (m.get(p.pose_category_id) ?? 0) + 1);
  return m;
}

/** Sort helper: taken_at with nulls last, then id. */
export function byTakenAt(a: PhotoRow, b: PhotoRow): number {
  if (a.taken_at === b.taken_at) return a.id - b.id;
  if (a.taken_at === null) return 1;
  if (b.taken_at === null) return -1;
  return a.taken_at < b.taken_at ? -1 : 1;
}
