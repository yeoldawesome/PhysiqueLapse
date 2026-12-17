import { ApiError, IS_WEB, get, post, apiUrl } from "../api/client";
import type { ImportSession, Job } from "../api/types";
import type { ZipEntry, ZipReader } from "../web/services/zipread";

export interface PickedFile {
  file: File;
  path: string; // relative path including folder parts when dropped/picked as a folder
}

const IMAGE_RE = /\.(jpe?g|png|heic|heif|webp|bmp|tiff?|gif|avif)$/i;
const VIDEO_RE = /\.(mp4|mov|m4v|avi|mkv|webm|3gp|mts)$/i;

export function isImageName(name: string) {
  return IMAGE_RE.test(name);
}
export function isVideoName(name: string) {
  return VIDEO_RE.test(name);
}

/** Collect files from a drop event, walking folders via the FileSystem Entry API when available. */
export async function filesFromDrop(dt: DataTransfer): Promise<PickedFile[]> {
  const out: PickedFile[] = [];
  const items = Array.from(dt.items ?? []);
  const entries = items
    .map((it) => (typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) {
    for (const f of Array.from(dt.files)) out.push({ file: f, path: f.name });
    return out;
  }
  for (const e of entries) await walkEntry(e, "", out);
  return out;
}

function walkEntry(entry: FileSystemEntry, prefix: string, out: PickedFile[]): Promise<void> {
  return new Promise((resolve) => {
    if (entry.isFile) {
      (entry as FileSystemFileEntry).file(
        (file) => {
          out.push({ file, path: prefix + file.name });
          resolve();
        },
        () => resolve(),
      );
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const all: FileSystemEntry[] = [];
      const readBatch = () => {
        reader.readEntries(
          async (batch) => {
            if (batch.length === 0) {
              for (const child of all) await walkEntry(child, prefix + entry.name + "/", out);
              resolve();
            } else {
              all.push(...batch);
              readBatch();
            }
          },
          () => resolve(),
        );
      };
      readBatch();
    } else {
      resolve();
    }
  });
}

export function filesFromInput(list: FileList | null): PickedFile[] {
  if (!list) return [];
  return Array.from(list).map((f) => ({
    file: f,
    path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
  }));
}

export interface UploadProgress {
  sent: number;
  total: number;
  bytesSent: number;
  bytesTotal: number;
  phase: "scanning" | "staging" | "committing" | "done" | "error";
  error?: string;
}

interface UploadItem {
  id: string;
  received: number;
  size: number;
  status: "open" | "complete";
  chunk_size: number;
}

const CONCURRENCY = 2; // files in flight at once
const MAX_TRIES = 8; // per chunk, with backoff: rides out a dropped gym Wi-Fi connection
const RESUME_KEY = "pl.upload.session";
const MAX_ARCHIVE_ENTRIES = 50_000;
const MAX_ARCHIVE_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_PHOTO_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_PHOTO_BYTES = 5 * 1024 * 1024 * 1024;
const SAFE_ARCHIVE_PART = /[^\p{L}\p{N}\p{M}_.\- ()[\]&+,'@]+/gu;
const MOBILE_PROFILE =
  typeof navigator !== "undefined" &&
  (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface UploadSource {
  total: number;
  bytesTotal: number;
  concurrency?: number;
  pathAt(index: number): string;
  readFile(index: number): Promise<File>;
  warnings?: string[];
}

function remembered(): number | null {
  try {
    const v = localStorage.getItem(RESUME_KEY);
    return v ? Number(v) : null;
  } catch {
    return null;
  }
}
function remember(id: number | null) {
  try {
    if (id == null) localStorage.removeItem(RESUME_KEY);
    else localStorage.setItem(RESUME_KEY, String(id));
  } catch {
    /* private mode: resuming after a reload just won't work */
  }
}

/** An upload interrupted by a reload or a closed tab: picking the same files again continues it. */
async function openSession(): Promise<number> {
  const prev = remembered();
  if (prev != null) {
    try {
      const st = await get<{ session: ImportSession }>(`/imports/upload-session/${prev}`);
      if (st.session.status === "open") return prev;
    } catch {
      /* gone: start a new one */
    }
  }
  const s = await post<ImportSession>("/imports/upload-session");
  remember(s.id);
  return s.id;
}

async function putChunk(sid: number, item: UploadItem, blob: Blob, signal?: AbortSignal): Promise<UploadItem> {
  if (IS_WEB) {
    // web build: hand the File straight to the in-page router (no network, no copy)
    const { handle } = await import("../web/router");
    const r = await handle("PUT", `/imports/upload-session/${sid}/files/${item.id}?offset=${item.received}`, new Headers({ "Content-Type": blob.type || "application/octet-stream" }), blob);
    const text = typeof r.body === "string" ? r.body : r.body ? await r.body.text() : "";
    const data = text ? JSON.parse(text) : {};
    if (r.status >= 400) throw new ApiError(r.status, String(data.detail ?? r.status));
    return data as UploadItem;
  }
  const res = await fetch(apiUrl(`/imports/upload-session/${sid}/files/${item.id}?offset=${item.received}`), {
    method: "PUT",
    body: blob,
    headers: { "Content-Type": "application/octet-stream" },
    signal,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = (await res.json()).detail ?? detail;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, String(detail));
  }
  return (await res.json()) as UploadItem;
}

/** Upload one file in chunks, resuming from what the server already has. */
async function sendFile(sid: number, p: PickedFile, onBytes: (n: number) => void, signal?: AbortSignal) {
  let item = await post<UploadItem>(`/imports/upload-session/${sid}/files/init`, {
    rel_path: p.path,
    size: p.file.size,
    last_modified: p.file.lastModified || 0,
  });
  onBytes(item.received);
  let tries = 0;
  while (item.status !== "complete") {
    const end = Math.min(item.size, item.received + item.chunk_size);
    try {
      const before = item.received;
      const part = item.received === 0 && end === p.file.size ? p.file : p.file.slice(item.received, end);
      item = await putChunk(sid, item, part, signal);
      onBytes(item.received - before);
      tries = 0;
    } catch (e) {
      if (signal?.aborted) throw e;
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 413 || status === 415 || status === 404 || status === 401) throw e; // won't get better
      if (++tries > MAX_TRIES) throw e;
      await sleep(Math.min(30_000, 500 * 2 ** tries));
      // ask the server how far it got (a chunk may have arrived even though the reply was lost)
      try {
        const before = item.received;
        item = await get<UploadItem>(`/imports/upload-session/${sid}/files/${item.id}`);
        onBytes(item.received - before);
      } catch {
        /* still offline: retry the chunk */
      }
    }
  }
}

async function uploadSource(
  source: UploadSource,
  onProgress: (p: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<{ session: ImportSession; job: Job }> {
  if (source.total === 0) throw new Error("no photos to import");
  const sid = await openSession();
  const { total, bytesTotal } = source;
  let sent = 0;
  let bytesSent = 0;
  const failed: string[] = [];
  const report = (phase: UploadProgress["phase"], error?: string) => onProgress({ sent, total, bytesSent, bytesTotal, phase, error });
  report("staging");
  let next = 0;
  const worker = async () => {
    while (next < total) {
      const index = next++;
      const path = source.pathAt(index);
      try {
        const p = { file: await source.readFile(index), path };
        await sendFile(sid, p, (n) => {
          bytesSent += n;
          report("staging");
        }, signal);
        sent++;
      } catch (e) {
        if (signal?.aborted) throw e;
        failed.push(`${path}: ${(e as Error).message}`);
      }
      report("staging");
    }
  };
  await Promise.all(Array.from({ length: Math.min(source.concurrency ?? CONCURRENCY, total) }, worker));
  if (sent === 0) {
    const msg = failed[0] ?? "nothing uploaded";
    report("error", msg);
    throw new Error(msg);
  }
  report("committing");
  const r = await post<{ session: ImportSession; job: Job }>(`/imports/upload-session/${sid}/commit`);
  remember(null);
  const warnings = [...(source.warnings ?? [])];
  if (failed.length) warnings.push(`${failed.length} file(s) failed: ${failed.slice(0, 3).join("; ")}`);
  report("done", warnings.length ? warnings.join(" ") : undefined);
  return r;
}

/** Upload files in resumable chunks into one upload session, then commit it to an import job. */
export async function uploadFiles(
  picked: PickedFile[],
  onProgress: (p: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<{ session: ImportSession; job: Job }> {
  return uploadSource({
    total: picked.length,
    bytesTotal: picked.reduce((a, p) => a + p.file.size, 0),
    pathAt: (i) => picked[i].path,
    readFile: async (i) => picked[i].file,
  }, onProgress, signal);
}

interface ArchivePhoto {
  reader: ZipReader;
  entry: ZipEntry;
  path: string;
  lastModified: number;
}

export interface PhotoArchivePlan {
  photos: number;
  bytes: number;
  skippedUnsafe: number;
  readFile(index: number): Promise<File>;
  pathAt(index: number): string;
}

const MAX_PART = 120;

function clampPart(part: string, keepExt: boolean): string {
  if (part.length <= MAX_PART) return part;
  const dot = keepExt ? part.lastIndexOf(".") : -1;
  const ext = dot > 0 && part.length - dot <= 10 ? part.slice(dot) : "";
  return part.slice(0, MAX_PART - ext.length) + ext;
}

/**
 * Where a ZIP entry is staged: `<archive name>/<entry path>`, cleaned up rather than refused
 * (leading "/" or a drive letter, "." and ".." segments, odd characters, very long names: phone
 * and Windows zip tools produce all of these). null only for macOS metadata (__MACOSX/, "._x")
 * and hidden files, which are not photos.
 */
export function archivePhotoPath(archiveName: string, entryName: string): string | null {
  const normalized = entryName.replace(/\\/g, "/").replace(/^[a-z]:/i, "");
  const parts = normalized.split("/").filter((part) => part && part !== "." && part !== "..");
  if (!parts.length) return null;
  if (parts.some((part) => part.toLowerCase() === "__macosx") || parts[parts.length - 1].startsWith(".")) return null;
  const archiveBase = archiveName.replace(/\\/g, "/").split("/").pop()?.replace(/\.zip$/i, "") || "archive";
  const safeParts = [archiveBase, ...parts].map((part, i, all) => {
    const cleaned = part.replace(SAFE_ARCHIVE_PART, "_").replace(/^\.+/, "_") || "_";
    return clampPart(cleaned, i === all.length - 1);
  });
  // very deep folders: keep the archive name and the innermost folders
  while (safeParts.length > 2 && safeParts.join("/").length > 1024) safeParts.splice(1, 1);
  return safeParts.join("/");
}

/** List supported images without inflating them; each image is decoded from the archive only when requested. */
export async function inspectPhotoArchives(archives: readonly File[]): Promise<PhotoArchivePlan> {
  if (!archives.length) throw new Error("choose at least one ZIP file");
  const { dosTimeMs, ZipReader } = await import("../web/services/zipread");
  const entries: ArchivePhoto[] = [];
  const skippedUnsafe = 0;
  const usedPaths = new Set<string>();
  let totalBytes = 0;

  for (const archive of archives) {
    let zipEntries: ZipEntry[];
    let reader: ZipReader;
    try {
      reader = new ZipReader(archive);
      zipEntries = await reader.entries(MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_DIRECTORY_BYTES);
    } catch (e) {
      throw new Error(`${archive.name}: ${(e as Error).message}`);
    }

    for (const entry of zipEntries) {
      if (entry.isDir || !isImageName(entry.name)) continue;
      let path = archivePhotoPath(archive.name, entry.name);
      if (!path) continue; // macOS metadata / hidden file, not a photo
      // two entries that clean up to the same path keep both photos
      if (usedPaths.has(path.toLowerCase())) {
        const dot = path.lastIndexOf(".");
        let n = 2;
        while (usedPaths.has(`${path.slice(0, dot)} (${n})${path.slice(dot)}`.toLowerCase())) n++;
        path = `${path.slice(0, dot)} (${n})${path.slice(dot)}`;
      }
      usedPaths.add(path.toLowerCase());
      if (!Number.isSafeInteger(entry.size) || entry.size <= 0) throw new Error(`${path}: invalid uncompressed size`);
      if (!Number.isSafeInteger(entry.compressedSize) || entry.compressedSize <= 0 || entry.compressedSize > MAX_ARCHIVE_PHOTO_BYTES) {
        throw new Error(`${path}: invalid or oversized compressed entry`);
      }
      if (entry.size > MAX_ARCHIVE_PHOTO_BYTES) {
        throw new Error(`${path}: image exceeds the ${Math.round(MAX_ARCHIVE_PHOTO_BYTES / 1024 / 1024)} MB per-file ZIP limit`);
      }
      if (entry.method !== 0 && entry.method !== 8) throw new Error(`${path}: unsupported ZIP compression method ${entry.method}`);
      if (entry.method === 0 && entry.compressedSize !== entry.size) throw new Error(`${path}: stored ZIP entry has inconsistent sizes`);
      totalBytes += entry.size;
      if (totalBytes > MAX_ARCHIVE_TOTAL_PHOTO_BYTES) {
        throw new Error(`ZIP selection expands beyond the ${Math.round(MAX_ARCHIVE_TOTAL_PHOTO_BYTES / 1024 / 1024 / 1024)} GB photo limit; split it into smaller archives`);
      }
      entries.push({ reader, entry, path, lastModified: dosTimeMs(entry) });
      if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error(`ZIP selection contains more than ${MAX_ARCHIVE_ENTRIES} photos`);
    }
  }

  if (!entries.length) throw new Error("No supported photos were found in the selected ZIP files");
  return {
    photos: entries.length,
    bytes: totalBytes,
    skippedUnsafe,
    pathAt: (index) => entries[index].path,
    readFile: async (index) => {
      const photo = entries[index];
      const data = await photo.reader.read(photo.entry, MAX_ARCHIVE_PHOTO_BYTES);
      return new File([data as BlobPart], photo.path.split("/").pop()!, { lastModified: photo.lastModified });
    },
  };
}

/** Import images from generic photo ZIPs without holding the expanded archive in memory. */
export async function uploadPhotoArchives(
  archives: readonly File[],
  onProgress: (p: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<{ session: ImportSession; job: Job; photos: number }> {
  onProgress({
    sent: 0,
    total: archives.length,
    bytesSent: 0,
    bytesTotal: archives.reduce((sum, archive) => sum + archive.size, 0),
    phase: "scanning",
  });
  const plan = await inspectPhotoArchives(archives);
  const warnings = plan.skippedUnsafe ? [`Skipped ${plan.skippedUnsafe} image path(s) that were not safe to import.`] : [];
  const result = await uploadSource({
    total: plan.photos,
    bytesTotal: plan.bytes,
    concurrency: MOBILE_PROFILE ? 1 : CONCURRENCY,
    pathAt: plan.pathAt,
    readFile: plan.readFile,
    warnings,
  }, onProgress, signal);
  return { ...result, photos: plan.photos };
}
