/**
 * Uploads and import history (port of backend/app/api/imports.py).
 *
 * In the browser, files are picked with <input type=file multiple> (the iPhone Photos picker or
 * Files) and handed to the upload-session routes, which keep each one as a staging/{session}/{name}
 * blob until the import job takes it into the library. The resumable chunk protocol of the
 * desktop still works (any chunk size), but lib/upload.ts sends each File in one PUT straight to
 * the router, so nothing is copied twice. Folder import / browsing are desktop-only (501).
 */
import { blobs, db, now, type ImportSessionRow } from "../db";
import { decode, isImageName, resizeLongSide, toJpeg } from "../imaging";
import { enqueue, jobToDict } from "../jobs";
import { BlobReply, HttpError, route, type Req } from "../router";
import { candidateOut, sessionOut } from "../schemas";
import { getUploadItems, setUploadItems, uploadItemsKey, THUMB_LONG_SIDE, type UploadItemRow } from "../services/ingest";
import { qInt } from "./core";

export const MAX_UPLOAD_MB = 300;
/** One PUT may carry a whole file (the web uploader sends Files directly). */
export const CHUNK_SIZE = 1 << 30;

const SAFE_PART = /[^\p{L}\p{N}\p{M}_.\- ()[\]&+,'@]+/gu;

/** _safe_relpath: a sanitized relative path ("a/b.jpg"). */
export function safeRelpath(raw: string | null | undefined, fallback: string): string {
  const s = (raw || fallback || "file").replace(/\\/g, "/");
  const parts = s
    .split("/")
    .filter((p) => p !== "" && p !== "." && p !== "..")
    .map((p) => p.replace(SAFE_PART, "_").slice(0, 120) || "_");
  return parts.length ? parts.join("/") : fallback.replace(SAFE_PART, "_") || "file";
}

const sid = (req: Req) => {
  const v = req.params.sid;
  if (!/^\d+$/.test(v)) throw new HttpError(422, "session_id: Input should be a valid integer");
  return parseInt(v, 10);
};
const intParam = (req: Req, n: string) => {
  const v = req.params[n];
  if (!/^\d+$/.test(v)) throw new HttpError(422, `${n}: Input should be a valid integer`);
  return parseInt(v, 10);
};

function uploadSession(id: number): ImportSessionRow {
  const s = db.get("import_sessions", id);
  if (!s || s.kind !== "upload") throw new HttpError(404, "upload session not found");
  return s;
}

function openSession(id: number): ImportSessionRow {
  const s = uploadSession(id);
  if (s.status !== "open") throw new HttpError(409, "upload session already committed");
  return s;
}

const itemOut = (it: UploadItemRow) => ({ id: it.id, rel_path: it.rel_path, size: it.size, received: it.received, status: it.status, chunk_size: CHUNK_SIZE });

const randomHex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A free staging key for rel (adds _1, _2 ... like the desktop when the name is taken). */
async function freeKey(sessionId: number, rel: string): Promise<string> {
  const base = `staging/${sessionId}/`;
  let key = base + rel;
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
  const file = rel.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const suffix = dot > 0 ? file.slice(dot) : "";
  let n = 1;
  // reserve synchronously: two uploads with the same name (iPhone often calls every photo
  // "image.jpg") may finish at the same time
  for (;;) {
    if (!reservedKeys.has(key)) {
      reservedKeys.add(key);
      if (!(await blobs.has(key))) return key;
    }
    key = `${base}${dir}${stem}_${n++}${suffix}`;
  }
}
const reservedKeys = new Set<string>();

function bumpStaged(sess: ImportSessionRow, n = 1): number {
  const counts = { ...(sess.counts ?? {}) };
  counts.staged = (counts.staged ?? 0) + n;
  sess.counts = counts;
  db.put("import_sessions", sess);
  return counts.staged;
}

/** Keep the file's name and time on the stored blob (a File survives IndexedDB). */
function asFile(blob: Blob, name: string, lastModified: number): Blob {
  if (blob instanceof File && blob.lastModified === lastModified) return blob;
  try {
    return new File([blob], name.split("/").pop() || "file", { type: blob.type, lastModified: lastModified || Date.now() });
  } catch {
    return blob;
  }
}

// ----------------------------------------------------------------------------- uploads

route("POST", "/imports/upload-session", () => {
  const s = db.insert("import_sessions", { kind: "upload", root_path: null, status: "open", counts: {}, options: {}, job_id: null, created_at: now(), finished_at: null });
  return sessionOut(s);
});

route("POST", "/imports/upload-session/:sid/files", async (req) => {
  const id = sid(req);
  const sess = openSession(id);
  const fd = await req.formData();
  const files = fd.getAll("files").filter((f): f is File => f instanceof Blob);
  if (!files.length) throw new HttpError(422, "files: Field required");
  const paths = fd.getAll("paths").map(String);
  const lm = fd.getAll("last_modified").map((x) => Number(x) || 0);
  let staged = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rel = safeRelpath(paths[i] ?? null, f.name || `file${i}`);
    const key = await freeKey(id, rel);
    await blobs.put(key, asFile(f, rel, lm[i] || f.lastModified || 0));
    const items = getUploadItems(id);
    items.push({ id: randomHex(), rel_path: rel, size: f.size, received: f.size, last_modified_ms: lm[i] || 0, status: "complete", key });
    setUploadItems(id, items);
    staged++;
  }
  const total = bumpStaged(sess, staged);
  return { staged, total_staged: total };
});

route("GET", "/imports/upload-session/:sid", (req) => {
  const s = uploadSession(sid(req));
  return { session: sessionOut(s), files: getUploadItems(s.id).map(itemOut) };
});

route("POST", "/imports/upload-session/:sid/files/init", (req) => {
  const id = sid(req);
  openSession(id);
  const b = req.json<{ rel_path?: string; size?: number; last_modified?: number }>();
  if (typeof b.rel_path !== "string") throw new HttpError(422, "rel_path: Field required");
  if (typeof b.size !== "number") throw new HttpError(422, "size: Field required");
  const rel = safeRelpath(b.rel_path, "file");
  const name = rel.split("/").pop()!;
  if (!isImageName(rel)) throw new HttpError(415, `not an image file: ${name}`);
  if (b.size <= 0) throw new HttpError(422, "empty file");
  if (b.size > MAX_UPLOAD_MB * 2 ** 20) throw new HttpError(413, `${name} is larger than ${MAX_UPLOAD_MB} MB`);
  const lm = Number(b.last_modified ?? 0) || 0;
  const items = getUploadItems(id);
  const existing = items.find((i) => i.rel_path === rel && i.size === b.size && i.last_modified_ms === lm);
  if (existing) return itemOut(existing); // resume (or already complete)
  const it: UploadItemRow = { id: randomHex(), rel_path: rel, size: b.size, received: 0, last_modified_ms: lm, status: "open", key: null };
  items.push(it);
  setUploadItems(id, items);
  return itemOut(it);
});

route("GET", "/imports/upload-session/:sid/files/:item", (req) => {
  const it = getUploadItems(sid(req)).find((i) => i.id === req.params.item);
  if (!it) throw new HttpError(404, "upload not found");
  return itemOut(it);
});

route("PUT", "/imports/upload-session/:sid/files/:item", async (req) => {
  const id = sid(req);
  const sess = openSession(id);
  const items = getUploadItems(id);
  const it = items.find((i) => i.id === req.params.item);
  if (!it) throw new HttpError(404, "upload not found");
  if (it.status === "complete") return itemOut(it);
  const offset = qInt(req, "offset");
  if (offset === undefined) throw new HttpError(422, "offset: Field required");
  if (offset !== it.received) throw new HttpError(409, `offset ${offset} != received ${it.received}`);
  const chunk = await req.blob();
  if (chunk.size > it.size - it.received) throw new HttpError(413, "chunk too large");
  const partKey = `staging/${id}/.parts/${it.id}`;
  let data: Blob = chunk;
  if (it.received > 0) {
    const prev = await blobs.get(partKey);
    if (!prev || prev.size !== it.received) {
      // the stored part is shorter than recorded: restart this file
      it.received = prev?.size ?? 0;
      setUploadItems(id, items);
      throw new HttpError(409, `offset ${offset} != received ${it.received}`);
    }
    data = new Blob([prev, chunk], { type: chunk.type });
  }
  it.received += chunk.size;
  if (it.received === it.size) {
    const key = await freeKey(id, it.rel_path);
    await blobs.put(key, asFile(data, it.rel_path, it.last_modified_ms));
    if (data !== chunk) await blobs.delete(partKey);
    it.status = "complete";
    it.key = key;
    bumpStaged(sess);
  } else {
    await blobs.put(partKey, data);
  }
  setUploadItems(id, items);
  return itemOut(it);
});

route("POST", "/imports/upload-session/:sid/commit", (req) => {
  const id = sid(req);
  const sess = uploadSession(id);
  if (!["open", "failed", "cancelled"].includes(sess.status)) throw new HttpError(409, `session is ${sess.status}`);
  sess.status = "queued";
  db.put("import_sessions", sess);
  const j = enqueue("ingest_upload", { session_id: id }, true);
  sess.job_id = j.id;
  db.put("import_sessions", sess);
  return { session: sessionOut(sess), job: jobToDict(j) };
});

route("DELETE", "/imports/upload-session/:sid", async (req) => {
  const id = sid(req);
  const sess = uploadSession(id);
  if (sess.status !== "open") throw new HttpError(409, "session already committed");
  await blobs.deletePrefix(`staging/${id}/`);
  db.delete("kv", uploadItemsKey(id));
  db.delete("import_sessions", id);
  return { deleted: id };
});

// ----------------------------------------------------------------------------- folders (desktop only)

const NO_FOLDERS =
  "Importing a folder by path needs the desktop app. In the web app, use \"Choose photos\": on iPhone you can select many photos at once in the Photos picker.";
route("POST", "/imports/folder", () => {
  throw new HttpError(501, NO_FOLDERS);
});
route("POST", "/imports/browse", () => {
  throw new HttpError(501, NO_FOLDERS);
});

// ----------------------------------------------------------------------------- history

route("GET", "/imports", (req) => {
  const limit = qInt(req, "limit", 50)!;
  return db
    .all("import_sessions")
    .sort((a, b) => b.id - a.id)
    .slice(0, Math.max(0, limit))
    .map(sessionOut);
});

route("GET", "/imports/:id", (req) => {
  const id = intParam(req, "id");
  const sess = db.get("import_sessions", id);
  if (!sess) throw new HttpError(404, "import session not found");
  const out: Record<string, unknown> = sessionOut(sess);
  const active = sess.status === "queued" || sess.status === "running";
  const decisions: Record<string, number> = {};
  for (const c of db.where("candidates", (x) => x.session_id === id)) {
    if (c.decision === "review" && active) continue;
    decisions[c.decision] = (decisions[c.decision] ?? 0) + 1;
  }
  out.decisions = decisions;
  return out;
});

route("GET", "/imports/:id/candidates", (req) => {
  const id = intParam(req, "id");
  const page = qInt(req, "page", 1)!;
  const pageSize = qInt(req, "page_size", 200)!;
  const sess = db.get("import_sessions", id);
  const hideReview = !!sess && (sess.status === "queued" || sess.status === "running");
  const decision = req.query.get("decision");
  const decs = decision ? new Set(decision.split(",")) : null;
  const rows = db
    .where("candidates", (c) => c.session_id === id && !(hideReview && c.decision === "review") && (!decs || decs.has(c.decision)))
    .sort((a, b) => a.id - b.id);
  const start = Math.max(0, (page - 1) * pageSize);
  return { items: rows.slice(start, start + pageSize).map(candidateOut), total: rows.length, page, page_size: pageSize };
});

route("POST", "/imports/candidates/:id/keep", (req) => {
  const id = intParam(req, "id");
  const c = db.get("candidates", id);
  if (!c) throw new HttpError(404, "candidate not found");
  if (c.photo_id && c.decision === "accepted") throw new HttpError(409, "already in the library");
  return jobToDict(enqueue("reimport_candidate", { candidate_id: id }, true));
});

route("GET", "/imports/candidates/:id/thumb", async (req) => {
  const id = intParam(req, "id");
  const c = db.get("candidates", id);
  if (!c) throw new HttpError(404, "candidate not found");
  if (c.photo_id) {
    const t = await blobs.get(`thumb/${c.photo_id}`);
    if (t) return new BlobReply(t, "image/jpeg");
  }
  const cacheKey = `candidate_thumb/${id}`;
  let thumb = await blobs.get(cacheKey);
  if (!thumb) {
    const src = c.file_path ? await blobs.get(c.file_path) : undefined;
    if (!src) throw new HttpError(404, "source file missing");
    try {
      const bmp = await decode(src);
      thumb = await toJpeg(resizeLongSide(bmp, THUMB_LONG_SIDE), 0.82);
      bmp.close();
    } catch (e) {
      throw new HttpError(415, `cannot render: ${(e as Error).message}`);
    }
    await blobs.put(cacheKey, thumb);
  }
  return new BlobReply(thumb, "image/jpeg", { cache: "private, max-age=86400" });
});

route("DELETE", "/imports/:id", async (req) => {
  const id = intParam(req, "id");
  const sess = db.get("import_sessions", id);
  if (!sess) throw new HttpError(404, "import session not found");
  if (sess.status === "queued" || sess.status === "running") throw new HttpError(409, "import is still running");
  // photos stay; ledger rows stay (unlinked). Web: the staged files of an upload go too
  // (Snapchat imports keep theirs: the review queue still shows those candidates).
  const staged = sess.kind === "upload" ? `staging/${id}/` : null;
  for (const c of db.where("candidates", (x) => x.session_id === id)) {
    c.session_id = null;
    if (staged && c.file_path.startsWith(staged)) c.file_path = "";
    db.put("candidates", c);
  }
  if (staged) await blobs.deletePrefix(staged);
  db.delete("kv", uploadItemsKey(id));
  db.delete("import_sessions", id);
  return { deleted: id };
});
