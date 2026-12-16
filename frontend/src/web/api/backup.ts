/**
 * Backup and restore (web only). The browser can lose a site's data, and people switch phones,
 * so the whole library can be written to one .zip and read back.
 *
 * Backup format (also written by backend/scripts/export_web_backup.py from a desktop library):
 *
 *   manifest.json          {"format": "physiquelapse-backup", "version": 1, "source": "web"|"desktop",
 *                           "created_at", "app_version", "tables": {name: rows}, "blobs": {key: {"type", "size"}}}
 *   tables/<table>.json    every row of a table of web/db.ts (same snake_case fields), JSON array
 *   blobs/<key>            every file of the `blobs` store under its key (original/12, thumb/12, ...)
 *
 * Blobs are stored uncompressed (they are JPEG/PNG already), JSON is deflated. ZIP64 records are
 * written when a size or offset needs them, so libraries over 4 GB work. Left out because they
 * are rebuilt on demand: fullres/* (JPEG copies of HEIC originals), candidate_thumb/*, unfinished
 * upload parts, and the backup itself. The jobs table is not restored (history only).
 *
 * Reading uses Blob.slice on the picked file (central directory first), so even a multi-GB backup
 * is restored without loading it into memory, which matters on an iPhone.
 */
import { deflateSync, inflateSync } from "fflate";
import { blobs, db, KEYS, localIso, now, type TableName } from "../db";
import { registerJob, enqueue, jobToDict, type JobContext } from "../jobs";
import { apiPath, BlobReply, HttpError, route } from "../router";
import { newPhotoRow } from "../services/ingest";
import { seedLibrary, storageEstimate } from "./core";
import pkg from "../../../package.json";

export const BACKUP_FORMAT = "physiquelapse-backup";
export const BACKUP_VERSION = 1;
const LATEST_KEY = "export_backup/latest";
const SKIP_PREFIXES = ["export_backup/", "fullres/", "candidate_thumb/"];
const SKIP_TABLES_EXPORT: TableName[] = ["jobs"];

// ============================================================================= CRC-32

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

export async function crc32Blob(blob: Blob): Promise<number> {
  const chunkSize = 1024 * 1024;
  let crc = 0;
  for (let start = 0; start < blob.size; start += chunkSize) {
    crc = crc32(new Uint8Array(await blob.slice(start, start + chunkSize).arrayBuffer()), crc);
  }
  return crc;
}

// ============================================================================= ZIP writer (stored + deflate, ZIP64 when needed)

const U32 = 0xffffffff;
const enc = new TextEncoder();

function dosTime(d: Date): [number, number] {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

interface CentralEntry {
  name: Uint8Array;
  method: number;
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  time: number;
  date: number;
}

/** Builds a zip as a Blob made of references (blobs are not copied into memory). */
export class ZipWriter {
  private parts: BlobPart[] = [];
  private offset = 0;
  private entries: CentralEntry[] = [];
  private stamp = dosTime(new Date());

  private header(name: Uint8Array, method: number, crc: number, csize: number, usize: number): Uint8Array {
    const z64 = csize >= U32 || usize >= U32;
    const extraLen = z64 ? 20 : 0;
    const h = new Uint8Array(30 + name.length + extraLen);
    const v = new DataView(h.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, z64 ? 45 : 20, true);
    v.setUint16(6, 0x0800, true); // UTF-8 names
    v.setUint16(8, method, true);
    v.setUint16(10, this.stamp[0], true);
    v.setUint16(12, this.stamp[1], true);
    v.setUint32(14, crc, true);
    v.setUint32(18, z64 ? U32 : csize, true);
    v.setUint32(22, z64 ? U32 : usize, true);
    v.setUint16(26, name.length, true);
    v.setUint16(28, extraLen, true);
    h.set(name, 30);
    if (z64) {
      const o = 30 + name.length;
      v.setUint16(o, 0x0001, true);
      v.setUint16(o + 2, 16, true);
      v.setBigUint64(o + 4, BigInt(usize), true);
      v.setBigUint64(o + 12, BigInt(csize), true);
    }
    return h;
  }

  private push(nameStr: string, method: number, crc: number, data: Blob | Uint8Array, usize: number): void {
    const name = enc.encode(nameStr);
    const csize = data instanceof Blob ? data.size : data.length;
    const h = this.header(name, method, crc, csize, usize);
    this.entries.push({ name, method, crc, csize, usize, offset: this.offset, time: this.stamp[0], date: this.stamp[1] });
    this.parts.push(h as BlobPart, data as BlobPart);
    this.offset += h.length + csize;
  }

  /** A file stored as is (crc of its bytes must be given). */
  addStored(name: string, data: Blob, crc: number): void {
    this.push(name, 0, crc, data, data.size);
  }

  /** Bytes, deflated. */
  addDeflated(name: string, bytes: Uint8Array): void {
    this.push(name, 8, crc32(bytes), deflateSync(bytes, { level: 6 }), bytes.length);
  }

  get size(): number {
    return this.offset;
  }

  finish(type = "application/zip"): Blob {
    const cd: Uint8Array[] = [];
    let cdSize = 0;
    for (const e of this.entries) {
      const needU = e.usize >= U32;
      const needC = e.csize >= U32;
      const needO = e.offset >= U32;
      const extraLen = needU || needC || needO ? 4 + 8 * (+needU + +needC + +needO) : 0;
      const r = new Uint8Array(46 + e.name.length + extraLen);
      const v = new DataView(r.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 45, true);
      v.setUint16(6, extraLen ? 45 : 20, true);
      v.setUint16(8, 0x0800, true);
      v.setUint16(10, e.method, true);
      v.setUint16(12, e.time, true);
      v.setUint16(14, e.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, needC ? U32 : e.csize, true);
      v.setUint32(24, needU ? U32 : e.usize, true);
      v.setUint16(28, e.name.length, true);
      v.setUint16(30, extraLen, true);
      v.setUint32(42, needO ? U32 : e.offset, true);
      r.set(e.name, 46);
      if (extraLen) {
        let o = 46 + e.name.length;
        v.setUint16(o, 0x0001, true);
        v.setUint16(o + 2, extraLen - 4, true);
        o += 4;
        if (needU) (v.setBigUint64(o, BigInt(e.usize), true), (o += 8));
        if (needC) (v.setBigUint64(o, BigInt(e.csize), true), (o += 8));
        if (needO) v.setBigUint64(o, BigInt(e.offset), true);
      }
      cd.push(r);
      cdSize += r.length;
    }
    const cdOffset = this.offset;
    const n = this.entries.length;
    const z64 = n >= 0xffff || cdOffset >= U32 || cdSize >= U32;
    const tail: Uint8Array[] = [];
    if (z64) {
      const rec = new Uint8Array(56);
      const v = new DataView(rec.buffer);
      v.setUint32(0, 0x06064b50, true);
      v.setBigUint64(4, 44n, true);
      v.setUint16(12, 45, true);
      v.setUint16(14, 45, true);
      v.setUint32(16, 0, true);
      v.setUint32(20, 0, true);
      v.setBigUint64(24, BigInt(n), true);
      v.setBigUint64(32, BigInt(n), true);
      v.setBigUint64(40, BigInt(cdSize), true);
      v.setBigUint64(48, BigInt(cdOffset), true);
      const loc = new Uint8Array(20);
      const lv = new DataView(loc.buffer);
      lv.setUint32(0, 0x07064b50, true);
      lv.setUint32(4, 0, true);
      lv.setBigUint64(8, BigInt(cdOffset + cdSize), true);
      lv.setUint32(16, 1, true);
      tail.push(rec, loc);
    }
    const eocd = new Uint8Array(22);
    const v = new DataView(eocd.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, z64 ? 0xffff : n, true);
    v.setUint16(10, z64 ? 0xffff : n, true);
    v.setUint32(12, z64 ? U32 : cdSize, true);
    v.setUint32(16, z64 ? U32 : cdOffset, true);
    tail.push(eocd);
    return new Blob([...this.parts, ...(cd as BlobPart[]), ...(tail as BlobPart[])], { type });
  }
}

// ============================================================================= ZIP reader (random access on a Blob)

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  csize: number;
  usize: number;
  offset: number; // local header
}

const dec = new TextDecoder();
const readBytes = async (b: Blob, start: number, end: number) => new Uint8Array(await b.slice(start, end).arrayBuffer());

/** The central directory of a zip (ZIP64 aware). Throws on something that is not a zip. */
export async function readZipIndex(file: Blob): Promise<ZipEntry[]> {
  const tailLen = Math.min(file.size, 65557);
  const tail = await readBytes(file, file.size - tailLen, file.size);
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50) {
      e = i;
      break;
    }
  }
  if (e < 0) throw new Error("not a zip file");
  let n = tv.getUint16(e + 10, true);
  let cdSize = tv.getUint32(e + 12, true);
  let cdOffset = tv.getUint32(e + 16, true);
  if (n === 0xffff || cdSize === U32 || cdOffset === U32) {
    const locAt = file.size - tailLen + e - 20;
    const loc = await readBytes(file, locAt, locAt + 20);
    const lv = new DataView(loc.buffer);
    if (lv.getUint32(0, true) === 0x07064b50) {
      const recAt = Number(lv.getBigUint64(8, true));
      const rec = await readBytes(file, recAt, recAt + 56);
      const rv = new DataView(rec.buffer);
      if (rv.getUint32(0, true) !== 0x06064b50) throw new Error("broken ZIP64 record");
      n = Number(rv.getBigUint64(32, true));
      cdSize = Number(rv.getBigUint64(40, true));
      cdOffset = Number(rv.getBigUint64(48, true));
    }
  }
  const cd = await readBytes(file, cdOffset, cdOffset + cdSize);
  const v = new DataView(cd.buffer);
  const out: ZipEntry[] = [];
  let p = 0;
  for (let i = 0; i < n && p + 46 <= cd.length; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("broken zip directory");
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    let csize = v.getUint32(p + 20, true);
    let usize = v.getUint32(p + 24, true);
    const nl = v.getUint16(p + 28, true);
    const xl = v.getUint16(p + 30, true);
    const cl = v.getUint16(p + 32, true);
    let offset = v.getUint32(p + 42, true);
    const nameBytes = cd.subarray(p + 46, p + 46 + nl);
    const name = flags & 0x0800 ? dec.decode(nameBytes) : dec.decode(nameBytes); // cp437 names are rare here
    let x = p + 46 + nl;
    const xEnd = x + xl;
    while (x + 4 <= xEnd) {
      const id = v.getUint16(x, true);
      const len = v.getUint16(x + 2, true);
      if (id === 0x0001) {
        let o = x + 4;
        if (usize === U32) (usize = Number(v.getBigUint64(o, true)), (o += 8));
        if (csize === U32) (csize = Number(v.getBigUint64(o, true)), (o += 8));
        if (offset === U32) offset = Number(v.getBigUint64(o, true));
      }
      x += 4 + len;
    }
    out.push({ name, method, crc, csize, usize, offset });
    p += 46 + nl + xl + cl;
  }
  return out;
}

/** The (uncompressed) contents of an entry. Stored entries are a slice of the file (no copy). */
export async function readZipEntry(file: Blob, e: ZipEntry, type = "", verifyChecksum = true): Promise<Blob> {
  const h = await readBytes(file, e.offset, e.offset + 30);
  const hv = new DataView(h.buffer);
  if (hv.getUint32(0, true) !== 0x04034b50) throw new Error(`broken zip entry ${e.name}`);
  const start = e.offset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
  const raw = file.slice(start, start + e.csize, type);
  if (e.method === 0) {
    if (raw.size !== e.usize || (verifyChecksum && (await crc32Blob(raw)) !== e.crc)) throw new Error(`checksum mismatch in ${e.name}`);
    return raw;
  }
  if (e.method === 8) {
    const bytes = inflateSync(new Uint8Array(await raw.arrayBuffer()));
    if (bytes.length !== e.usize || (verifyChecksum && crc32(bytes) !== e.crc)) throw new Error(`checksum mismatch in ${e.name}`);
    return new Blob([bytes as BlobPart], { type });
  }
  throw new Error(`unsupported compression ${e.method} in ${e.name}`);
}

// ============================================================================= export

let latest: { blob: Blob; created_at: string } | null = null;

async function allBlobKeys(): Promise<string[]> {
  return (await db.raw.getAllKeys("blobs")) as string[];
}

const skipBlob = (k: string) => SKIP_PREFIXES.some((p) => k.startsWith(p)) || /^staging\/[^/]+\/\.parts\//.test(k);

registerJob("backup_export", { lane: "io", title: "Back up the library" }, async (ctx: JobContext) => {
  await db.flush();
  latest = null;
  await blobs.delete(LATEST_KEY);
  const zip = new ZipWriter();
  const tables: Record<string, number> = {};
  const tnames = (Object.keys(KEYS) as TableName[]).filter((t) => !SKIP_TABLES_EXPORT.includes(t));
  for (const t of tnames) {
    const rows = db.all(t);
    tables[t] = rows.length;
    zip.addDeflated(`tables/${t}.json`, enc.encode(JSON.stringify(rows)));
  }
  const keys = (await allBlobKeys()).filter((k) => !skipBlob(k));
  const meta: Record<string, { type: string; size: number }> = {};
  ctx.progress(0, keys.length, `Backing up ${keys.length} files`);
  let done = 0;
  for (const k of keys) {
    await ctx.checkCancelled();
    const b = await blobs.get(k);
    done++;
    if (!b) continue;
    const crc = await crc32Blob(b);
    zip.addStored(`blobs/${k}`, b, crc);
    meta[k] = { type: b.type || "", size: b.size };
    ctx.progress(done, keys.length, `Backing up files: ${done} of ${keys.length}`);
  }
  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    source: "web",
    created_at: now(),
    app_version: (pkg as { version?: string }).version ?? null,
    tables,
    blobs: meta,
  };
  zip.addDeflated("manifest.json", enc.encode(JSON.stringify(manifest)));
  ctx.message("Saving the backup file");
  const blob = zip.finish();
  latest = { blob, created_at: manifest.created_at };
  try {
    await blobs.put(LATEST_KEY, blob);
  } catch (e) {
    console.warn("backup kept in memory only (could not store it)", e);
  }
  const mb = Math.round(blob.size / 1e5) / 10;
  return {
    message: `Backup ready: ${db.count("photos")} photos, ${mb} MB`,
    url: apiPath("/backup/download"),
    size: blob.size,
    files: keys.length,
  };
});

export function backupFileName(createdAt: string): string {
  return `physiquelapse-backup-${createdAt.slice(0, 10)}.zip`;
}

route("GET", "/backup/export", () => jobToDict(enqueue("backup_export", {}, true)));
route("POST", "/backup/export", () => jobToDict(enqueue("backup_export", {}, true)));

async function latestBackup(): Promise<{ blob: Blob; created_at: string } | null> {
  if (latest) return latest;
  const b = await blobs.get(LATEST_KEY);
  if (!b) return null;
  const j = db.where("jobs", (x) => x.type === "backup_export" && x.status === "done").sort((a, b2) => b2.id - a.id)[0];
  latest = { blob: b, created_at: j?.finished_at ?? localIso() };
  return latest;
}

route("GET", "/backup/download", async () => {
  const l = await latestBackup();
  if (!l) throw new HttpError(404, "no backup yet: make one first");
  return new BlobReply(l.blob, "application/zip", { filename: backupFileName(l.created_at) });
});

route("DELETE", "/backup/download", async () => {
  latest = null;
  await blobs.delete(LATEST_KEY);
  return { deleted: true };
});

route("GET", "/backup/info", async () => {
  const l = await latestBackup();
  const est = await storageEstimate();
  return {
    backup: l ? { size: l.blob.size, created_at: l.created_at, url: apiPath("/backup/download"), filename: backupFileName(l.created_at) } : null,
    usage: est.usage,
    quota: est.quota,
    persisted: est.persisted,
    photos: db.count("photos"),
  };
});

// ============================================================================= restore

/** Picked backup files waiting for their job (kept in memory: a File can't go in the job's params). */
const pendingUploads = new Map<string, Blob>();

interface Manifest {
  format: string;
  version: number;
  source?: string;
  created_at?: string;
  tables?: Record<string, number>;
  blobs?: Record<string, { type?: string; size?: number }>;
}

async function readManifest(file: Blob, index: ZipEntry[]): Promise<Manifest> {
  const e = index.find((x) => x.name === "manifest.json");
  if (!e) throw new HttpError(422, "this zip is not a PhysiqueLapse backup (no manifest.json)");
  let m: Manifest;
  try {
    m = JSON.parse(await (await readZipEntry(file, e)).text());
  } catch {
    throw new HttpError(422, "the backup's manifest is unreadable");
  }
  if (m.format !== BACKUP_FORMAT) throw new HttpError(422, "this zip is not a PhysiqueLapse backup");
  if (typeof m.version !== "number" || m.version > BACKUP_VERSION) throw new HttpError(422, `backup version ${m.version} is newer than this app understands; update the app`);
  return m;
}

route("POST", "/backup/import", async (req) => {
  if (req.query.get("confirm") !== "REPLACE") throw new HttpError(422, "restoring replaces the whole library: confirm=REPLACE is required");
  let file: Blob | null = null;
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("multipart/form-data") || req.body instanceof FormData) {
    const f = (await req.formData()).get("file");
    if (f instanceof Blob) file = f;
  } else file = await req.blob();
  if (!file || file.size === 0) throw new HttpError(422, "file: Field required");
  let index: ZipEntry[];
  try {
    index = await readZipIndex(file);
  } catch (e) {
    throw new HttpError(422, `not a backup file: ${(e as Error).message}`);
  }
  await readManifest(file, index);
  const token = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  pendingUploads.set(token, file);
  return jobToDict(enqueue("backup_import", { token, name: (file as File).name ?? "backup.zip", size: file.size }, false));
});

const BLOB_TYPES: [string, string][] = [
  ["mask/", "image/png"],
  ["export/", ""],
];
function guessType(key: string): string {
  for (const [p, t] of BLOB_TYPES) if (key.startsWith(p) && t) return t;
  if (/^(thumb|preview|aligned|abs|face|person_face|fullres|candidate_thumb|example|example_thumb)\//.test(key)) return "image/jpeg";
  return "";
}

registerJob("backup_import", { lane: "io", title: "Restore a backup" }, async (ctx, params) => {
  const file = pendingUploads.get(String(params.token));
  if (!file) throw new Error("the backup file is no longer open (the app was reloaded): pick it again in Settings");
  try {
    ctx.message("Reading the backup");
    const index = await readZipIndex(file);
    const manifest = await readManifest(file, index);
    // read every table before touching anything, so a broken backup changes nothing
    const tables = new Map<TableName, Record<string, unknown>[]>();
    for (const t of Object.keys(KEYS) as TableName[]) {
      if (t === "jobs") continue;
      const e = index.find((x) => x.name === `tables/${t}.json`);
      if (!e) continue;
      const rows = JSON.parse(await (await readZipEntry(file, e)).text());
      if (!Array.isArray(rows)) throw new Error(`tables/${t}.json is not a list`);
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`tables/${t}.json row ${i + 1} is not an object`);
        const key = (row as Record<string, unknown>)[KEYS[t]];
        if (KEYS[t] === "key" ? typeof key !== "string" || !key : typeof key !== "number" || !Number.isSafeInteger(key) || key <= 0) {
          throw new Error(`tables/${t}.json row ${i + 1} has an invalid ${KEYS[t]}`);
        }
      }
      tables.set(t, rows);
    }
    if (!tables.has("photos")) throw new Error("the backup has no photos table");
    const blobEntries = index.filter((e) => e.name.startsWith("blobs/") && !e.name.endsWith("/"));
    for (const e of blobEntries) {
      await ctx.checkCancelled();
      await readZipEntry(file, e);
    }
    await ctx.checkCancelled();

    // replace the library
    ctx.message("Clearing the current library");
    for (const t of Object.keys(KEYS) as TableName[]) if (t !== "jobs") db.clear(t);
    await db.flush();
    {
      const tx = db.raw.transaction("blobs", "readwrite");
      await tx.store.clear();
      await tx.done;
    }
    latest = null;
    let rows = 0;
    for (const [t, list] of tables) {
      for (const r of list) {
        let row = r;
        if (t === "photos") {
          const p = r as Record<string, unknown>;
          row = { ...newPhotoRow({ sha256: String(p.sha256), original_filename: String(p.original_filename), ext: String(p.ext ?? "") }), ...p };
        }
        if (t === "import_sessions" && (row.status === "queued" || row.status === "running")) row = { ...row, status: "failed" };
        db.put(t, row as never);
        rows++;
      }
    }
    await db.flush();

    const total = blobEntries.length;
    ctx.progress(0, total, `Restoring ${total} files`);
    const meta = manifest.blobs ?? {};
    let done = 0;
    let batch: [string, Blob][] = [];
    let batchBytes = 0;
    const flushBatch = async () => {
      if (!batch.length) return;
      const tx = db.raw.transaction("blobs", "readwrite");
      for (const [k, b] of batch) void tx.store.put(b, k);
      await tx.done;
      batch = [];
      batchBytes = 0;
    };
    for (const e of blobEntries) {
      await ctx.checkCancelled();
      const key = e.name.slice("blobs/".length);
      let type = meta[key]?.type || guessType(key);
      if (!type && key.startsWith("original/")) {
        const p = db.get("photos", Number(key.slice(9)));
        type = p?.mime ?? "";
      }
      const b = await readZipEntry(file, e, type, false);
      batch.push([key, b]);
      batchBytes += b.size;
      done++;
      if (batch.length >= 25 || batchBytes > 32e6) await flushBatch();
      ctx.progress(done, total, `Restoring files: ${done} of ${total}`);
    }
    await flushBatch();
    seedLibrary();
    await db.flush();
    const n = db.count("photos");
    return {
      message: `Restored ${n} photos (${rows} records, ${total} files) from a ${manifest.source ?? "web"} backup${manifest.created_at ? ` of ${manifest.created_at.slice(0, 10)}` : ""}`,
      photos: n,
      files: total,
      reload: true,
    };
  } finally {
    pendingUploads.delete(String(params.token));
  }
});
