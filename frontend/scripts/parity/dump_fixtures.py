"""Dump parity fixtures from the desktop library (read-only) for the web build's vitest parity tests.

Usage (from the repo root):
    .venv\\Scripts\\python frontend\\scripts\\parity\\dump_fixtures.py <library data dir> <output dir>

Reads data/physiquelapse.db (opened read-only), data/derived/landmarks/*.json and
data/derived/masks/*.png. Never writes to the library. Expected values are computed by the
desktop's own Python code (backend/app/services), imported read-only.

Writes to <output dir>:
    library.json     photos, categories, alignments, measurements, settings, raw landmarks
    expected.json    features, rule scores, rule predictions, grouping, alignment solves, measurements
    masks.json       body masks (packbits + zlib + base64) for the measurement check
"""

from __future__ import annotations

import base64
import json
import math
import os
import sqlite3
import sys
import zlib
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
data_dir = Path(sys.argv[1]).resolve()
out_dir = Path(sys.argv[2]).resolve()
out_dir.mkdir(parents=True, exist_ok=True)
# point the backend's config somewhere harmless: nothing below touches the database through it
os.environ["DATA_DIR"] = str(out_dir / "_unused_data_dir")
sys.path.insert(0, str(ROOT / "backend"))

from app.services import align as A  # noqa: E402
from app.services import classify as C  # noqa: E402
from app.services import features as F  # noqa: E402
from app.services import grouping as G  # noqa: E402
from app.services import landmarks as L  # noqa: E402
from app.services import measure as M  # noqa: E402

con = sqlite3.connect(f"file:{data_dir / 'physiquelapse.db'}?mode=ro", uri=True)
con.row_factory = sqlite3.Row


def rows(q: str) -> list[dict]:
    return [dict(r) for r in con.execute(q)]


def as_bool(d: dict, *keys: str) -> dict:
    for k in keys:
        if d.get(k) is not None:
            d[k] = bool(d[k])
    return d


def iso(v):
    return v.replace(" ", "T")[:19] if isinstance(v, str) else v


settings = {r["key"]: json.loads(r["value"])["v"] for r in rows("select key, value from settings")}
photos = rows(
    "select id, width, height, taken_at, flip_horizontal, flip_source, pose_category_id, pose_confidence, pose_source, "
    "pose_needs_review, landmarks_status, landmarks_quality, excluded, person_status, updated_at from photos order by id"
)
for p in photos:
    as_bool(p, "flip_horizontal", "pose_needs_review", "excluded")
    p["taken_at"] = iso(p["taken_at"])
    p["updated_at"] = iso(p["updated_at"])
cats = rows("select * from pose_categories order by id")
for c in cats:
    as_bool(c, "normalize_facing")
alignments = rows("select * from alignments order by photo_id")
for a in alignments:
    a["flags"] = json.loads(a["flags"] or "{}")
    a["computed_at"] = iso(a["computed_at"])
    as_bool(a, "stale")
measurements = rows("select photo_id, version, torso_px, data, computed_at from photo_measurements order by photo_id")
for m in measurements:
    m["data"] = json.loads(m["data"] or "{}")
    m["computed_at"] = iso(m.get("computed_at"))

lm_dir = data_dir / "derived" / "landmarks"
landmarks = {}
for p in photos:
    f = lm_dir / f"{p['id']}.json"
    if f.exists():
        landmarks[p["id"]] = json.loads(f.read_text())

json.dump(
    {"settings": settings, "photos": photos, "categories": cats, "alignments": alignments, "measurements": measurements, "landmarks": landmarks},
    open(out_dir / "library.json", "w"),
)
print(f"library: {len(photos)} photos, {len(landmarks)} landmark files")

by_id = {p["id"]: p for p in photos}
expected: dict = {}


def displayed(pid: int):
    raw = landmarks.get(pid)
    return L.apply_flip(raw, bool(by_id[pid]["flip_horizontal"])) if raw else None


# (a) features + (e) rules ------------------------------------------------------------
all_keys = [k for k in C.rule_scores([0.0] * len(F.FEATURE_NAMES))]
cats_by_key = {k: i + 1 for i, k in enumerate(all_keys + ["other"])}
feats, scores, preds = {}, {}, {}
for pid in landmarks:
    vec = F.compute(displayed(pid))
    if vec is None:
        continue
    feats[pid] = vec
    scores[pid] = C.rule_scores(vec)
    pr = C.predict_rules(vec, cats_by_key)
    preds[pid] = [pr.category_id, pr.confidence]
expected["features"] = feats
expected["rule_scores"] = scores
expected["rule_cats_by_key"] = cats_by_key
expected["rule_predictions"] = preds
print(f"features: {len(feats)}")

# (b) grouping --------------------------------------------------------------------------
clamp = float(settings.get("rotation_clamp_deg", 45.0))
threshold = float(settings.get("grouping_threshold", 0.15))
min_size = int(settings.get("grouping_min_size", 20))
ids = [p["id"] for p in photos if p["landmarks_status"] == "ok" and not p["excluded"] and (p["person_status"] is None or p["person_status"] != "not_me")]
keep, pts_, vis_, tor_, face_, facing_ = [], [], [], [], [], []
for pid in ids:
    data = displayed(pid)
    if not data or not data.get("detected"):
        continue
    pts = L.points_dict(data)
    if any(n not in pts for n in G.JOINTS):
        continue
    pts_.append([[pts[n]["x_px"], pts[n]["y_px"]] for n in G.JOINTS])
    vis_.append([pts[n]["visibility"] >= G.VIS for n in G.JOINTS])
    try:
        t = G.upper_body_scale(pts)
    except Exception:
        t = math.nan
    tor_.append(t)
    fa, fc = G._face_terms(pts, t)
    face_.append(fa)
    facing_.append(fc)
    keep.append(pid)
ps = G.PoseSet(keep, np.asarray(pts_, np.float64), np.asarray(vis_, bool), np.asarray(tor_, np.float64), np.asarray(face_, bool), np.asarray(facing_, np.float64))
D = G.distance_matrix(ps, clamp)
groups, ungrouped = G.cluster(ps, D, threshold, min_size)
rng = np.random.default_rng(0)
sample = [(int(i), int(j)) for i, j in zip(rng.integers(0, len(keep), 3000), rng.integers(0, len(keep), 3000))]
expected["grouping"] = {
    "clamp": clamp,
    "threshold": threshold,
    "min_size": min_size,
    "ids": keep,
    "groups": [{"members": g.members, "medoid": g.medoid, "spread": g.spread} for g in groups],
    "ungrouped": ungrouped,
    "d_sample": [[i, j, float(D[i, j])] for i, j in sample],
    "d_row0": [float(x) for x in D[0]],
}


def pose_set(pids):
    k, a, b, c, d, e = [], [], [], [], [], []
    for pid in pids:
        data = displayed(pid)
        if not data or not data.get("detected"):
            continue
        pts = L.points_dict(data)
        if any(n not in pts for n in G.JOINTS):
            continue
        a.append([[pts[n]["x_px"], pts[n]["y_px"]] for n in G.JOINTS])
        b.append([pts[n]["visibility"] >= G.VIS for n in G.JOINTS])
        t = G.upper_body_scale(pts)
        c.append(t)
        fa, fc = G._face_terms(pts, t)
        d.append(fa)
        e.append(fc)
        k.append(pid)
    return G.PoseSet(k, np.asarray(a, np.float64), np.asarray(b, bool), np.asarray(c, np.float64), np.asarray(d, bool), np.asarray(e, np.float64))


# assign_new's decision for the first 200 grouped photos (the desktop's math, against the stored groups)
other_id = next(c["id"] for c in cats if c["rule_key"] == "other")
grp = [c for c in cats if c["id"] != other_id and c["reference_photo_id"]]
refs = pose_set([c["reference_photo_id"] for c in grp])
ref_cat = {pid: next(c["id"] for c in grp if c["reference_photo_id"] == pid) for pid in refs.ids}
assign = {}
for p in [p for p in photos if p["pose_source"] == "group"][:200]:
    target, conf = other_id, None
    if p["landmarks_status"] == "ok" and p["person_status"] != "not_me" and not p["excluded"]:
        pose = pose_set([p["id"]])
        if pose.ids:
            dd = G.fit_errors(pose.pts[0], pose.vis[0], refs.pts, refs.vis, refs.torso, clamp)
            rev = np.array([G.fit_errors(refs.pts[j], refs.vis[j], pose.pts, pose.vis, pose.torso, clamp)[0] for j in range(len(refs.ids))])
            dd = (dd + rev) / 2 + G.view_penalty(bool(pose.face[0]), float(pose.facing[0]), refs.face, refs.facing)
            j = int(np.argmin(dd))
            if dd[j] <= threshold:
                target, conf = ref_cat[refs.ids[j]], max(0.0, 1.0 - float(dd[j]) / (2 * threshold))
    assign[p["id"]] = [target, conf]
expected["grouping"]["assign_new"] = assign
print(f"grouping: {len(keep)} photos, {len(groups)} groups, {len(ungrouped)} ungrouped")

# (c) alignment ---------------------------------------------------------------------------
W, H = int(settings.get("canvas_w", 1080)), int(settings.get("canvas_h", 1350))
cat_ns = {c["id"]: SimpleNamespace(**c) for c in cats}
targets = {}
solves = {}
for a in alignments:
    pid = a["photo_id"]
    p = by_id.get(pid)
    if p is None or a["method"] != "auto" or p["pose_category_id"] is None:
        continue
    cat = cat_ns[p["pose_category_id"]]
    ref_id = cat.reference_photo_id
    if not ref_id or ref_id not in landmarks or pid == ref_id:
        continue
    if cat.id not in targets:
        rd = displayed(ref_id)
        targets[cat.id] = A.make_target(L.points_dict(rd), by_id[ref_id]["width"], by_id[ref_id]["height"], cat, W, H)
    data = displayed(pid)
    if not data or not data.get("detected"):
        continue
    tr, flags, basis = A.solve(L.points_dict(data), targets[cat.id], cat, clamp)
    r = A.residuals(L.points_dict(data), tr, targets[cat.id], cat.anchor_mode)
    solves[pid] = {"cat": cat.id, "ref": ref_id, "scale": tr.scale, "rotation_deg": tr.rotation_deg, "tx": tr.tx, "ty": tr.ty, "flags": flags, "basis": basis, "resid": r["mean"], "joints": A.joint_match(L.points_dict(data), tr, targets[cat.id])}
expected["align"] = {"canvas": [W, H], "clamp": clamp, "solves": solves}
# best-fit reference pick for a few categories (the desktop's pick_default_reference, re-implemented on dicts)
picks = {}
for c in cats:
    members = sorted(
        [p for p in photos if p["pose_category_id"] == c["id"] and p["landmarks_status"] == "ok" and not p["excluded"]],
        key=lambda p: (p["taken_at"] is None, p["taken_at"] or "", p["id"]),
    )
    good = [p for p in members if (p["landmarks_quality"] or 0) >= 0.6] or members
    if len(good) <= 2:
        picks[c["id"]] = good[0]["id"] if good else None
        continue
    if len(good) > 120:
        step = len(good) / 120
        good = [good[int(i * step)] for i in range(120)]
    pts = [(p, L.points_dict(displayed(p["id"]))) for p in good if displayed(p["id"]) and displayed(p["id"]).get("detected")]
    best, best_cost = pts[0][0], math.inf
    for p, ref in pts:
        costs = [A._fit_cost(q, ref, clamp, A.weights_for(c["align_method"])) for o, q in pts if o["id"] != p["id"]]
        costs = [x if x is not None else 1.0 for x in costs]
        cost = float(np.sum(np.minimum(costs, 1.0)))
        if cost < best_cost - 1e-9:
            best, best_cost = p, cost
    picks[c["id"]] = best["id"]
expected["align"]["picks"] = picks
print(f"align: {len(solves)} solves")

# (d) measurements -------------------------------------------------------------------------
mask_dir = data_dir / "derived" / "masks"
masks = {}
meas = {}
for pid, raw in landmarks.items():
    if not raw.get("detected"):
        continue
    f = mask_dir / f"{pid}.png"
    if not f.exists():
        continue
    with Image.open(f) as im:
        mk = np.asarray(im.convert("L")) >= 128
    h, w = mk.shape
    masks[pid] = {"w": w, "h": h, "bits": base64.b64encode(zlib.compress(np.packbits(mk.reshape(-1)).tobytes(), 6)).decode()}
    res = M.measure(L.points_dict(raw), mk, raw["image_w"], raw["image_h"])
    meas[pid] = res
expected["measure"] = meas
json.dump(masks, open(out_dir / "masks.json", "w"))
print(f"measure: {len(meas)} photos")

json.dump(expected, open(out_dir / "expected.json", "w"))
print("done ->", out_dir)
