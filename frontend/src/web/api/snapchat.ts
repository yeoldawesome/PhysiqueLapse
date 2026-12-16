/**
 * Snapchat import and the review queue (port of api/snapchat.py + api/snapchat_zips.py).
 *
 * Web differences: zips are "added" by handing the picked File to PUT
 * /snapchat/zip-session/{sid}/upload (SnapchatImport.tsx calls the router directly, so the File
 * object itself arrives here and is only remembered, never copied). Reading zips or extracted
 * folders by path (add-path, /snapchat/scan, /snapchat/import) needs a file system: 501.
 */
import { blobs, db, now, type ImportCandidateRow, type ImportSessionRow } from "../db";
import { enqueue, jobToDict, registerJob } from "../jobs";
import { HttpError, route } from "../router";
import { candidateOut, sessionOut } from "../schemas";
import { loadSettings, saveSettings } from "../settings";
import { deletePhoto, ingestFile, loadIngestIndex } from "../services/ingest";
import {
  deleteStaging,
  forgetZip,
  jobSnapchatImport,
  jobSnapchatZips,
  rememberZip,
  stagingPrefix,
  zipId,
  zipPresent,
  zipSummary,
  type ZipRef,
} from "../services/snapchat";

registerJob("snapchat_import", { lane: "cv", title: "Snapchat import" }, jobSnapchatImport);
registerJob("snapchat_zip_import", { lane: "cv", title: "Snapchat import (zips)" }, jobSnapchatZips);

const NO_FS = "Not available in the browser version: pick the Snapchat .zip files instead.";
const ACTIVE = new Set(["queued", "running"]);

// ----------------------------------------------------------------------------- zip sessions

function sess(sid: number, editable = false): ImportSessionRow {
  const s = db.get("import_sessions", sid);
  if (!s || s.kind !== "snapchat") throw new HttpError(404, "Snapchat import not found");
  if (editable && ACTIVE.has(s.status)) throw new HttpError(409, "this import is running");
  return s;
}

function out(s: ImportSessionRow) {
  const o: Record<string, unknown> = sessionOut(s);
  const opts = (s.options ?? {}) as Record<string, unknown>;
  const done = new Set((opts.extracted_zips ?? []) as string[]);
  o.zips = ((opts.zips ?? []) as ZipRef[]).map((z) => ({ ...z, extracted: done.has(z.path), present: zipPresent(z.path) }));
  o.staging_bytes = Number(opts.staging_bytes ?? 0);
  const decisions: Record<string, number> = {};
  for (const c of db.where("candidates", (x) => x.session_id === s.id)) decisions[c.decision] = (decisions[c.decision] ?? 0) + 1;
  if (ACTIVE.has(s.status)) delete decisions.review;
  o.decisions = decisions;
  return o;
}

route("POST", "/snapchat/zip-session", () => {
  // reuse an unfinished zip session so a page reload doesn't orphan picked zips
  let s = db.where("import_sessions", (x) => x.kind === "snapchat" && x.status === "open").sort((a, b) => b.id - a.id)[0];
  if (!s) {
    s = db.insert("import_sessions", {
      kind: "snapchat",
      root_path: null,
      status: "open",
      counts: {},
      options: { zips: [], source: "zips" },
      job_id: null,
      created_at: now(),
      finished_at: null,
    });
    s.root_path = stagingPrefix(s.id);
    db.put("import_sessions", s);
  }
  return out(s);
});

route("GET", "/snapchat/zip-session/:sid", (req) => out(sess(Number(req.params.sid))));

route("PUT", "/snapchat/zip-session/:sid/upload", async (req) => {
  const s = sess(Number(req.params.sid), true);
  const name = (req.str("name") ?? "").split(/[\\/]/).pop()!.slice(0, 150) || "snapchat.zip";
  if (!name.toLowerCase().endsWith(".zip")) throw new HttpError(422, "only .zip files");
  const f = await req.blob(); // the picked File itself (direct router call): nothing is copied
  if (!f.size) throw new HttpError(422, "empty file");
  const id = zipId({ name, size: f.size, lastModified: (f as File).lastModified });
  const info = await zipSummary(id, name, f);
  if (info.error) throw new HttpError(422, `${name}: ${info.error}`);
  rememberZip(id, f);
  const opts = { ...(s.options ?? {}) } as Record<string, unknown>;
  const zips = ((opts.zips ?? []) as ZipRef[]).filter((z) => z.path !== id);
  zips.push({
    path: id,
    name,
    uploaded: false,
    bytes: info.bytes,
    photos: info.photos,
    videos: info.videos,
    nested_zips: info.nested_zips,
    has_metadata: info.has_metadata,
  });
  opts.zips = zips;
  s.options = opts;
  db.put("import_sessions", s);
  return info;
});

route("POST", "/snapchat/zip-session/:sid/add-path", () => {
  throw new HttpError(501, NO_FS);
});

route("DELETE", "/snapchat/zip-session/:sid/zips", (req) => {
  const s = sess(Number(req.params.sid), true);
  const path = req.str("path") ?? "";
  const opts = { ...(s.options ?? {}) } as Record<string, unknown>;
  opts.zips = ((opts.zips ?? []) as ZipRef[]).filter((z) => z.path !== path);
  forgetZip(path);
  s.options = opts;
  db.put("import_sessions", s);
  return out(s);
});

route("POST", "/snapchat/zip-session/:sid/start", (req) => {
  const s = sess(Number(req.params.sid), true);
  const opts = { ...(s.options ?? {}) } as Record<string, unknown>;
  const zips = (opts.zips ?? []) as ZipRef[];
  if (!zips.length) throw new HttpError(422, "add at least one zip first");
  const done = new Set((opts.extracted_zips ?? []) as string[]);
  const missing = zips.filter((z) => !zipPresent(z.path) && !done.has(z.path)).map((z) => z.name);
  if (missing.length) throw new HttpError(410, `pick these zip files again (the page was reloaded): ${missing.join(", ")}`);
  s.status = "queued";
  opts.auto_pipeline = true;
  s.options = opts;
  db.put("import_sessions", s);
  saveSettings({ pose_setup_done: true, pose_setup_skipped: [] });
  const j = enqueue("snapchat_zip_import", { session_id: s.id }, true);
  s.job_id = j.id;
  db.put("import_sessions", s);
  return { session: out(s), job: jobToDict(j) };
});

route("GET", "/snapchat/zip-sessions", () =>
  db
    .where("import_sessions", (s) => s.kind === "snapchat")
    .sort((a, b) => b.id - a.id)
    .slice(0, 20)
    .map(out),
);

route("DELETE", "/snapchat/zip-session/:sid/staging", async (req) => {
  const s = sess(Number(req.params.sid), true);
  const pending = db.count("candidates", (c) => c.session_id === s.id && (c.decision === "review" || c.decision === "pending"));
  if (pending && !req.bool("force"))
    throw new HttpError(409, `${pending} photos are still waiting for review; deleting now makes them impossible to accept`);
  const n = await deleteStaging(s.id);
  return { deleted_files: n, session: out(sess(s.id)) };
});

route("POST", "/snapchat/scan", () => {
  throw new HttpError(501, NO_FS);
});
route("POST", "/snapchat/import", () => {
  throw new HttpError(501, NO_FS);
});

// ----------------------------------------------------------------------------- review queue

function reviewReady(c: ImportCandidateRow): boolean {
  if (c.session_id === null) return true;
  const s = db.get("import_sessions", c.session_id);
  return !s || !ACTIVE.has(s.status);
}

async function apply(cand: ImportCandidateRow, decision: string) {
  if (decision !== "accept" && decision !== "reject") throw new HttpError(422, "decision must be accept or reject");
  const s = cand.session_id ? db.get("import_sessions", cand.session_id) : undefined;
  if (s && ACTIVE.has(s.status)) throw new HttpError(409, "this import is still processing");
  const prev = cand.decision;
  if (decision === "accept") {
    if (cand.photo_id && db.get("photos", cand.photo_id)) return candidateOut(cand);
    const src = cand.file_path ? await blobs.get(cand.file_path) : undefined;
    if (!src) throw new HttpError(410, `source file is gone: ${cand.file_name} (its staged copy was deleted)`);
    const r = await ingestFile(src, {
      name: cand.file_name,
      source: s?.kind ?? "snapchat",
      sourceRef: s?.root_path ?? null,
      sessionId: cand.session_id,
      fileKey: cand.file_path,
      // an upload candidate (photo filter) takes its date from the file, like any upload
      snapchatDate: !s || s.kind === "snapchat" ? cand.source_date : null,
      snapchatConfidence: cand.date_source === "snapchat_metadata" ? "high" : "medium",
      mtimeMs: (src as File).lastModified || null,
      index: loadIngestIndex(),
      settings: loadSettings(),
      force: true,
    });
    cand = db.get("candidates", cand.id) ?? cand;
    if (r.status !== "accepted" && r.status !== "duplicate") throw new HttpError(500, `import failed: ${r.message}`);
    cand.decision = "accepted";
  } else {
    if (cand.photo_id && (cand.decision === "accepted" || cand.decision === "auto_accept")) {
      const p = db.get("photos", cand.photo_id);
      if (p) {
        await deletePhoto(p, { remember: true });
        cand = db.get("candidates", cand.id) ?? cand;
      }
    }
    cand.decision = "rejected";
    cand.photo_id = null;
  }
  cand.prev_decision = prev;
  cand.decided_by = "user";
  cand.decided_at = now();
  db.put("candidates", cand);
  return candidateOut(cand);
}

route("GET", "/review", (req) => {
  const sid = req.int("session_id");
  const decisions = new Set((req.str("decision") ?? "review").split(","));
  const min = req.num("min_score");
  const max = req.num("max_score");
  const page = req.int("page") ?? 1;
  const pageSize = req.int("page_size") ?? 100;
  const rows = db
    .where(
      "candidates",
      (c) =>
        decisions.has(c.decision) &&
        reviewReady(c) &&
        (!sid || c.session_id === sid) &&
        (min === undefined || (c.score !== null && c.score >= min)) &&
        (max === undefined || (c.score !== null && c.score < max)),
    )
    // score desc (SQLite: NULL is smallest, so last), then id
    .sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.id - b.id);
  const start = Math.max(0, (page - 1) * pageSize);
  return { items: rows.slice(start, start + pageSize).map(candidateOut), total: rows.length, page, page_size: pageSize };
});

route("GET", "/review/histogram", (req) => {
  const sid = req.int("session_id");
  const bins = req.int("bins") ?? 20;
  const scores = db.where("candidates", (c) => c.score !== null && reviewReady(c) && (!sid || c.session_id === sid)).map((c) => c.score!);
  const counts = new Array(bins).fill(0);
  for (const sc of scores) counts[Math.min(bins - 1, Math.max(0, Math.trunc(sc * bins)))]++;
  const st = loadSettings();
  return { bins, counts, total: scores.length, accept: st.filter_accept, reject: st.filter_reject };
});

route("POST", "/review/bulk", async (req) => {
  const b = req.json<{
    ids?: number[] | null;
    decision: string;
    session_id?: number | null;
    min_score?: number | null;
    max_score?: number | null;
    all_review?: boolean;
  }>();
  let cands: ImportCandidateRow[];
  const inSession = (c: ImportCandidateRow) => !b.session_id || c.session_id === b.session_id;
  const belowMax = (c: ImportCandidateRow) => b.max_score === null || b.max_score === undefined || (c.score !== null && c.score < b.max_score);
  if (b.ids?.length) {
    const ids = new Set(b.ids);
    cands = db.where("candidates", (c) => ids.has(c.id) && reviewReady(c));
  } else if (b.min_score !== null && b.min_score !== undefined) {
    const min = b.min_score;
    cands = db.where(
      "candidates",
      (c) => c.decision === "review" && c.score !== null && c.score >= min && reviewReady(c) && inSession(c) && belowMax(c),
    );
  } else if (b.all_review) {
    cands = db.where("candidates", (c) => c.decision === "review" && reviewReady(c) && inSession(c) && belowMax(c));
  } else throw new HttpError(422, "send ids, min_score, or all_review");
  let done = 0;
  const errors: string[] = [];
  for (const c of cands) {
    try {
      await apply(c, b.decision);
      done++;
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      errors.push(`${c.file_name}: ${e.detail}`);
    }
  }
  return { updated: done, errors: errors.slice(0, 20) };
});

route("POST", "/review/undo", async () => {
  const last = db
    .where("candidates", (c) => c.decided_by === "user" && c.prev_decision !== null)
    .sort((a, b) => ((b.decided_at ?? "") < (a.decided_at ?? "") ? -1 : (b.decided_at ?? "") > (a.decided_at ?? "") ? 1 : b.id - a.id))[0];
  if (!last) throw new HttpError(404, "nothing to undo");
  let c = last;
  if (c.decision === "accepted" && c.photo_id) {
    const p = db.get("photos", c.photo_id);
    if (p) {
      await deletePhoto(p, { remember: true });
      c = db.get("candidates", c.id) ?? c;
    }
  }
  const target = c.prev_decision || "review";
  if (target === "accepted" || target === "auto_accept") {
    await apply(c, "accept"); // bring the photo back
    c = db.get("candidates", c.id) ?? c;
  } else c.photo_id = null;
  c.decision = target;
  c.prev_decision = null;
  c.decided_by = "auto";
  db.put("candidates", c);
  return candidateOut(c);
});

route("POST", "/review/:id", async (req) => {
  const c = db.get("candidates", Number(req.params.id));
  if (!c) throw new HttpError(404, "candidate not found");
  return apply(c, req.json<{ decision: string }>().decision);
});
