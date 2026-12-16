/** Per-photo alignment: editor context, manual override, reset; per-category evaluation (port of api/alignment.py). */
import { db, now, type PhotoRow, type PoseCategoryRow } from "../db";
import { apiPath, HttpError, route } from "../router";
import { alignmentOut } from "../schemas";
import { loadSettings } from "../settings";
import * as A from "../services/align";
import { pyRound } from "../services/features";
import { loadForPhoto, pointsDict } from "../services/landmarks";
import { getCategory, intParam } from "./poses";

function ctxFor(photoId: number): { p: PhotoRow; cat: PoseCategoryRow; cc: A.CategoryContext } {
  const p = db.get("photos", photoId);
  if (!p) throw new HttpError(404, "photo not found");
  if (p.pose_category_id === null) throw new HttpError(422, "assign a pose category first");
  const cat = getCategory(p.pose_category_id);
  try {
    return { p, cat, cc: A.categoryContext(cat, loadSettings()) };
  } catch (e) {
    if (e instanceof A.NoReference) throw new HttpError(409, e.message);
    throw e;
  }
}

const pt = (v: [number, number]) => [pyRound(v[0], 2), pyRound(v[1], 2)];

route("GET", "/alignments/:photo_id/context", (req) => {
  const { p, cat, cc } = ctxFor(intParam(req, "photo_id"));
  const a = db.get("alignments", p.id);
  const data = loadForPhoto(p);
  let src = null;
  if (data && data.detected) {
    const an = A.anchors(pointsDict(data), cat.anchor_mode);
    src = { head: pt(an.head), hip: pt(an.hip_mid), shoulder: pt(an.shoulder_mid) };
  }
  let auto;
  if (data && data.detected && p.id !== cc.reference.id) {
    const [tr, flags] = A.solve(pointsDict(data), cc.target, cat, cc.settings.rotation_clamp_deg);
    auto = { scale: tr.scale, rotation_deg: tr.rotation_deg, tx: tr.tx, ty: tr.ty, flags };
  } else if (p.id === cc.reference.id) {
    const t = cc.target.ref_transform;
    auto = { scale: t.scale, rotation_deg: 0.0, tx: t.tx, ty: t.ty, flags: {} };
  } else {
    const t = A.fitTransform(p.width, p.height, cc.settings.canvas_w, cc.settings.canvas_h);
    auto = { scale: t.scale, rotation_deg: 0.0, tx: t.tx, ty: t.ty, flags: { no_landmarks: true } };
  }
  return {
    photo_id: p.id,
    width: p.width,
    height: p.height,
    flip_horizontal: p.flip_horizontal,
    category: { id: cat.id, name: cat.name },
    reference_photo_id: cc.reference.id,
    is_reference: cc.reference.id === p.id,
    canvas_w: cc.settings.canvas_w,
    canvas_h: cc.settings.canvas_h,
    target: { head: pt(cc.target.head), hip: pt(cc.target.hip_mid), shoulder: pt(cc.target.shoulder_mid) },
    source_anchors: src,
    auto,
    current: alignmentOut(a),
    reference_aligned_url: apiPath(`/photos/${cc.reference.id}/aligned`),
  };
});

interface ManualIn {
  scale?: number | null;
  rotation_deg?: number | null;
  tx?: number | null;
  ty?: number | null;
  head?: number[] | null;
  hip?: number[] | null;
}

route("PUT", "/alignments/:photo_id", async (req) => {
  const { p, cat, cc } = ctxFor(intParam(req, "photo_id"));
  const body = req.json<ManualIn>();
  let tr: A.Transform;
  const has = (v: unknown) => v !== null && v !== undefined;
  if (has(body.head) && has(body.hip)) {
    try {
      tr = A.solveTwoPoint([body.head![0], body.head![1]], [body.hip![0], body.hip![1]], cc.target.head, cc.target.hip_mid);
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
  } else if (has(body.scale) && has(body.rotation_deg) && has(body.tx) && has(body.ty)) {
    if (body.scale! <= 0) throw new HttpError(422, "scale must be positive");
    tr = new A.Transform(body.scale!, body.rotation_deg!, body.tx!, body.ty!);
  } else throw new HttpError(422, "send scale, rotation_deg, tx, ty — or head and hip anchors");
  const a = db.get("alignments", p.id) ?? A.newAlignment(p.id);
  const W = cc.settings.canvas_w;
  const H = cc.settings.canvas_h;
  a.scale = tr.scale;
  a.rotation_deg = tr.rotation_deg;
  a.tx = tr.tx;
  a.ty = tr.ty;
  a.method = "manual";
  a.canvas_w = W;
  a.canvas_h = H;
  a.reference_photo_id = cc.reference.id;
  a.pose_category_id = cat.id;
  a.flags = {};
  a.scale_basis_used = "manual";
  const data = loadForPhoto(p);
  a.residual_px = data && data.detected ? pyRound(A.residuals(pointsDict(data), tr, cc.target, cat.anchor_mode).mean, 2) : null;
  await A.renderAligned(p, tr, W, H);
  a.has_output = true;
  a.stale = false;
  a.computed_at = now();
  db.put("alignments", a);
  return alignmentOut(a);
});

route("DELETE", "/alignments/:photo_id", async (req) => {
  const { p, cc } = ctxFor(intParam(req, "photo_id"));
  const a0 = db.get("alignments", p.id);
  if (a0) {
    a0.method = "auto";
    db.put("alignments", a0);
  }
  const a = await A.alignPhoto(p, cc, { keepManual: false });
  return alignmentOut(a);
});

route("GET", "/poses/:cid/eval", (req) => {
  const cat = getCategory(intParam(req, "cid"));
  return A.evaluateCategory(cat, loadSettings());
});
