/**
 * The web build's database: the same tables as backend/app/models.py, field names unchanged
 * (snake_case), kept in memory and written through to IndexedDB.
 *
 * Every table is loaded into memory at startup (a few thousand photos is a few MB), so the
 * ported backend code queries with plain array filters, synchronously. Writes update memory at
 * once and are batched into one IndexedDB transaction per tick; `await db.flush()` waits for
 * them. Pixels (originals, thumbnails, aligned frames, masks, exports, ...) live in the `blobs`
 * store, read on demand, never held in memory.
 */
import { openDB, type IDBPDatabase } from "idb";
import { timed } from "./perf";

// ----------------------------------------------------------------------------- row types

/** Naive local datetime "YYYY-MM-DDTHH:MM:SS" (like the desktop app), or a date "YYYY-MM-DD". */
export type IsoLocal = string;

export interface PoseCategoryRow {
  id: number;
  name: string;
  sort_order: number;
  reference_photo_id: number | null;
  anchor_mode: string; // auto|face|ears
  scale_basis: string; // torso|nose_hip|head
  rotation_basis: string; // torso|eyes|shoulders|none
  align_method: string | null; // joints|body|head
  normalize_facing: boolean;
  framing_zoom: number;
  framing_dx: number;
  framing_dy: number;
  rule_key: string | null;
  created_at: IsoLocal;
}

export interface PhotoRow {
  id: number;
  sha256: string;
  phash: string | null;
  original_filename: string;
  ext: string;
  mime: string; // web only: the original's content type
  source: string; // upload|folder|snapchat
  source_ref: string | null;
  width: number;
  height: number;
  exif_orientation: number;
  taken_at: IsoLocal | null;
  taken_at_source: string;
  taken_at_confidence: string;
  file_mtime_ms: number | null; // web only: File.lastModified at import (for "re-derive date from file time")
  flip_horizontal: boolean;
  flip_source: string;
  pose_category_id: number | null;
  pose_confidence: number | null;
  pose_source: string;
  pose_needs_review: boolean;
  landmarks_status: string; // pending|ok|none|failed
  landmarks_quality: number | null;
  excluded: boolean;
  abs_visible: boolean | null;
  abs_score: number | null;
  abs_source: string;
  abs_version: number | null;
  sleeves: boolean | null;
  sleeves_score: number | null;
  sleeves_source: string;
  sleeves_version: number | null;
  face_visible: boolean | null;
  face_score: number | null;
  face_source: string;
  face_version: number | null;
  person_label: string | null;
  person_status: string | null;
  person_score: number | null;
  notes: string | null;
  created_at: IsoLocal;
  updated_at: IsoLocal;
}

export interface LandmarkPointRow {
  name: string;
  x_px: number;
  y_px: number;
  z: number;
  visibility: number;
  presence: number;
}

/** Raw landmark cache, un-flipped, in original (EXIF-upright) pixels. Same JSON as derived/landmarks/{id}.json. */
export interface LandmarksRow {
  photo_id: number;
  model: string;
  image_w: number;
  image_h: number;
  detected: boolean;
  num_people: number;
  points: LandmarkPointRow[];
}

export interface PoseFeaturesRow {
  photo_id: number;
  vector: number[];
  version: number;
  computed_at: IsoLocal;
}

export interface PoseLabelRow {
  id: number;
  photo_id: number;
  pose_category_id: number;
  vector: number[];
  created_at: IsoLocal;
}

export interface PersonFaceRow {
  photo_id: number;
  n_faces: number;
  feature: number[];
  det_score: number | null;
  face_px: number | null;
  version: number;
  computed_at: IsoLocal;
}

export interface PoseExampleRow {
  id: number;
  pose_category_id: number;
  original_filename: string;
  vector: number[];
  feature_version: number;
  created_at: IsoLocal;
}

export interface AlignmentRow {
  photo_id: number;
  reference_photo_id: number | null;
  pose_category_id: number | null;
  canvas_w: number;
  canvas_h: number;
  scale: number;
  rotation_deg: number;
  tx: number;
  ty: number;
  method: string; // auto|manual
  scale_basis_used: string;
  flags: Record<string, unknown>;
  residual_px: number | null;
  joint_residual_px: number | null;
  has_output: boolean; // web: the aligned frame is in blobs as aligned/{photo_id}
  stale: boolean;
  computed_at: IsoLocal;
}

export interface PhotoMeasurementRow {
  photo_id: number;
  version: number;
  torso_px: number | null;
  data: Record<string, unknown>;
  computed_at: IsoLocal;
}

export interface MetricRow {
  id: number;
  name: string;
  unit: string;
  is_builtin: boolean;
  sort_order: number;
  decimals: number;
  kind: string;
}

export interface MetricEntryRow {
  id: number;
  metric_id: number;
  date: string; // YYYY-MM-DD
  value: number;
  note: string | null;
}

export interface JobRow {
  id: number;
  type: string;
  lane: string;
  status: string; // queued|running|done|failed|cancelled
  done: number;
  total: number;
  message: string;
  params: Record<string, unknown>;
  result: Record<string, unknown>;
  error: string | null;
  created_at: IsoLocal;
  started_at: IsoLocal | null;
  finished_at: IsoLocal | null;
}

export interface ImportSessionRow {
  id: number;
  kind: string; // snapchat|folder|upload
  root_path: string | null;
  status: string;
  counts: Record<string, number>;
  options: Record<string, unknown>;
  job_id: number | null;
  created_at: IsoLocal;
  finished_at: IsoLocal | null;
}

export interface ImportCandidateRow {
  id: number;
  session_id: number | null;
  file_path: string; // web: blob key of the staged file ("staging/..."), or "" once gone
  file_name: string;
  sha256: string;
  phash: string | null;
  source_date: IsoLocal | null;
  date_source: string;
  media_type: string;
  clip_score: number | null;
  pose_score: number | null;
  score: number | null;
  decision: string;
  decided_by: string;
  prev_decision: string | null;
  photo_id: number | null;
  duplicate_of_photo_id: number | null;
  error: string | null;
  created_at: IsoLocal;
  decided_at: IsoLocal | null;
}

export interface ExportRow {
  id: number;
  pose_category_id: number | null;
  format: string;
  path: string | null; // blob key, e.g. "export/3"
  params: Record<string, unknown>;
  frames: number;
  size_bytes: number;
  status: string;
  job_id: number | null;
  created_at: IsoLocal;
}

export interface SettingRow {
  key: string;
  value: { v: unknown };
}

/** Generic key/value for web-only bookkeeping (upload sessions, zip handles, ...). */
export interface KvRow {
  key: string;
  value: unknown;
}

export interface Tables {
  photos: PhotoRow;
  categories: PoseCategoryRow;
  landmarks: LandmarksRow;
  features: PoseFeaturesRow;
  labels: PoseLabelRow;
  person_faces: PersonFaceRow;
  examples: PoseExampleRow;
  alignments: AlignmentRow;
  measurements: PhotoMeasurementRow;
  metrics: MetricRow;
  metric_entries: MetricEntryRow;
  jobs: JobRow;
  import_sessions: ImportSessionRow;
  candidates: ImportCandidateRow;
  exports: ExportRow;
  settings: SettingRow;
  kv: KvRow;
}
export type TableName = keyof Tables;

/** Primary key field of each table. Tables keyed by "id" get auto-increment ids. */
export const KEYS: { [K in TableName]: keyof Tables[K] & string } = {
  photos: "id",
  categories: "id",
  landmarks: "photo_id",
  features: "photo_id",
  labels: "id",
  person_faces: "photo_id",
  examples: "id",
  alignments: "photo_id",
  measurements: "photo_id",
  metrics: "id",
  metric_entries: "id",
  jobs: "id",
  import_sessions: "id",
  candidates: "id",
  exports: "id",
  settings: "key",
  kv: "key",
};

const TABLES = Object.keys(KEYS) as TableName[];
const DB_NAME = "physiquelapse";
const DB_VERSION = 1;
type Key = number | string;

// ----------------------------------------------------------------------------- database

class Database {
  private idb: IDBPDatabase | null = null;
  private mem = new Map<TableName, Map<Key, unknown>>();
  private nextId = new Map<TableName, number>();
  private pending = new Map<TableName, Map<Key, unknown | typeof DELETE>>();
  private flushing: Promise<void> | null = null;
  private scheduled = false;

  async open(): Promise<void> {
    if (this.idb) return;
    this.idb = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        for (const t of TABLES) if (!db.objectStoreNames.contains(t)) db.createObjectStore(t, { keyPath: KEYS[t] });
        if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs");
      },
    });
    const tx = this.idb.transaction(TABLES, "readonly");
    await Promise.all(
      TABLES.map(async (t) => {
        const rows = (await tx.objectStore(t).getAll()) as Record<string, unknown>[];
        const m = new Map<Key, unknown>();
        let max = 0;
        for (const r of rows) {
          const k = r[KEYS[t]] as Key;
          m.set(k, r);
          if (typeof k === "number" && k > max) max = k;
        }
        this.mem.set(t, m);
        this.nextId.set(t, max + 1);
      }),
    );
    await tx.done;
  }

  get raw(): IDBPDatabase {
    if (!this.idb) throw new Error("database not open");
    return this.idb;
  }

  private table<T extends TableName>(t: T): Map<Key, Tables[T]> {
    const m = this.mem.get(t);
    if (!m) throw new Error(`database not open (table ${t})`);
    return m as Map<Key, Tables[T]>;
  }

  /** Every row (insertion order). The array is a copy; the rows are live objects: mutate then put(). */
  all<T extends TableName>(t: T): Tables[T][] {
    return [...this.table(t).values()];
  }

  where<T extends TableName>(t: T, pred: (r: Tables[T]) => boolean): Tables[T][] {
    const out: Tables[T][] = [];
    for (const r of this.table(t).values()) if (pred(r)) out.push(r);
    return out;
  }

  first<T extends TableName>(t: T, pred: (r: Tables[T]) => boolean): Tables[T] | undefined {
    for (const r of this.table(t).values()) if (pred(r)) return r;
    return undefined;
  }

  count<T extends TableName>(t: T, pred?: (r: Tables[T]) => boolean): number {
    if (!pred) return this.table(t).size;
    let n = 0;
    for (const r of this.table(t).values()) if (pred(r)) n++;
    return n;
  }

  get<T extends TableName>(t: T, key: Key | null | undefined): Tables[T] | undefined {
    if (key === null || key === undefined) return undefined;
    return this.table(t).get(key);
  }

  /** Insert or update. A row of an "id" table without an id gets the next one (returned). */
  put<T extends TableName>(t: T, row: Tables[T]): Tables[T] {
    const kf = KEYS[t];
    const r = row as unknown as Record<string, unknown>;
    if (kf === "id" && (r.id === undefined || r.id === null || r.id === 0)) {
      const id = this.nextId.get(t) ?? 1;
      r.id = id;
      this.nextId.set(t, id + 1);
    } else if (kf === "id" && typeof r.id === "number" && r.id >= (this.nextId.get(t) ?? 1)) {
      this.nextId.set(t, r.id + 1);
    }
    const k = r[kf] as Key;
    this.table(t).set(k, row);
    this.queue(t, k, row);
    return row;
  }

  /** Insert a new row built from defaults; returns it with its id. */
  insert<T extends TableName>(t: T, row: Omit<Tables[T], "id"> & { id?: number }): Tables[T] {
    return this.put(t, row as Tables[T]);
  }

  delete<T extends TableName>(t: T, key: Key): void {
    if (this.table(t).delete(key)) this.queue(t, key, DELETE);
  }

  deleteWhere<T extends TableName>(t: T, pred: (r: Tables[T]) => boolean): number {
    const kf = KEYS[t];
    let n = 0;
    for (const r of this.where(t, pred)) {
      this.delete(t, (r as unknown as Record<string, unknown>)[kf] as Key);
      n++;
    }
    return n;
  }

  /** Remove every row of a table (memory and disk). */
  clear(t: TableName): void {
    for (const k of [...this.table(t).keys()]) this.delete(t, k);
  }

  private queue(t: TableName, k: Key, v: unknown): void {
    let m = this.pending.get(t);
    if (!m) this.pending.set(t, (m = new Map()));
    m.set(k, v);
    if (!this.scheduled) {
      this.scheduled = true;
      setTimeout(() => {
        void this.flush().catch((error) => console.error("IndexedDB flush failed", error));
      }, 0);
    }
  }

  /** Write every pending change to IndexedDB. Safe to call any time. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
    this.scheduled = false;
    if (!this.pending.size) return;
    const batch = this.pending;
    this.pending = new Map();
    const stores = [...batch.keys()];
    this.flushing = (async () => {
      const tx = this.raw.transaction(stores, "readwrite");
      for (const [t, m] of batch) {
        const st = tx.objectStore(t);
        for (const [k, v] of m) {
          if (v === DELETE) void st.delete(k);
          else void st.put(structuredCloneSafe(v));
        }
      }
      await tx.done;
    })();
    try {
      await this.flushing;
    } catch (error) {
      for (const [t, m] of batch) {
        let pending = this.pending.get(t);
        if (!pending) this.pending.set(t, (pending = new Map()));
        for (const [k, v] of m) if (!pending.has(k)) pending.set(k, v);
      }
      this.scheduled = false;
      throw error;
    } finally {
      this.flushing = null;
    }
    if (this.pending.size) await this.flush();
  }
}

const DELETE = Symbol("delete");

/** IndexedDB clones on put; strip anything that can't be cloned (functions, undefined in arrays is fine). */
function structuredCloneSafe(v: unknown): unknown {
  return v;
}

export const db = new Database();

// ----------------------------------------------------------------------------- blobs

/**
 * Binary files by key. Key scheme (one place, so the API routes and jobs agree):
 *   original/{photo_id}     the imported file, byte-identical
 *   thumb/{photo_id}        JPEG, long side 400
 *   preview/{photo_id}      JPEG, long side 1600
 *   aligned/{photo_id}      JPEG on the alignment canvas
 *   mask/{photo_id}         PNG body-outline mask (MediaPipe segmentation)
 *   abs/{photo_id}          JPEG abs close-up
 *   face/{photo_id}         JPEG face close-up
 *   person_face/{photo_id}  JPEG 112x112 aligned face crop (filter people)
 *   fullres/{photo_id}      JPEG copy of a HEIC original
 *   example/{example_id}, example_thumb/{example_id}
 *   candidate_thumb/{candidate_id}
 *   staging/{session_id}/{name}   files waiting to be imported (uploads, unzipped Snapchat photos)
 *   export/{export_id}      finished MP4 / GIF
 */
/**
 * Files the user picked, kept as File handles in memory instead of being copied into IndexedDB
 * (see putLazy). They read and delete like stored blobs; persist() / persistAll() copy them into
 * the store when they have to outlive the page (near-duplicates kept for "keep anyway", a tab
 * that goes to the background).
 */
const lazy = new Map<string, Blob>();
const inRange = (k: string, prefix: string) => k.startsWith(prefix);

export const blobs = {
  async get(key: string): Promise<Blob | undefined> {
    const l = lazy.get(key);
    if (l) return l;
    return (await timed("idb.get", () => db.raw.get("blobs", key))) as Blob | undefined;
  },
  async put(key: string, blob: Blob): Promise<void> {
    lazy.delete(key);
    await timed("idb.put", () => db.raw.put("blobs", blob, key));
  },
  /**
   * Remember a picked file by handle only: no copy into IndexedDB (~1 ms to write and ~1 ms to read
   * back per photo on desktop, much more on iPhone). Lost when the page is reloaded, unless
   * persist() ran first (the page hiding or the file being kept for later does that).
   */
  putLazy(key: string, blob: Blob): void {
    lazy.set(key, blob);
  },
  /** Copy a lazily held file into IndexedDB (no-op when it is already stored). */
  async persist(key: string): Promise<void> {
    const l = lazy.get(key);
    if (!l) return;
    await timed("idb.put", () => db.raw.put("blobs", l, key));
    lazy.delete(key);
  },
  async persistAll(): Promise<void> {
    if (!lazy.size) return;
    const entries = [...lazy.entries()];
    const tx = db.raw.transaction("blobs", "readwrite");
    for (const [key, blob] of entries) void tx.store.put(blob, key);
    await tx.done;
    for (const [key, blob] of entries) if (lazy.get(key) === blob) lazy.delete(key);
  },
  get lazyCount(): number {
    return lazy.size;
  },
  async putMany(entries: [string, Blob][]): Promise<void> {
    if (!entries.length) return;
    for (const [key] of entries) lazy.delete(key);
    const tx = db.raw.transaction("blobs", "readwrite");
    for (const [key, blob] of entries) void tx.store.put(blob, key);
    await timed("idb.putMany", () => tx.done);
  },
  async has(key: string): Promise<boolean> {
    return lazy.has(key) || (await db.raw.getKey("blobs", key)) !== undefined;
  },
  async delete(key: string): Promise<void> {
    if (lazy.delete(key)) return;
    await db.raw.delete("blobs", key);
  },
  async deleteMany(keys: string[]): Promise<void> {
    const stored = keys.filter((k) => !lazy.delete(k));
    if (!stored.length) return;
    const tx = db.raw.transaction("blobs", "readwrite");
    for (const k of stored) void tx.store.delete(k);
    await tx.done;
  },
  /** Every key starting with `prefix` (e.g. "staging/3/"). */
  async keys(prefix: string): Promise<string[]> {
    const range = IDBKeyRange.bound(prefix, prefix + "￿");
    const stored = (await db.raw.getAllKeys("blobs", range)) as string[];
    if (!lazy.size) return stored;
    const out = new Set(stored);
    for (const k of lazy.keys()) if (inRange(k, prefix)) out.add(k);
    return [...out].sort();
  },
  async sizes(prefix: string): Promise<Map<string, number>> {
    const range = IDBKeyRange.bound(prefix, prefix + "￿");
    const tx = db.raw.transaction("blobs", "readonly");
    const [keys, values] = await Promise.all([tx.store.getAllKeys(range), tx.store.getAll(range)]);
    await tx.done;
    const out = new Map((keys as string[]).map((key, i) => [key, (values[i] as Blob).size]));
    for (const [k, b] of lazy) if (inRange(k, prefix)) out.set(k, b.size);
    return out;
  },
  async deletePrefix(prefix: string): Promise<number> {
    let n = 0;
    for (const k of [...lazy.keys()]) if (inRange(k, prefix) && lazy.delete(k)) n++;
    const range = IDBKeyRange.bound(prefix, prefix + "￿");
    const tx = db.raw.transaction("blobs", "readwrite");
    n += await tx.store.count(range);
    await tx.store.delete(range);
    await tx.done;
    return n;
  },
  /** Total bytes stored (walks every blob; for Settings → system info). */
  async totalBytes(): Promise<number> {
    let n = 0;
    let cur = await db.raw.transaction("blobs").store.openCursor();
    while (cur) {
      const v = cur.value as Blob;
      n += v?.size ?? 0;
      cur = await cur.continue();
    }
    return n;
  },
};

// A tab that goes to the background (iOS may then freeze or discard it) first saves the picked files it only holds by handle.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && lazy.size) void blobs.persistAll().catch(() => undefined);
  });
}

// ----------------------------------------------------------------------------- time helpers

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Naive local "YYYY-MM-DDTHH:MM:SS" for a Date (default: now). */
export function localIso(d: Date = new Date()): IsoLocal {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const now = (): IsoLocal => localIso();

/** "YYYY-MM-DD" part of a local ISO datetime. */
export const isoDate = (s: IsoLocal): string => s.slice(0, 10);

/** Parse a naive local ISO string as a local Date. */
export function parseLocal(s: IsoLocal): Date {
  const [d, t = "00:00:00"] = s.split("T");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi, se] = t.split(":").map(Number);
  return new Date(y, mo - 1, da, h || 0, mi || 0, Math.floor(se || 0));
}

/** Whole days from date a to date b ("YYYY-MM-DD..." strings), b - a. */
export function daysBetween(a: string, b: string): number {
  const da = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const dbb = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.round((dbb - da) / 86_400_000);
}
