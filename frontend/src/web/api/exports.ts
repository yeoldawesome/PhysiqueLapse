/** Time-lapse exports (MP4 / GIF): port of backend/app/api/exports.py. */
import { blobs, db, now } from "../db";
import { enqueue, jobToDict } from "../jobs";
import { BlobReply, HttpError, route, type Req } from "../router";
import { deleteExportFile, exportOut, listExports } from "../services/export_video";

type Body = Record<string, unknown>;

function bad(field: string, msg: string): never {
  throw new HttpError(422, `${field}: ${msg}`);
}

function num(b: Body, k: string, def: number | null, lo?: [number, boolean], hi?: number, int = false): number | null {
  const v = b[k];
  if (v === undefined || v === null || v === "") {
    if (def === null) return null;
    return def;
  }
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) bad(k, "must be a number");
  if (int && !Number.isInteger(n)) bad(k, "must be a whole number");
  if (lo && (lo[1] ? n < lo[0] : n <= lo[0])) bad(k, `must be ${lo[1] ? "at least" : "greater than"} ${lo[0]}`);
  if (hi !== undefined && n > hi) bad(k, `must be at most ${hi}`);
  return n;
}

function str(b: Body, k: string, def: string | null, pattern: RegExp, maxLen?: number): string | null {
  const v = b[k];
  if (v === undefined || v === null) return def;
  if (typeof v !== "string") bad(k, "must be text");
  if (maxLen !== undefined && v.length > maxLen) bad(k, `at most ${maxLen} characters`);
  if (!pattern.test(v)) bad(k, `does not match ${pattern.source}`);
  return v;
}

const bool = (b: Body, k: string) => !!b[k];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Validate and fill defaults like the desktop's ExportIn (pydantic) model. */
export function parseExport(raw: Body) {
  const cap = (raw.caption && typeof raw.caption === "object" ? raw.caption : {}) as Body;
  const metrics = cap.metrics ?? [];
  if (!Array.isArray(metrics) || metrics.some((m) => !Number.isInteger(Number(m)))) bad("caption.metrics", "must be a list of metric ids");
  const from = raw.from ?? raw.from_;
  return {
    pose_id: raw.pose_id === undefined || raw.pose_id === null ? null : (num(raw, "pose_id", null, undefined, undefined, true) as number),
    group: str(raw, "group", null, /^(abs|face)$/),
    from: from === undefined || from === null || from === "" ? null : str({ from }, "from", null, DATE),
    to: raw.to === undefined || raw.to === null || raw.to === "" ? null : str(raw, "to", null, DATE),
    fps: num(raw, "fps", 2.0, [0.05, true], 60) as number,
    format: str(raw, "format", "mp4", /^(mp4|gif)$/) as string,
    width: num(raw, "width", null, [128, true], 4096, true),
    crossfade: num(raw, "crossfade", 0.0, [0, true], 5) as number,
    hold_start: num(raw, "hold_start", 0.0, [0, true], 30) as number,
    hold_end: num(raw, "hold_end", null, [0, true], 30),
    every: str(raw, "every", "all", /^(all|day|week|month)$/) as string,
    step: num(raw, "step", 1, [1, true], 100, true) as number,
    reverse: bool(raw, "reverse"),
    boomerang: bool(raw, "boomerang"),
    aspect: str(raw, "aspect", "original", /^(original|1:1|4:5|9:16|16:9)$/) as string,
    fit: str(raw, "fit", "fill", /^(fill|fit)$/) as string,
    background: str(raw, "background", "#000000", /^#[0-9a-fA-F]{6}$/) as string,
    quality: num(raw, "quality", 8, [1, true], 10, true) as number,
    frame_rate: num(raw, "frame_rate", null, [5, true], 60, true),
    progress_bar: bool(raw, "progress_bar"),
    max_pose_diff_pct: num(raw, "max_pose_diff_pct", null, [0, false], 200),
    hide_sleeves: bool(raw, "hide_sleeves"),
    caption: {
      date: cap.date === undefined ? true : !!cap.date,
      days: cap.days === undefined ? true : !!cap.days,
      metrics: (metrics as unknown[]).map(Number),
      title: (str(cap, "title", "", /^[\s\S]*$/, 120) as string) ?? "",
      position: str(cap, "position", "bottom", /^(top|bottom)$/) as string,
      size: num(cap, "size", 1.0, [0.5, true], 2.5) as number,
    },
  };
}

route("POST", "/exports", (req: Req) => {
  const body = parseExport(req.json());
  if (body.group === null && (body.pose_id === null || !db.get("categories", body.pose_id))) throw new HttpError(404, "pose category not found");
  const ex = db.insert("exports", {
    pose_category_id: body.pose_id,
    format: body.format,
    path: null,
    params: body,
    frames: 0,
    size_bytes: 0,
    status: "queued",
    job_id: null,
    created_at: now(),
  });
  const j = enqueue("export_video", { export_id: ex.id }, false);
  ex.job_id = j.id;
  db.put("exports", ex);
  return { export: exportOut(ex), job: jobToDict(j) };
});

route("GET", "/exports", () => listExports());

route("GET", "/exports/:id/download", async (req: Req) => {
  const ex = db.get("exports", Number(req.params.id));
  if (!ex || !ex.path) throw new HttpError(404, "export not ready");
  const blob = await blobs.get(`export/${ex.id}`);
  if (!blob) throw new HttpError(404, "export file missing");
  const type = blob.type || (ex.format === "mp4" ? "video/mp4" : "image/gif");
  return new BlobReply(blob, type, { filename: ex.path.split("/").pop() });
});

route("DELETE", "/exports/:id", async (req: Req) => {
  const id = Number(req.params.id);
  const ex = db.get("exports", id);
  if (!ex) throw new HttpError(404, "export not found");
  if (ex.status === "queued" || ex.status === "running") throw new HttpError(409, "export is still running");
  await deleteExportFile(ex);
  db.delete("exports", id);
  return { deleted: id };
});
