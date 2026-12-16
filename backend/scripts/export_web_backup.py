"""Convert a desktop PhysiqueLapse library (the data/ folder) into a web-app backup zip.

The web app (GitHub Pages build) restores it in Settings -> Backup & restore -> Restore, which
moves an existing desktop library to a phone or browser. The zip has the same format the web app
writes itself (see frontend/src/web/api/backup.ts):

    manifest.json          {"format": "physiquelapse-backup", "version": 1, "source": "desktop", ...,
                            "tables": {table: rows}, "blobs": {key: {"type", "size"}}}
    tables/<table>.json    rows with the field names of frontend/src/web/db.ts
    blobs/<key>            files keyed like the web app's blob store: original/<id>, thumb/<id>,
                           preview/<id>, aligned/<id>, mask/<id>, abs/<id>, face/<id>,
                           person_face/<id>, example/<id>, example_thumb/<id>, export/<id>,
                           staging/<session>/<name> (import candidates still waiting for review)

The library is only read: the database is copied to a temporary folder first, so the desktop app
may even be running. Usage:

    .venv/Scripts/python backend/scripts/export_web_backup.py [DATA_DIR] -o OUT.zip
        [--include-rejected]   also pack the files of rejected / duplicate import candidates
                               (so "keep anyway" works in the web app; can be large)
        [--no-derived]         leave out aligned frames, masks and close-ups (the web app can
                               rebuild them; makes the zip much smaller)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import zipfile
from datetime import datetime
from pathlib import Path

FORMAT = "physiquelapse-backup"
VERSION = 1

MIME = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
    "heic": "image/heic",
    "heif": "image/heif",
    "gif": "image/gif",
    "bmp": "image/bmp",
    "tif": "image/tiff",
    "tiff": "image/tiff",
    "avif": "image/avif",
}

# desktop table -> (web table, bool columns, json columns, datetime columns, dropped columns)
TABLES: dict[str, tuple[str, set[str], set[str], set[str], set[str]]] = {
    "pose_categories": ("categories", {"normalize_facing"}, set(), {"created_at"}, set()),
    "photos": (
        "photos",
        {"flip_horizontal", "pose_needs_review", "excluded", "abs_visible", "sleeves", "face_visible"},
        set(),
        {"taken_at", "created_at", "updated_at"},
        {"original_path", "landmarks_path", "capture_series_id", "ghost_photo_id", "capture"},
    ),
    "pose_features": ("features", set(), {"vector"}, {"computed_at"}, set()),
    "pose_labels": ("labels", set(), {"vector"}, {"created_at"}, set()),
    "person_faces": ("person_faces", set(), {"feature"}, {"computed_at"}, set()),
    "pose_examples": ("examples", set(), {"vector"}, {"created_at"}, set()),
    "alignments": ("alignments", {"stale"}, {"flags"}, {"computed_at"}, {"output_path"}),
    "photo_measurements": ("measurements", set(), {"data"}, {"computed_at"}, set()),
    "metrics": ("metrics", {"is_builtin"}, set(), set(), set()),
    "metric_entries": ("metric_entries", set(), set(), set(), set()),
    "import_sessions": ("import_sessions", set(), {"counts", "options"}, {"created_at", "finished_at"}, set()),
    "import_candidates": ("candidates", set(), set(), {"source_date", "created_at", "decided_at"}, set()),
    "exports": ("exports", set(), {"params"}, {"created_at"}, set()),
    "settings": ("settings", set(), {"value"}, set(), set()),
}

# candidates whose staged file the web app may still need (review queue)
REVIEW_DECISIONS = {"review", "pending"}
KEEPABLE_DECISIONS = {"rejected", "auto_reject", "duplicate", "deleted"}

_SAFE = re.compile(r"[^\w.\- ()\[\]&+,'@]+", re.UNICODE)


def iso(v):
    """'2026-10-28 16:10:57.000000' -> '2026-10-28T16:10:57' (naive local, like the web app)."""
    if v is None:
        return None
    s = str(v).replace(" ", "T")
    return s[:19]


def open_copy(data_dir: Path, tmp: Path) -> sqlite3.Connection:
    """Copy the database (with its WAL) so the library itself is never written to."""
    src = data_dir / "physiquelapse.db"
    if not src.exists():
        sys.exit(f"no physiquelapse.db in {data_dir}")
    for suffix in ("", "-wal", "-shm"):
        p = data_dir / f"physiquelapse.db{suffix}"
        if p.exists():
            shutil.copy2(p, tmp / p.name)
    con = sqlite3.connect(tmp / "physiquelapse.db")
    con.row_factory = sqlite3.Row
    return con


def read_table(con: sqlite3.Connection, table: str) -> list[dict]:
    try:
        return [dict(r) for r in con.execute(f"SELECT * FROM {table}")]
    except sqlite3.OperationalError:
        return []


def convert_rows(rows: list[dict], bools: set[str], jsons: set[str], dts: set[str], drop: set[str]) -> list[dict]:
    out = []
    for r in rows:
        o = {}
        for k, v in r.items():
            if k in drop:
                continue
            if k in bools:
                v = None if v is None else bool(v)
            elif k in jsons:
                if isinstance(v, (str, bytes)):
                    try:
                        v = json.loads(v)
                    except ValueError:
                        v = None
            elif k in dts:
                v = iso(v)
            o[k] = v
        out.append(o)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("data_dir", nargs="?", default=str(Path(__file__).resolve().parents[2] / "data"))
    ap.add_argument("-o", "--out", required=True, help="output .zip")
    ap.add_argument("--include-rejected", action="store_true")
    ap.add_argument("--no-derived", action="store_true")
    args = ap.parse_args()

    data = Path(args.data_dir).resolve()
    out_path = Path(args.out).resolve()
    if data in out_path.parents:
        sys.exit("write the backup outside the data folder")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.time()

    with tempfile.TemporaryDirectory() as td:
        con = open_copy(data, Path(td))
        tables: dict[str, list[dict]] = {}
        for src, (dst, bools, jsons, dts, drop) in TABLES.items():
            tables[dst] = convert_rows(read_table(con, src), bools, jsons, dts, drop)
        raw_photos = {r["id"]: r for r in read_table(con, "photos")}
        raw_align = {r["photo_id"]: r for r in read_table(con, "alignments")}
        raw_exports = {r["id"]: r for r in read_table(con, "exports")}
        raw_cands = {r["id"]: r for r in read_table(con, "import_candidates")}
        con.close()

    # settings: user settings + bookkeeping, not the desktop's schema version
    tables["settings"] = [r for r in tables["settings"] if r["key"] != "schema_version"]

    blobs: list[tuple[str, Path, str]] = []  # (key, file, content type)

    def add(key: str, path: Path, ctype: str) -> bool:
        if path.is_file():
            blobs.append((key, path, ctype))
            return True
        return False

    derived = data / "derived"
    missing_originals = 0
    for p in tables["photos"]:
        pid = p["id"]
        raw = raw_photos[pid]
        ext = (p.get("ext") or "").lower()
        p["mime"] = MIME.get(ext, "application/octet-stream")
        orig = data / (raw.get("original_path") or "")
        if raw.get("original_path") and orig.is_file():
            p["file_mtime_ms"] = int(os.path.getmtime(orig) * 1000)
            add(f"original/{pid}", orig, p["mime"])
        else:
            p["file_mtime_ms"] = None
            missing_originals += 1
        add(f"thumb/{pid}", derived / "thumbs" / f"{pid}.jpg", "image/jpeg")
        add(f"preview/{pid}", derived / "previews" / f"{pid}.jpg", "image/jpeg")
        add(f"person_face/{pid}", derived / "person_face" / f"{pid}.jpg", "image/jpeg")
        if not args.no_derived:
            add(f"mask/{pid}", derived / "masks" / f"{pid}.png", "image/png")
            add(f"abs/{pid}", derived / "abs" / f"{pid}.jpg", "image/jpeg")
            add(f"face/{pid}", derived / "face" / f"{pid}.jpg", "image/jpeg")

    for a in tables["alignments"]:
        rel = raw_align[a["photo_id"]].get("output_path")
        has = bool(rel) and not args.no_derived and add(f"aligned/{a['photo_id']}", data / rel, "image/jpeg")
        a["has_output"] = bool(has)
        if not has:
            a["stale"] = True if rel else a["stale"]

    # landmarks: one row per cached derived/landmarks/<id>.json
    lm_rows = []
    for p in tables["photos"]:
        f = derived / "landmarks" / f"{p['id']}.json"
        if f.is_file():
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except ValueError:
                continue
            lm_rows.append(
                {
                    "photo_id": p["id"],
                    "model": d.get("model", ""),
                    "image_w": d.get("image_w", p.get("width", 0)),
                    "image_h": d.get("image_h", p.get("height", 0)),
                    "detected": bool(d.get("detected", False)),
                    "num_people": int(d.get("num_people", 0) or 0),
                    "points": d.get("points") or [],
                }
            )
    tables["landmarks"] = lm_rows

    for e in tables["examples"]:
        add(f"example/{e['id']}", data / "examples" / f"{e['id']}.jpg", "image/jpeg")
        add(f"example_thumb/{e['id']}", data / "examples" / f"{e['id']}.thumb.jpg", "image/jpeg")

    kept_exports = []
    for x in tables["exports"]:
        rel = raw_exports[x["id"]].get("path")
        f = Path(rel) if rel and Path(rel).is_absolute() else data / (rel or "")
        ctype = "image/gif" if x.get("format") == "gif" else "video/mp4"
        if rel and add(f"export/{x['id']}", f, ctype):
            x["path"] = f"export/{x['id']}"
            kept_exports.append(x)
    tables["exports"] = kept_exports

    staged = 0
    for c in tables["candidates"]:
        src = raw_cands[c["id"]].get("file_path") or ""
        c["file_path"] = ""
        want = c.get("decision") in REVIEW_DECISIONS or (args.include_rejected and c.get("decision") in KEEPABLE_DECISIONS)
        if not want or c.get("photo_id") or c.get("media_type") != "image" or not src:
            continue
        f = Path(src)
        if not f.is_file():
            continue
        name = _SAFE.sub("_", f.name)[:120] or "file"
        key = f"staging/{c.get('session_id') or 0}/c{c['id']}_{name}"
        ext = f.suffix.lower().lstrip(".")
        if add(key, f, MIME.get(ext, "application/octet-stream")):
            c["file_path"] = key
            staged += 1

    for s in tables["import_sessions"]:
        if s.get("status") in ("queued", "running"):
            s["status"] = "failed"

    manifest = {
        "format": FORMAT,
        "version": VERSION,
        "source": "desktop",
        "created_at": datetime.now().replace(microsecond=0).isoformat(),
        "app_version": None,
        "data_dir": str(data),
        "tables": {k: len(v) for k, v in tables.items()},
        "blobs": {k: {"type": t, "size": f.stat().st_size} for k, f, t in blobs},
    }

    tmp_out = out_path.with_suffix(out_path.suffix + ".part")
    total_bytes = 0
    with zipfile.ZipFile(tmp_out, "w", allowZip64=True) as zf:
        for name, rows in tables.items():
            zf.writestr(zipfile.ZipInfo(f"tables/{name}.json", time.localtime()[:6]), json.dumps(rows, separators=(",", ":")), compress_type=zipfile.ZIP_DEFLATED)
        for i, (key, f, _t) in enumerate(blobs, 1):
            zf.write(f, f"blobs/{key}", compress_type=zipfile.ZIP_STORED)
            total_bytes += f.stat().st_size
            if i % 500 == 0:
                print(f"  {i}/{len(blobs)} files, {total_bytes / 1e6:.0f} MB", flush=True)
        zf.writestr(zipfile.ZipInfo("manifest.json", time.localtime()[:6]), json.dumps(manifest), compress_type=zipfile.ZIP_DEFLATED)
    os.replace(tmp_out, out_path)

    print(f"wrote {out_path}")
    print(f"  {len(tables['photos'])} photos, {len(blobs)} files ({total_bytes / 1e6:.0f} MB), {out_path.stat().st_size / 1e6:.0f} MB zip, {time.time() - t0:.0f}s")
    print("  rows: " + ", ".join(f"{k} {v}" for k, v in manifest["tables"].items()))
    if missing_originals:
        print(f"  warning: {missing_originals} photos have no original file")
    if staged:
        print(f"  {staged} import candidates kept for review / keep anyway")


if __name__ == "__main__":
    main()
