/**
 * Bring image files into the library (port of backend/app/services/ingest.py).
 *
 * For every file: hash -> ledger / duplicate checks -> decode upright -> perceptual hash ->
 * date -> store the original (byte-identical) -> thumbnail + preview -> photo row. Each file is
 * written on its own, so an interrupted import can simply run again and continues.
 *
 * Web differences: files live in the `blobs` store (original/{id}, thumb/{id}, preview/{id});
 * uploads are staged as staging/{session}/{name} blobs, and the staged copy of a file that was
 * not imported (near-duplicate, previously deleted) is kept so "keep anyway" still works.
 */
import { blobs, db, now, type ImportCandidateRow, type ImportSessionRow, type PhotoRow } from "../db";
import { BG, decode, downscaleChain, hexOf, extOf, isImageName, isVideoName, MIME, toJpeg, type AnyCanvas } from "../imaging";
import { enqueue, hasJob, JobCancelled, registerJob, type ChainStep, type JobContext } from "../jobs";
import { loadSettings, kvGet, kvSet, type AppSettings } from "../settings";
import { readExif, resolveDate } from "./dates";
import { filterStream, warmFilter } from "./import_filter";
import { PhashIndex, phashFromCanvas } from "./phash";
import { timed } from "../perf";

export const THUMB_LONG_SIDE = 400;
export const PREVIEW_LONG_SIDE = 1600;

export type IngestStatus = "accepted" | "duplicate" | "near_duplicate" | "skipped_ledger" | "video" | "other" | "error";

export interface IngestResult {
  status: IngestStatus;
  photo_id?: number;
  candidate_id?: number;
  duplicate_of?: number;
  message: string;
}

export interface IngestOptions {
  /** Display name (may include folder parts, e.g. "memories/IMG_0058.JPEG"). */
  name: string;
  source: string; // upload|folder|snapchat
  sourceRef?: string | null;
  sessionId?: number | null;
  /** Blob key of the staged file (stored as the candidate's file_path, for "keep anyway"). */
  fileKey?: string | null;
  snapchatDate?: string | null;
  snapchatConfidence?: string;
  /** Bypass the ledger and the near-duplicate skip ("keep anyway"). */
  force?: boolean;
  /** File modification time in ms (File.lastModified). */
  mtimeMs?: number | null;
  /** Lookup indexes loaded once per import batch. */
  index?: IngestIndex;
  settings?: AppSettings;
  /** Already known by the caller (e.g. the physique filter hashed and decoded it): skip that work. */
  sha256?: string;
  /** The file's bytes, if the caller already read them (used for EXIF). */
  bytes?: ArrayBuffer;
  /** The file decoded upright at full size. Borrowed: ingestFile does not close it. */
  bitmap?: ImageBitmap;
}

/** Every derived blob of a photo (deleted with it). */
export const PHOTO_BLOB_PREFIXES = ["original", "thumb", "preview", "aligned", "mask", "abs", "face", "person_face", "fullres"];

export interface IngestIndex {
  phash: PhashIndex;
  photosBySha: Map<string, PhotoRow>;
  candidatesBySha: Map<string, ImportCandidateRow>;
}

export function loadIngestIndex(): IngestIndex {
  const index: IngestIndex = { phash: new PhashIndex(), photosBySha: new Map(), candidatesBySha: new Map() };
  for (const p of db.all("photos")) {
    index.phash.add(p.id, p.phash);
    if (!index.photosBySha.has(p.sha256)) index.photosBySha.set(p.sha256, p);
  }
  for (const c of db.all("candidates")) if (!index.candidatesBySha.has(c.sha256)) index.candidatesBySha.set(c.sha256, c);
  return index;
}

/** A photo row with the desktop model's defaults. */
export function newPhotoRow(fields: Partial<PhotoRow> & Pick<PhotoRow, "sha256" | "original_filename" | "ext">): Omit<PhotoRow, "id"> & { id?: number } {
  const t = now();
  return {
    phash: null,
    mime: MIME[fields.ext] ?? "application/octet-stream",
    source: "upload",
    source_ref: null,
    width: 0,
    height: 0,
    exif_orientation: 1,
    taken_at: null,
    taken_at_source: "none",
    taken_at_confidence: "low",
    file_mtime_ms: null,
    flip_horizontal: false,
    flip_source: "none",
    pose_category_id: null,
    pose_confidence: null,
    pose_source: "none",
    pose_needs_review: false,
    landmarks_status: "pending",
    landmarks_quality: null,
    excluded: false,
    abs_visible: null,
    abs_score: null,
    abs_source: "none",
    abs_version: null,
    sleeves: null,
    sleeves_score: null,
    sleeves_source: "none",
    sleeves_version: null,
    face_visible: null,
    face_score: null,
    face_source: "none",
    face_version: null,
    person_label: null,
    person_status: null,
    person_score: null,
    notes: null,
    created_at: t,
    updated_at: t,
    ...fields,
  };
}

export function candidateFor(sha: string): ImportCandidateRow | undefined {
  return db.first("candidates", (c) => c.sha256 === sha);
}

/** _upsert_candidate: create or update the ledger row of a file. */
export function upsertCandidate(
  cand: ImportCandidateRow | undefined,
  base: { sha: string; path: string; displayName: string; sessionId: number | null | undefined },
  fields: Partial<ImportCandidateRow>,
): ImportCandidateRow {
  let c: ImportCandidateRow;
  if (!cand) {
    c = {
      id: 0,
      session_id: base.sessionId ?? null,
      file_path: base.path,
      file_name: base.displayName,
      sha256: base.sha,
      phash: null,
      source_date: null,
      date_source: "none",
      media_type: "image",
      clip_score: null,
      pose_score: null,
      score: null,
      decision: "pending",
      decided_by: "auto",
      prev_decision: null,
      photo_id: null,
      duplicate_of_photo_id: null,
      error: null,
      created_at: now(),
      decided_at: null,
    };
  } else {
    c = cand;
    c.file_path = base.path;
    c.file_name = base.displayName;
    if (base.sessionId !== null && base.sessionId !== undefined) c.session_id = base.sessionId;
  }
  Object.assign(c, fields);
  c.decided_at = now();
  return db.put("candidates", c);
}

const ALPHA_EXTS = new Set(["png", "webp", "gif", "avif", "tif", "tiff", "bmp"]);

/** Ingest one file. */
export async function ingestFile(file: Blob, opts: IngestOptions): Promise<IngestResult> {
  const displayName = opts.name;
  const ext = extOf(displayName);
  if (isVideoName(displayName)) return { status: "video", message: "video skipped" };
  if (!isImageName(displayName)) return { status: "other", message: `unsupported extension ${ext ? "." + ext : "(none)"}` };
  const settings = opts.settings ?? loadSettings();
  const index = opts.index ?? loadIngestIndex();
  const base = { path: opts.fileKey ?? "", displayName, sessionId: opts.sessionId ?? null };

  let buf: ArrayBuffer;
  let sha: string;
  try {
    buf = opts.bytes ?? (await file.arrayBuffer());
    sha = opts.sha256 ?? hexOf(await timed("sha256", () => crypto.subtle.digest("SHA-256", buf)));
  } catch (e) {
    return { status: "error", message: `cannot read: ${(e as Error).message}` };
  }

  const existing = index.photosBySha.get(sha);
  let cand = index.candidatesBySha.get(sha);
  if (existing) {
    const c = upsertCandidate(cand, { ...base, sha }, { decision: "duplicate", duplicate_of_photo_id: existing.id, photo_id: existing.id });
    index.candidatesBySha.set(sha, c);
    return { status: "duplicate", duplicate_of: existing.id, candidate_id: c.id, message: "exact duplicate" };
  }

  if (cand && !opts.force && ["rejected", "deleted", "auto_reject"].includes(cand.decision)) {
    // ledger says we have seen this file and decided against it. Web: remember where the new
    // copy is staged so "keep anyway" can still import it.
    if (opts.fileKey && cand.file_path !== opts.fileKey) {
      const old = cand.file_path;
      cand.file_path = opts.fileKey;
      db.put("candidates", cand);
      if (old && old.startsWith("staging/")) await blobs.delete(old).catch(() => undefined);
    }
    if (opts.fileKey) await blobs.persist(opts.fileKey); // kept for "keep anyway": must outlive the page
    return { status: "skipped_ledger", candidate_id: cand.id, message: `previously ${cand.decision}` };
  }

  let bmp: ImageBitmap;
  try {
    bmp = opts.bitmap ?? (await decode(file));
  } catch (e) {
    const heic = ["heic", "heif"].includes(ext);
    const why = `${(e as Error)?.name ?? "Error"}: ${(e as Error)?.message ?? e}`;
    const msg = heic ? `unreadable image: this browser can't decode HEIC (${why}); use Safari, or export as JPEG` : `unreadable image: ${why}`;
    const c = upsertCandidate(cand, { ...base, sha }, { decision: "error", error: msg.slice(0, 300) });
    index.candidatesBySha.set(sha, c);
    return { status: "error", candidate_id: c.id, message: msg };
  }

  try {
    // One downscale chain: 1600 from the bitmap, 400 from the 1600 (instead of both from the full
    // bitmap). The perceptual hash is taken from the 400 px canvas (Lanczos from there matches the
    // exact full-resolution hash to ~0.13 bit on average, 2 bits at most, on 200 real photos).
    const flatten = ALPHA_EXTS.has(ext === "jpeg" ? "jpg" : ext);
    let previewCanvas: AnyCanvas | null = null;
    let thumbCanvas: AnyCanvas | null = null;
    let chainError: unknown = null;
    let ph: string | null = null;
    try {
      [previewCanvas, thumbCanvas] = timed("resize", () => downscaleChain(bmp, [PREVIEW_LONG_SIDE, THUMB_LONG_SIDE], flatten ? BG : undefined));
      ph = timed("phash", () => phashFromCanvas(thumbCanvas as AnyCanvas));
    } catch (e) {
      chainError = e;
      ph = null;
    }

    if (ph && !opts.force && settings.skip_near_duplicates) {
      const [nearId, dist] = index.phash.nearest(ph, settings.phash_threshold);
      if (nearId !== null && dist <= settings.phash_threshold) {
        const c = upsertCandidate(
          cand,
          { ...base, sha },
          { decision: "duplicate", duplicate_of_photo_id: nearId, phash: ph, media_type: "image", error: `near-duplicate (distance ${dist})` },
        );
        index.candidatesBySha.set(sha, c);
        if (opts.fileKey) await blobs.persist(opts.fileKey); // kept for "keep anyway": must outlive the page
        return { status: "near_duplicate", duplicate_of: nearId, candidate_id: c.id, message: `near-duplicate (d=${dist})` };
      }
    }

    const exif = await timed("exif", () => readExif(buf));
    const mtimeMs = opts.mtimeMs ?? ((file as File).lastModified || null);
    const dr = resolveDate({
      exif,
      snapchatDate: opts.snapchatDate ?? null,
      snapchatConfidence: opts.snapchatConfidence ?? "high",
      filename: displayName,
      mtimeMs,
    });

    const storedExt = ext === "jpeg" ? "jpg" : ext;
    const photo = db.insert(
      "photos",
      newPhotoRow({
        sha256: sha,
        phash: ph,
        original_filename: displayName,
        ext: storedExt,
        mime: MIME[storedExt] ?? (file.type || "application/octet-stream"),
        source: opts.source,
        source_ref: opts.sourceRef ?? null,
        width: bmp.width,
        height: bmp.height,
        exif_orientation: Number(exif.Orientation ?? 1) || 1,
        taken_at: dr.taken_at,
        taken_at_source: dr.source,
        taken_at_confidence: dr.confidence,
        file_mtime_ms: mtimeMs,
      }),
    );
    const pid = photo.id;
    try {
      if (!previewCanvas || !thumbCanvas) throw chainError ?? new Error("could not resize");
      const [thumb, preview] = await Promise.all([toJpeg(thumbCanvas, 0.85), toJpeg(previewCanvas, 0.9)]);
      await blobs.putMany([
        [`original/${pid}`, file],
        [`thumb/${pid}`, thumb],
        [`preview/${pid}`, preview],
      ]);
      cand = candidateFor(sha);
      const c = upsertCandidate(
        cand,
        { ...base, sha },
        {
          decision: "accepted",
          decided_by: opts.force ? "user" : "auto",
          photo_id: pid,
          phash: ph,
          source_date: dr.taken_at,
          date_source: dr.source,
          media_type: "image",
          error: null,
        },
      );
      index.photosBySha.set(sha, photo);
      index.candidatesBySha.set(sha, c);
      index.phash.add(pid, ph);
      return { status: "accepted", photo_id: pid, candidate_id: c.id, message: "" };
    } catch (e) {
      console.error("ingest failed for", displayName, e);
      db.delete("photos", pid);
      await blobs.deleteMany([`original/${pid}`, `thumb/${pid}`, `preview/${pid}`]).catch(() => undefined);
      const err = e as Error;
      const c = upsertCandidate(index.candidatesBySha.get(sha), { ...base, sha }, { decision: "error", error: `${err?.name ?? "Error"}: ${err?.message ?? e}`.slice(0, 300) });
      index.candidatesBySha.set(sha, c);
      return { status: "error", candidate_id: c.id, message: String(err?.message ?? e) };
    }
  } finally {
    if (bmp !== opts.bitmap) bmp.close();
  }
}

// ----------------------------------------------------------------------------- deletion

/**
 * Remove a photo: its original and every derived file and row. With `remember` (default) the
 * hash stays in the ledger so a re-import skips it.
 */
export async function deletePhoto(photo: PhotoRow, opts: { remember?: boolean } = {}): Promise<void> {
  const remember = opts.remember ?? true;
  const pid = photo.id;
  for (const t of ["alignments", "features", "measurements", "person_faces", "landmarks"] as const) db.delete(t, pid);
  db.deleteWhere("labels", (l) => l.photo_id === pid);
  for (const cat of db.where("categories", (c) => c.reference_photo_id === pid)) {
    cat.reference_photo_id = null;
    db.put("categories", cat);
  }
  const cand = candidateFor(photo.sha256);
  if (remember) {
    upsertCandidate(
      cand,
      {
        sha: photo.sha256,
        path: cand ? cand.file_path : "",
        displayName: cand ? cand.file_name : photo.original_filename,
        sessionId: cand ? cand.session_id : null,
      },
      { decision: "deleted", decided_by: "user", photo_id: null },
    );
  } else if (cand) {
    db.delete("candidates", cand.id);
    if (cand.file_path.startsWith("staging/")) await blobs.delete(cand.file_path).catch(() => undefined);
  }
  db.delete("photos", pid);
  await blobs.deleteMany(PHOTO_BLOB_PREFIXES.map((p) => `${p}/${pid}`));
  await db.flush();
}

// ----------------------------------------------------------------------------- processing after an import

/** Prepare new photos, then either add them to existing groups or group the library. */
export function processingChain(ids: number[], groupingActive: boolean): ChainStep[] {
  const jobs: ChainStep[] = [{ type: "extract_landmarks", params: { ids } }];
  if (groupingActive) {
    jobs.push({ type: "classify_poses", params: { ids } }, { type: "align_photos", params: { ids } });
  } else {
    jobs.push({ type: "group_poses", params: {} }, { type: "align_photos", params: { force: true } });
  }
  return jobs;
}

/** Setting 'auto_process_uploads' (on by default in the web app). */
export const autoProcessEnabled = (s: AppSettings) => !!s.auto_process_uploads;

/** onboarding.pose_setup_done */
export const poseSetupDone = (s: AppSettings) => s.grouping_active || s.pose_setup_done;

/** The chain an import of `ids` continues with (shared by uploads and Snapchat imports). */
export function afterImport(result: { message: string; chain?: ChainStep[] }, ids: number[]): void {
  if (!ids.length) return;
  const st = loadSettings();
  if (autoProcessEnabled(st)) {
    result.chain = processingChain(ids, st.grouping_active);
    result.message += ". Processing the new photos next";
  } else if (!poseSetupDone(st)) {
    result.chain = [{ type: "extract_landmarks", params: { ids } }];
    result.message += ". Finding body landmarks before grouping";
  }
}

// ----------------------------------------------------------------------------- jobs

export const STATUS_KEYS = ["files", "images", "accepted", "duplicates", "near_duplicates", "skipped_ledger", "videos_skipped", "other_skipped", "errors"];

export const RESULT_TO_COUNT: Record<string, string> = {
  accepted: "accepted",
  duplicate: "duplicates",
  near_duplicate: "near_duplicates",
  skipped_ledger: "skipped_ledger",
  video: "videos_skipped",
  other: "other_skipped",
  error: "errors",
};

const bump = (counts: Record<string, number>, key: string, n = 1) => (counts[key] = (counts[key] ?? 0) + n);

/** Upload bookkeeping (the desktop's upload_items table), per session in kv. */
export interface UploadItemRow {
  id: string;
  rel_path: string;
  size: number;
  received: number;
  last_modified_ms: number;
  status: "open" | "complete";
  key: string | null; // staging blob key once complete
}
export const uploadItemsKey = (sid: number) => `upload_items/${sid}`;
export const getUploadItems = (sid: number) => kvGet<UploadItemRow[]>(uploadItemsKey(sid), []);
export const setUploadItems = (sid: number, items: UploadItemRow[]) => kvSet(uploadItemsKey(sid), items);

export interface StagedFile {
  key: string; // blob key
  name: string; // display name (path inside the session)
  mtimeMs: number | null;
}

/** Shared loop for upload imports (run_ingest_session). */
export async function runIngestSession(ctx: JobContext, sessionId: number, files: StagedFile[], source: string) {
  const sess = db.get("import_sessions", sessionId);
  if (!sess) throw new Error(`import session ${sessionId} not found`);
  const settings = loadSettings();
  if (settings.filter_uploads && !(globalThis as { __plNoWarm?: boolean }).__plNoWarm) warmFilter(); // compile pose/CLIP while the index loads
  const index = loadIngestIndex();
  const counts: Record<string, number> = { ...(sess.counts ?? {}) };
  counts.files = files.length;
  sess.status = "running";
  sess.job_id = ctx.jobId;
  sess.counts = counts;
  db.put("import_sessions", sess);
  const total = files.length;
  const filtering = !!settings.filter_uploads;
  ctx.progress(0, total, filtering ? `Importing ${total} files (checking they are physique photos)` : `Importing ${total} files`);
  let done = 0;
  const newIds: number[] = [];
  const finish = (s: ImportSessionRow, status: string) => {
    s.status = status;
    s.finished_at = now();
    s.counts = { ...counts };
    db.put("import_sessions", s);
  };
  const sourceRef = sess.root_path || `session:${sessionId}`;
  const tick = (f: StagedFile, label: string) => {
    done++;
    sess.counts = { ...counts };
    db.put("import_sessions", sess);
    ctx.progress(done, total, `${f.name.slice(0, 60)} - ${label.replace(/_/g, " ")}`);
  };
  /** Count an ingest result and drop the staged copy when the library has its own (or never needs it). */
  const settle = async (f: StagedFile, r: IngestResult) => {
    bump(counts, RESULT_TO_COUNT[r.status] ?? "errors");
    if (r.status === "accepted" && r.photo_id !== undefined) newIds.push(r.photo_id);
    // kept for near-duplicates and previously deleted files, which "keep anyway" can still import.
    if (r.status !== "near_duplicate" && r.status !== "skipped_ledger") {
      await blobs.delete(f.key);
      const c = r.candidate_id !== undefined ? db.get("candidates", r.candidate_id) : undefined;
      if (c && c.file_path === f.key) {
        c.file_path = "";
        db.put("candidates", c);
      }
    }
    tick(f, r.status);
  };
  const plain = async (f: StagedFile, extra: Partial<IngestOptions> = {}) => {
    const blob = await blobs.get(f.key);
    const r: IngestResult = !blob
      ? { status: "error", message: "staged file missing" }
      : await ingestFile(blob, { name: f.name, source, sourceRef, sessionId, fileKey: f.key, mtimeMs: f.mtimeMs, settings, index, ...extra });
    await settle(f, r);
  };
  try {
    const photos: StagedFile[] = [];
    for (const f of files) {
      if (isImageName(f.name)) bump(counts, "images");
      if (filtering && isImageName(f.name)) photos.push(f);
    }
    const filtered = new Set<string>();
    for (const f of files) {
      if (filtering && isImageName(f.name)) continue;
      await ctx.checkCancelled();
      await plain(f);
    }
    if (photos.length) {
      // known photos and files the ledger already rejected are not scored (ingestFile records them)
      const known = (sha: string) => {
        if (index.photosBySha.has(sha)) return true;
        const c = index.candidatesBySha.get(sha);
        return !!c && ["rejected", "deleted", "auto_reject"].includes(c.decision);
      };
      try {
        await filterStream(photos, {
          settings,
          load: (f) => blobs.get(f.key),
          skip: (_f, sha) => known(sha),
          checkCancelled: () => ctx.checkCancelled(),
          consume: async (batch, prepared, scores) => {
            for (let i = 0; i < batch.length; i++) {
              const f = batch[i];
              const p = prepared[i];
              const r = scores[i];
              filtered.add(f.key);
              if (r === null) {
                // known/ledger file, or one that failed to read or decode: ingestFile records it as before
                await plain(f, p.bytes.byteLength ? { sha256: p.sha256, bytes: p.bytes } : {});
              } else if (r.decision === "auto_accept") {
                await plain(f, { sha256: p.sha256, bytes: p.bytes, bitmap: p.bitmap });
              } else {
                // auto_reject / review: a candidate for the review queue; the staged file stays for "keep anyway"
                const c = upsertCandidate(
                  index.candidatesBySha.get(p.sha256),
                  { sha: p.sha256, path: f.key, displayName: f.name, sessionId },
                  {
                    decision: r.decision,
                    decided_by: "auto",
                    clip_score: Math.round(r.clip * 10000) / 10000,
                    pose_score: r.pose,
                    score: r.score,
                    media_type: "image",
                    error: null,
                  },
                );
                index.candidatesBySha.set(p.sha256, c);
                bump(counts, r.decision === "review" ? "review" : "rejected");
                tick(f, r.decision);
              }
            }
          },
        });
      } catch (e) {
        if (ctx.cancelled || e instanceof JobCancelled) throw e;
        // the filter itself is unavailable (models missing, out of memory): import the rest unfiltered
        console.warn("physique filter failed, importing the remaining files without it", e);
        counts.filter_unavailable = 1;
        for (const f of photos) {
          if (filtered.has(f.key)) continue;
          await ctx.checkCancelled();
          await plain(f);
        }
      }
    }
  } catch (e) {
    finish(sess, ctx.cancelled ? "cancelled" : "failed");
    throw e;
  }
  finish(sess, "done");
  let msg = `Imported ${counts.accepted ?? 0} of ${total} files`;
  const extras: string[] = [];
  if (counts.review) extras.push(`${counts.review} to review`);
  if (counts.rejected) extras.push(`${counts.rejected} filtered out (not physique photos; see Review)`);
  if (counts.duplicates) extras.push(`${counts.duplicates} duplicates`);
  if (counts.near_duplicates) extras.push(`${counts.near_duplicates} near-duplicates`);
  if (counts.errors) extras.push(`${counts.errors} errors`);
  if (counts.filter_unavailable) extras.push("physique filter unavailable, imported unfiltered");
  if (extras.length) msg += " (" + extras.join(", ") + ")";
  ctx.progress(total, total, msg);
  await db.flush();
  return { message: msg, counts, session_id: sessionId, photo_ids: newIds } as { message: string; counts: Record<string, number>; session_id: number; photo_ids: number[]; chain?: ChainStep[] };
}

registerJob("ingest_upload", { lane: "cv", title: "Import uploaded files" }, async (ctx, params) => {
  const sid = Number(params.session_id);
  const prefix = `staging/${sid}/`;
  const items = getUploadItems(sid);
  const mtimes = new Map(items.filter((i) => i.key).map((i) => [i.key as string, i.last_modified_ms || null]));
  const keys = (await blobs.keys(prefix)).filter((k) => !k.startsWith(`${prefix}.parts/`)).sort();
  // files a previous (interrupted) run already finished are gone from staging or in the ledger
  const files: StagedFile[] = keys.map((key) => ({ key, name: key.slice(prefix.length), mtimeMs: mtimes.get(key) ?? null }));
  const result = await runIngestSession(ctx, sid, files, "upload");
  await blobs.deletePrefix(`${prefix}.parts/`);
  db.delete("kv", uploadItemsKey(sid));
  afterImport(result, result.photo_ids);
  return result;
});

registerJob("reimport_candidate", { lane: "io", title: "Import file" }, async (_ctx, params) => {
  const cid = Number(params.candidate_id);
  const cand = db.get("candidates", cid);
  if (!cand) throw new Error("candidate not found");
  const sess = cand.session_id ? db.get("import_sessions", cand.session_id) : undefined;
  const blob = cand.file_path ? await blobs.get(cand.file_path) : undefined;
  if (!blob) throw new Error(`the file is no longer stored in the browser: import ${cand.file_name} again`);
  const key = cand.file_path;
  const r = await ingestFile(blob, {
    name: cand.file_name,
    source: sess ? sess.kind : "upload",
    sourceRef: sess ? sess.root_path : null,
    sessionId: cand.session_id,
    fileKey: key,
    snapchatDate: sess && sess.kind === "snapchat" ? cand.source_date : null,
    mtimeMs: (blob as File).lastModified || null,
    force: true,
  });
  if (r.status === "accepted" || r.status === "duplicate") {
    await blobs.delete(key);
    const c = db.get("candidates", cid);
    if (c && c.file_path === key) {
      c.file_path = "";
      db.put("candidates", c);
    }
  }
  if (sess && r.status === "accepted") {
    const counts = { ...(sess.counts ?? {}) };
    bump(counts, "accepted");
    sess.counts = counts;
    db.put("import_sessions", sess);
  }
  const result: { message: string; status: string; photo_id: number | null; chain?: ChainStep[] } = {
    message: `${cand.file_name}: ${r.status}`,
    status: r.status,
    photo_id: r.photo_id ?? null,
  };
  if (r.status === "accepted" && r.photo_id !== undefined) {
    const st = loadSettings();
    if (autoProcessEnabled(st)) result.chain = processingChain([r.photo_id], st.grouping_active);
  }
  return result;
});

registerJob("delete_all_photos", { lane: "io", title: "Delete all photos" }, async (ctx) => {
  const ids = db
    .all("photos")
    .map((p) => p.id)
    .sort((a, b) => a - b);
  const total = ids.length;
  ctx.progress(0, total, `Deleting ${total} photos`);
  let done = 0;
  for (const pid of ids) {
    await ctx.checkCancelled();
    const photo = db.get("photos", pid);
    if (photo) await deletePhoto(photo, { remember: false });
    done++;
    ctx.progress(done, total, `Deleted ${done} of ${total}`);
  }
  return { message: `Deleted ${done} photos`, deleted: done };
});

/** Queue close-up rendering (abs/face) for photos whose flag a manual edit just turned on, when that job exists. */
export function queueCloseups(ids: number[]): void {
  if (!ids.length || !hasJob("render_closeups")) return;
  try {
    enqueue("render_closeups", { ids: [...new Set(ids)] });
  } catch (e) {
    console.warn("render_closeups not queued", e);
  }
}
