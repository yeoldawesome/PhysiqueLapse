/**
 * Snapchat Memories import in the browser (port of services/snapchat.py + snapchat_zip.py).
 *
 * The user picks the export zips (mydata~123.zip, mydata~123-2.zip, ...) from the Files app. They
 * are never copied into storage: the File handles stay in memory for the page's lifetime (a page
 * reload forgets them; picking the same zips again resumes), and entries are read one at a time
 * with File.slice (ZipReader). Only photos (not caption overlays, not videos) and
 * memories_history.json are extracted, into staging/{session}/memories/{name} and
 * staging/{session}/json/memories_history.json blobs. Nested per-memory zips are read whole.
 *
 * Then the regular Snapchat import: date matching (UTC -> local), one candidate per photo
 * (sha256 ledger), CLIP + pose scoring, auto-accept -> ingestFile, the rest to the review queue.
 */
import { blobs, db, now, type ImportCandidateRow, type ImportSessionRow } from "../db";
import { isImageName, isVideoName, sha256Hex, sha256HexBytes } from "../imaging";
import { hasJob, JobCancelled, runInline, type JobContext } from "../jobs";
import { kvGet, kvSet, loadSettings, type AppSettings } from "../settings";
import { utcToLocal } from "./dates";
import { ingestFile, loadIngestIndex, processingChain } from "./ingest";
import { closePrepared, filterNote, filterStream, warmFilter, FILTER_BATCH, preparePhoto, resetFilterNote, scorePrepared, type Prepared, type ScoreOut } from "./import_filter";
import { dosTimeMs, ZipReader, type ZipEntry } from "./zipread";

export const META_NAMES = new Set(["memories_history.json"]);
export const FINAL = ["accepted", "rejected", "auto_reject", "duplicate", "deleted", "error"];

export const stagingPrefix = (sid: number) => `staging/${sid}/`;
export const metaKey = (sid: number) => `staging/${sid}/json/memories_history.json`;
const MOBILE_PROFILE =
  typeof navigator !== "undefined" &&
  (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

// ----------------------------------------------------------------------------- zip handles

/** Picked zip files of this page, by zip id (lost on reload; the user picks them again). */
const zipFiles = new Map<string, File | Blob>();

export const zipId = (f: { name: string; size: number; lastModified?: number }) => `zip:${f.name}:${f.size}:${f.lastModified ?? 0}`;
export const zipPresent = (id: string) => zipFiles.has(id);
export const forgetZip = (id: string) => zipFiles.delete(id);
export function rememberZip(id: string, f: File | Blob): void {
  zipFiles.set(id, f);
}

// ----------------------------------------------------------------------------- entry filtering

const baseName = (name: string) => name.split("/").pop() ?? "";

/** 'image' | 'meta' | 'zip' | null for a zip entry name (snapchat_zip._wanted). */
export function wanted(name: string): "image" | "meta" | "zip" | null {
  const base = baseName(name);
  const low = base.toLowerCase();
  if (!base || low.startsWith(".") || name.toLowerCase().includes("__macosx")) return null;
  if (META_NAMES.has(low)) return "meta";
  if (low.endsWith(".zip")) return "zip";
  if (low.includes("overlay")) return null;
  if (isImageName(base)) return "image";
  return null;
}

export interface ZipSummary {
  path: string;
  name: string;
  bytes: number;
  photos: number;
  videos: number;
  nested_zips: number;
  has_metadata: boolean;
  error: string | null;
}

/** Quick look inside a zip without extracting (snapchat_zip.zip_summary). */
export async function zipSummary(id: string, name: string, f: Blob): Promise<ZipSummary> {
  const out: ZipSummary = { path: id, name, bytes: f.size, photos: 0, videos: 0, nested_zips: 0, has_metadata: false, error: null };
  try {
    for (const e of await new ZipReader(f).entries()) {
      if (e.isDir) continue;
      const k = wanted(e.name);
      if (k === "image") out.photos++;
      else if (k === "zip") out.nested_zips++;
      else if (k === "meta") out.has_metadata = true;
      else if (isVideoName(e.name)) out.videos++;
    }
  } catch (e) {
    out.error = `not a readable zip: ${(e as Error).message}`;
  }
  return out;
}

// ----------------------------------------------------------------------------- extraction

type Counts = Record<string, number>;
const bump = (c: Counts, k: string, n = 1) => (c[k] = (c[k] ?? 0) + n);

/** Destination key; null when an identical-size file is already there (resume). */
function uniqueKey(dir: string, base: string, size: number, existing: Map<string, number>): string | null {
  const k = dir + base;
  if (!existing.has(k)) return k;
  if (existing.get(k) === size) return null;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  for (let i = 1; ; i++) {
    const q = `${dir}${stem}_${i}${ext}`;
    if (!existing.has(q)) return q;
    if (existing.get(q) === size) return null;
  }
}

/**
 * What extraction learned about each staged photo while its bytes were in memory: sha256 and
 * size, by blob key (kv, per session). Phase 1 uses it instead of reading every blob back to
 * hash it, and a resumed unzip uses the sizes instead of loading every staged blob handle.
 */
export const stagedInfoKey = (sid: number) => `snapchat_staged/${sid}`;
export type StagedInfo = Record<string, [sha: string, size: number]>;

/** Sizes of the blobs already staged (resume). */
async function stagedSizes(sid: number): Promise<Map<string, number>> {
  const info = kvGet<StagedInfo>(stagedInfoKey(sid), {});
  const keys = await blobs.keys(stagingPrefix(sid));
  if (keys.every((k) => info[k])) return new Map(keys.map((k) => [k, info[k][1]]));
  return blobs.sizes(stagingPrefix(sid));
}

interface ExtractBatch {
  entries: [string, Blob][];
  bytes: number;
}

class ExtractStorageError extends Error {
  constructor(error: unknown) {
    super(`could not store extracted files: ${error instanceof Error ? error.message : String(error)}`);
    this.name = "ExtractStorageError";
  }
}

async function flushExtractBatch(batch: ExtractBatch): Promise<void> {
  if (!batch.entries.length) return;
  try {
    await blobs.putMany(batch.entries);
  } catch (error) {
    throw new ExtractStorageError(error);
  }
  batch.entries = [];
  batch.bytes = 0;
}

export async function extractZip(
  zip: ZipReader,
  sid: number,
  counts: Counts,
  existing: Map<string, number>,
  depth = 0,
  ctx?: JobContext,
  onFile?: () => void,
  batch?: ExtractBatch,
  staged?: StagedInfo,
  onBatch?: () => void,
): Promise<void> {
  const writes = batch ?? { entries: [], bytes: 0 };
  const ownsBatch = batch === undefined;
  // plan first (names, resume skips), then read the wanted entries with few, large blob reads
  const jobs = new Map<ZipEntry, { kind: "image" | "meta" | "zip"; key: string | null; base: string }>();
  for (const info of await zip.entries()) {
    if (info.isDir) continue;
    if (ctx) await ctx.checkCancelled();
    const kind = wanted(info.name);
    if (kind === null) {
      const low = info.name.toLowerCase();
      if (isVideoName(low)) bump(counts, "videos_skipped");
      else if (low.includes("overlay")) bump(counts, "overlays_skipped");
      continue;
    }
    if (kind === "zip") {
      if (depth < 2) jobs.set(info, { kind, key: null, base: "" });
      continue;
    }
    const base = baseName(info.name);
    const dir = `${stagingPrefix(sid)}${kind === "meta" ? "json" : "memories"}/`;
    const key = uniqueKey(dir, base, info.size, existing);
    if (key === null) {
      bump(counts, "already_extracted");
      continue;
    }
    existing.set(key, info.size);
    jobs.set(info, { kind, key, base });
  }
  const mobileRuns = MOBILE_PROFILE ? { maxRunBytes: 4 << 20 } : {};
  await zip.readMany(
    [...jobs.keys()],
    async (info, data) => {
      const job = jobs.get(info)!;
      if (ctx) await ctx.checkCancelled();
      if (job.kind === "zip") {
        try {
          const inner = new ZipReader(new Blob([data as BlobPart]));
          await extractZip(inner, sid, counts, existing, depth + 1, ctx, onFile, writes, staged, onBatch);
        } catch (e) {
          if (e instanceof JobCancelled || e instanceof ExtractStorageError) throw e;
          bump(counts, "errors");
        }
        return;
      }
      const key = job.key!;
      // hash while the bytes are in memory: nothing reads this blob back just to hash it
      if (staged) staged[key] = [await sha256HexBytes(data as BufferSource), info.size];
      writes.entries.push([key, makeFile(data, job.base, info)]);
      writes.bytes += data.length;
      bump(counts, job.kind === "image" ? "photos_extracted" : "metadata_files");
      bump(counts, "bytes", info.size);
      onFile?.();
      if (writes.entries.length >= (MOBILE_PROFILE ? 8 : 25) || writes.bytes > (MOBILE_PROFILE ? 8e6 : 32e6)) {
        await flushExtractBatch(writes);
        onBatch?.();
      }
    },
    mobileRuns,
  );
  if (ownsBatch) await flushExtractBatch(writes);
}

function makeFile(data: Uint8Array, name: string, info: ZipEntry): Blob {
  let lastModified: number | undefined;
  try {
    lastModified = dosTimeMs(info);
  } catch {
    lastModified = undefined;
  }
  return typeof File !== "undefined" ? new File([data as BlobPart], name, { lastModified }) : new Blob([data as BlobPart]);
}

// ----------------------------------------------------------------------------- metadata / dates

export interface MetaEntry {
  utc: string; // "YYYY-MM-DD HH:MM:SS"
  type: "image" | "video";
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** snapchat._parse_utc: "2024-03-15 18:22:01 UTC" -> "2024-03-15 18:22:01", or null. */
export function parseUtc(raw: string): string | null {
  const s = (raw || "").replace(" UTC", "").trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?: (\d{1,2}):(\d{1,2})(?::(\d{1,2}))?|T(\d{1,2}):(\d{1,2}):(\d{1,2}))$/.exec(s);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const hh = +(m[4] ?? m[7]);
  const mi = +(m[5] ?? m[8]);
  const ss = +(m[6] ?? m[9] ?? 0);
  const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || hh > 23 || mi > 59 || ss > 59) return null;
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)} ${pad(hh)}:${pad(mi)}:${pad(ss)}`;
}

export function loadMetadata(text: string): MetaEntry[] {
  const data = JSON.parse(text) as unknown;
  const items = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>)["Saved Media"] : data;
  const out: MetaEntry[] = [];
  for (const it of (Array.isArray(items) ? items : []) as unknown[]) {
    if (!it || typeof it !== "object") continue;
    const r = it as Record<string, unknown>;
    const utc = parseUtc(String(r.Date ?? ""));
    if (utc === null) continue;
    const t = String(r["Media Type"] ?? "").toLowerCase();
    out.push({ utc, type: t.startsWith("video") ? "video" : "image" });
  }
  return out;
}

export interface SnapFile {
  key: string;
  name: string; // relative name, "memories/<base>"
  kind: "image" | "video" | "overlay" | "other";
  day: string | null; // YYYY-MM-DD (UTC) from the file name
}

export function classifyFile(key: string, name: string): SnapFile {
  const base = baseName(name);
  const low = base.toLowerCase();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(base);
  const day = m ? m[1] : null;
  if (low.includes("overlay")) return { key, name, kind: "overlay", day };
  if (isVideoName(base)) return { key, name, kind: "video", day };
  if (isImageName(base)) return { key, name, kind: "image", day };
  return { key, name, kind: "other", day };
}

/**
 * snapchat.match_metadata: file key -> [utc, confidence]. A file gets the exact timestamp when
 * exactly one metadata entry of its type exists on its UTC day and it is the only such file that
 * day; otherwise the day at noon.
 */
export function matchMetadata(entries: MetaEntry[], files: SnapFile[]): Map<string, [string, "high" | "medium"]> {
  const byDay = new Map<string, string[]>();
  for (const e of entries) {
    const k = `${e.utc.slice(0, 10)}|${e.type}`;
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k)!.push(e.utc);
  }
  const perDay = new Map<string, number>();
  for (const f of files)
    if ((f.kind === "image" || f.kind === "video") && f.day) perDay.set(`${f.day}|${f.kind}`, (perDay.get(`${f.day}|${f.kind}`) ?? 0) + 1);
  const out = new Map<string, [string, "high" | "medium"]>();
  for (const f of files) {
    if (f.kind !== "image" || !f.day) continue;
    const cands = byDay.get(`${f.day}|image`) ?? [];
    if (cands.length === 1 && perDay.get(`${f.day}|image`) === 1) out.set(f.key, [cands[0], "high"]);
    else if (parseUtc(`${f.day} 12:00:00`)) out.set(f.key, [`${f.day} 12:00:00`, "medium"]);
  }
  return out;
}

// ----------------------------------------------------------------------------- scoring

/** Apply a filter result to a candidate row. */
function applyScore(c: ImportCandidateRow, r: ScoreOut): void {
  c.clip_score = Math.round(r.clip * 10000) / 10000;
  c.pose_score = r.pose;
  c.score = r.score;
  c.decision = r.decision;
  c.decided_by = "auto";
  c.decided_at = now();
}

/** CLIP + pose scores for a batch of pending candidates (snapchat._score_batch). One read + one decode per photo. */
export async function scoreBatch(cands: ImportCandidateRow[], settings: AppSettings): Promise<void> {
  const prepared: Prepared[] = await Promise.all(
    cands.map(async (c) => {
      const blob = await blobs.get(c.file_path);
      return blob ? preparePhoto(blob, { sha256: c.sha256 }) : ({ sha256: c.sha256, bytes: new ArrayBuffer(0), error: "staged file is gone" } as Prepared);
    }),
  );
  try {
    const scores = await scorePrepared(prepared, settings);
    cands.forEach((c, i) => {
      const r = scores[i];
      if (r) applyScore(c, r);
      else {
        c.decision = "error";
        c.error = `unreadable: ${prepared[i].error ?? "unknown"}`.replace("unreadable: unreadable: ", "unreadable: ").slice(0, 300);
      }
    });
  } finally {
    prepared.forEach(closePrepared);
  }
}

// ----------------------------------------------------------------------------- jobs

function sessionOrThrow(sid: number): ImportSessionRow {
  const s = db.get("import_sessions", sid);
  if (!s) throw new Error("import session not found");
  return s;
}

/** The staged files of a session (the web's scan of the extracted folder). */
async function scanStaged(sid: number): Promise<{ files: SnapFile[]; entries: MetaEntry[]; warnings: string[] }> {
  const warnings: string[] = [];
  const files: SnapFile[] = [];
  let entries: MetaEntry[] = [];
  const meta = metaKey(sid);
  for (const k of (await blobs.keys(stagingPrefix(sid))).sort()) {
    if (k === meta) continue;
    const rel = k.slice(stagingPrefix(sid).length);
    if (/\.(json|html?|txt|css|js)$/i.test(rel)) continue;
    files.push(classifyFile(k, rel));
  }
  const mb = await blobs.get(meta);
  if (mb) {
    try {
      entries = loadMetadata(await mb.text());
    } catch (e) {
      warnings.push(`could not read memories_history.json: ${(e as Error).message}`);
    }
  } else warnings.push("memories_history.json not found; dates will come from file names");
  if (!files.some((f) => f.kind === "image")) warnings.push("no image files found");
  return { files, entries, warnings };
}

/** snapchat._run_import on the staged files of a session. */
export async function runImport(ctx: JobContext, sid: number, deferCompletion = false) {
  const settings = loadSettings();
  let sess = sessionOrThrow(sid);
  sess.status = "running";
  sess.job_id = ctx.jobId;
  db.put("import_sessions", sess);
  ctx.message("Scanning export");
  resetFilterNote();
  const { files, entries } = await scanStaged(sid);
  const matched = matchMetadata(entries, files);
  const counts: Record<string, number> = { ...(sess.counts ?? {}) };
  const kinds: Record<string, number> = {};
  for (const f of files) kinds[f.kind] = (kinds[f.kind] ?? 0) + 1;
  Object.assign(counts, { files: files.length, images: kinds.image ?? 0, videos_skipped: kinds.video ?? 0, overlays_skipped: kinds.overlay ?? 0 });
  const unpack = ((sess.options ?? {}).unpack_counts ?? {}) as Record<string, number>;
  if (unpack.videos_skipped) counts.videos_skipped = unpack.videos_skipped;
  if (unpack.overlays_skipped) counts.overlays_skipped = unpack.overlays_skipped;
  sess.counts = counts;
  db.put("import_sessions", sess);

  // phase 1: one candidate per image (hash once; resumable)
  const sessionCandidates = db.where("candidates", (c) => c.session_id === sid);
  const known = new Set(sessionCandidates.map((c) => c.file_path));
  const candidatesBySha = new Map<string, ImportCandidateRow>();
  for (const c of db.all("candidates")) if (!candidatesBySha.has(c.sha256)) candidatesBySha.set(c.sha256, c);
  const imgs = files.filter((f) => f.kind === "image");
  const stagedInfo = kvGet<StagedInfo>(stagedInfoKey(sid), {});
  ctx.progress(0, imgs.length, "Hashing files");
  const hashBatchSize = 4;
  for (let start = 0; start < imgs.length; start += hashBatchSize) {
    const batch = imgs.slice(start, start + hashBatchSize);
    const hashed = await Promise.all(
      batch.map(async (f) => {
        await ctx.checkCancelled();
        if (known.has(f.key)) return null;
        // hashed while unzipping: no blob read at all
        const pre = stagedInfo[f.key];
        if (pre) return { file: f, sha: pre[0] };
        const blob = await blobs.get(f.key);
        return blob ? { file: f, sha: await sha256Hex(blob) } : null;
      }),
    );
    for (const item of hashed) {
      if (!item) continue;
      const { file: f, sha } = item;
      const cand = candidatesBySha.get(sha);
      const m = matched.get(f.key);
      const local = m ? utcToLocal(m[0], settings.timezone) : null;
      const conf = m ? m[1] : "low";
      if (!cand) {
        const created = db.insert("candidates", {
          session_id: sid,
          file_path: f.key,
          file_name: f.name,
          sha256: sha,
          phash: null,
          source_date: local,
          date_source: conf === "high" ? "snapchat_metadata" : "filename",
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
        });
        candidatesBySha.set(sha, created);
      } else if (!FINAL.includes(cand.decision)) {
        cand.session_id = sid;
        cand.file_path = f.key;
        cand.source_date = cand.source_date ?? local;
        db.put("candidates", cand);
      }
    }
    const done = start + batch.length;
    if (done % 50 === 0 || done === imgs.length) ctx.progress(done, imgs.length, `Hashing files ${done}/${imgs.length}`);
  }

  db.delete("kv", stagedInfoKey(sid)); // the hashes now live in the candidate rows
  // phase 2: score pending candidates in batches
  if (!(globalThis as { __plNoWarm?: boolean }).__plNoWarm) warmFilter();
  const pending = db.where("candidates", (c) => c.session_id === sid && c.decision === "pending").sort((a, b) => a.id - b.id);
  const total = pending.length;
  ctx.progress(0, total, `Scoring ${total} images (loading models)`);
  const index = loadIngestIndex();
  let accepted = 0;
  const importedIds: number[] = [];
  const t0 = Date.now();
  // pipelined: read+decode batch k+1 while batch k is scored; accepted photos are ingested from the
  // same decode while batch k+1 is scored
  let doneCount = 0;
  await filterStream(pending, {
    settings,
    batchSize: FILTER_BATCH,
    sha: (c) => c.sha256,
    load: (c) => blobs.get(c.file_path),
    checkCancelled: () => ctx.checkCancelled(),
    consume: async (batch, prepared, scores) => {
      batch.forEach((c, i) => {
        const r = scores[i];
        if (r) applyScore(c, r);
        else {
          c.decision = "error";
          c.error = (prepared[i].error ?? "unreadable").slice(0, 300);
        }
        db.put("candidates", c);
      });
      for (let i = 0; i < batch.length; i++) {
        const c = batch[i];
        if (c.decision !== "auto_accept") continue;
        const p = prepared[i];
        const blob = await blobs.get(c.file_path);
        if (!blob) continue;
        const r = await ingestFile(blob, {
          name: c.file_name,
          source: "snapchat",
          sourceRef: stagingPrefix(sid),
          sessionId: sid,
          fileKey: c.file_path,
          snapchatDate: c.source_date,
          snapchatConfidence: c.date_source === "snapchat_metadata" ? "high" : "medium",
          index,
          settings,
          sha256: p.sha256,
          bytes: p.bytes,
          bitmap: p.bitmap,
        });
        const cand = db.get("candidates", c.id);
        if (r.status === "accepted" && cand) {
          accepted++;
          if (r.photo_id !== undefined) importedIds.push(r.photo_id);
          cand.decision = "auto_accept";
          cand.decided_by = "auto";
          db.put("candidates", cand);
        }
      }
      doneCount += batch.length;
      const el = (Date.now() - t0) / 1000;
      const eta = doneCount ? (el / doneCount) * (total - doneCount) : 0;
      ctx.progress(
        doneCount,
        total,
        `Scored ${doneCount}/${total} · ${accepted} imported · ETA ${Math.floor(eta / 60)}m${String(Math.floor(eta % 60)).padStart(2, "0")}s`,
      );
    },
  });

  const dec: Record<string, number> = {};
  for (const c of db.where("candidates", (x) => x.session_id === sid)) dec[c.decision] = (dec[c.decision] ?? 0) + 1;
  Object.assign(counts, {
    accepted: (dec.auto_accept ?? 0) + (dec.accepted ?? 0),
    rejected: (dec.auto_reject ?? 0) + (dec.rejected ?? 0),
    review: dec.review ?? 0,
    duplicates: dec.duplicate ?? 0,
    errors: dec.error ?? 0,
  });
  sess = sessionOrThrow(sid);
  sess.counts = counts;
  if (!deferCompletion) {
    sess.status = "done";
    sess.finished_at = now();
  }
  db.put("import_sessions", sess);
  await db.flush();
  const msg = `Snapchat: ${counts.accepted} imported, ${counts.review} to review, ${counts.rejected} rejected${filterNote()}`;
  return { message: msg, counts, session_id: sid, photo_ids: importedIds };
}

function markStopped(ctx: JobContext, sid: number): void {
  const s = db.get("import_sessions", sid);
  if (s && (s.status === "queued" || s.status === "running")) {
    s.status = ctx.cancelled ? "cancelled" : "failed";
    db.put("import_sessions", s);
  }
}

export async function jobSnapchatImport(ctx: JobContext, params: Record<string, unknown>) {
  const sid = Number(params.session_id);
  try {
    return await runImport(ctx, sid, !!params.defer_completion);
  } catch (e) {
    markStopped(ctx, sid);
    throw e;
  }
}

export interface ZipRef {
  path: string; // zip id
  name: string;
  uploaded: boolean;
  bytes: number;
  photos: number;
  videos: number;
  nested_zips: number;
  has_metadata: boolean;
}

async function unpackAll(ctx: JobContext, sid: number) {
  let sess = sessionOrThrow(sid);
  const opts = { ...(sess.options ?? {}) } as Record<string, unknown>;
  const zips = (opts.zips ?? []) as ZipRef[];
  if (!(globalThis as { __plNoWarm?: boolean }).__plNoWarm) warmFilter(); // compile pose/CLIP while the zip unpacks
  sess.status = "running";
  sess.job_id = ctx.jobId;
  sess.root_path = stagingPrefix(sid);
  db.put("import_sessions", sess);
  const done = new Set((opts.extracted_zips ?? []) as string[]);
  const existing = await stagedSizes(sid);
  const staged = kvGet<StagedInfo>(stagedInfoKey(sid), {});
  let savedCount = Object.keys(staged).length;
  const saveStaged = (everyAtLeast = 0) => {
    const n = Object.keys(staged).length;
    if (n - savedCount < everyAtLeast || n === savedCount) return;
    kvSet(stagedInfoKey(sid), { ...staged });
    savedCount = n;
  };
  for (let i = 0; i < zips.length; i++) {
    await ctx.checkCancelled();
    const z = zips[i];
    if (done.has(z.path)) continue;
    const f = zipFiles.get(z.path);
    if (!f) throw new Error(`zip not available any more: ${z.name}. Pick the same zip files again to continue (finished work is kept).`);
    ctx.progress(i, zips.length, `Unpacking ${z.name} (${i + 1}/${zips.length})`);
    const counts: Counts = {};
    let n = 0;
    await extractZip(
      new ZipReader(f),
      sid,
      counts,
      existing,
      0,
      ctx,
      () => {
        n++;
        if (n % 25 === 0) ctx.message(`Unpacking ${z.name} (${i + 1}/${zips.length}): ${n} photos`);
      },
      undefined,
      staged,
      () => saveStaged(200),
    );
    saveStaged();
    done.add(z.path);
    sess = sessionOrThrow(sid);
    const o = { ...(sess.options ?? {}) } as Record<string, unknown>;
    o.extracted_zips = [...done].sort();
    const merged = { ...((o.unpack_counts ?? {}) as Counts) };
    for (const [k, v] of Object.entries(counts)) if (k !== "bytes") merged[k] = (merged[k] ?? 0) + v;
    o.unpack_counts = merged;
    o.staging_bytes = Number(o.staging_bytes ?? 0) + (counts.bytes ?? 0);
    sess.options = o;
    db.put("import_sessions", sess);
    await db.flush();
  }
  return runImport(ctx, sid, !!opts.auto_pipeline);
}

export async function jobSnapchatZips(ctx: JobContext, params: Record<string, unknown>) {
  const sid = Number(params.session_id);
  try {
    const result = (await unpackAll(ctx, sid)) as Record<string, unknown> & { message: string; counts: Record<string, number>; photo_ids: number[] };
    const opts = (db.get("import_sessions", sid)?.options ?? {}) as Record<string, unknown>;
    if (opts.auto_pipeline) {
      const processingIds = new Set(result.photo_ids);
      for (const photo of db.where("photos", (p) => p.landmarks_status === "pending" || p.landmarks_status === "failed")) processingIds.add(photo.id);
      const steps = processingIds.size ? processingChain([...processingIds].sort((a, b) => a - b), loadSettings().grouping_active) : [];
      const titles: Record<string, string> = {
        extract_landmarks: "Extracting pose landmarks",
        classify_poses: "Grouping photos by pose",
        group_poses: "Grouping photos by pose",
        align_photos: "Aligning photos",
      };
      for (const { type, params: stepParams } of steps) {
        if (!hasJob(type)) continue;
        ctx.message(titles[type] ?? type);
        await runInline(type, ctx, stepParams);
      }
      const s = db.get("import_sessions", sid);
      if (s) {
        s.status = "done";
        s.finished_at = now();
        db.put("import_sessions", s);
      }
      const c = result.counts ?? {};
      result.message =
        `Snapchat import and processing complete: ${c.accepted ?? 0} imported, ` +
        `${c.review ?? 0} ready for review, ${c.rejected ?? 0} filtered out${filterNote()}`;
    }
    return result;
  } catch (e) {
    markStopped(ctx, sid);
    throw e;
  }
}

/** Delete a session's staged files (snapchat_zip.delete_staging). */
export async function deleteStaging(sid: number): Promise<number> {
  const n = await blobs.deletePrefix(stagingPrefix(sid));
  const s = db.get("import_sessions", sid);
  if (s) {
    s.options = { ...(s.options ?? {}), staging_bytes: 0 };
    db.put("import_sessions", s);
  }
  return n;
}
