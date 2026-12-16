/**
 * When a photo was taken (port of backend/app/services/dates.py).
 *
 * Priority: EXIF DateTimeOriginal -> EXIF DateTimeDigitized -> Snapchat metadata ->
 * filename patterns -> file modification time -> nothing. Each result carries its source and a
 * confidence so the UI can badge low-confidence dates. Datetimes are naive local
 * "YYYY-MM-DDTHH:MM:SS" strings, like the desktop app.
 */
import { localIso, type IsoLocal } from "../db";

export const MIN_YEAR = 2000;
export const MAX_YEAR = 2035;

export interface DateResult {
  taken_at: IsoLocal | null;
  source: string; // exif|snapchat_metadata|filename|file_mtime|manual|none
  confidence: string; // high|medium|low
}

export const noDate = (): DateResult => ({ taken_at: null, source: "none", confidence: "low" });

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** A real calendar datetime within MIN_YEAR..MAX_YEAR, as a naive ISO string, else null. */
export function validDate(y: number, mo: number, d: number, hh = 0, mi = 0, ss = 0): IsoLocal | null {
  if (!(y >= MIN_YEAR && y <= MAX_YEAR)) return null;
  if (mo < 1 || mo > 12 || d < 1 || hh < 0 || hh > 23 || mi < 0 || mi > 59 || ss < 0 || ss > 59) return null;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d > dim) return null;
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}T${pad(hh)}:${pad(mi)}:${pad(ss)}`;
}

// ----------------------------------------------------------------------------- EXIF

const EXIF_DT = /^\s*(\d{4})[:\-/.](\d{2})[:\-/.](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/;

/** EXIF stores 'YYYY:MM:DD HH:MM:SS'. Some cameras write zeros or garbage. */
export function parseExifDatetime(value: unknown): IsoLocal | null {
  if (!value || typeof value !== "string") return null;
  const m = EXIF_DT.exec(value);
  if (!m) return null;
  const [y, mo, d, hh, mi, ss] = m.slice(1).map((g) => (g === undefined ? 0 : parseInt(g, 10)));
  if (mo === 0 || d === 0) return null;
  if (hh > 23 || mi > 59 || ss > 60) return null;
  return validDate(y, mo, d, hh, mi, Math.min(ss, 59));
}

export interface ExifInfo {
  Orientation?: number;
  DateTime?: string;
  DateTimeOriginal?: string;
  DateTimeDigitized?: string;
}

export function dateFromExif(exif: ExifInfo | null | undefined): IsoLocal | null {
  if (!exif) return null;
  for (const key of ["DateTimeOriginal", "DateTimeDigitized"] as const) {
    const dt = parseExifDatetime(exif[key]);
    if (dt) return dt;
  }
  return null;
}

/**
 * The few EXIF fields the app uses (images.read_exif), from the file's bytes. Never throws:
 * a file without EXIF (or one exifr can't read) gives {}.
 */
export async function readExif(data: ArrayBuffer | Uint8Array | Blob): Promise<ExifInfo> {
  try {
    const exifr = (await import("exifr")).default;
    const input = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
    const raw = (await exifr.parse(input, {
      tiff: true,
      exif: true,
      gps: false,
      interop: false,
      ifd1: false,
      xmp: false,
      icc: false,
      iptc: false,
      jfif: false,
      ihdr: false,
      makerNote: false,
      userComment: false,
      translateKeys: true,
      translateValues: false,
      reviveValues: false,
      mergeOutput: true,
    })) as Record<string, unknown> | undefined;
    if (!raw) return {};
    const out: ExifInfo = {};
    if (typeof raw.Orientation === "number") out.Orientation = raw.Orientation;
    const str = (v: unknown) => (typeof v === "string" ? v : v instanceof Uint8Array ? new TextDecoder("ascii").decode(v) : undefined);
    const dt = str(raw.ModifyDate);
    if (dt) out.DateTime = dt;
    const dto = str(raw.DateTimeOriginal);
    if (dto) out.DateTimeOriginal = dto;
    const dtd = str(raw.CreateDate); // tag 0x9004 DateTimeDigitized
    if (dtd) out.DateTimeDigitized = dtd;
    return out;
  } catch {
    return {};
  }
}

// ----------------------------------------------------------------------------- filenames

// Order matters: more specific first. Every pattern yields y, mo, d and optional hh, mi, ss.
const FILENAME_PATTERNS: RegExp[] = [
  // 2024-03-15 09.30.00 / 2024-03-15_09-30-00 / 2024-03-15T093000 / 2024-03-15 (Snapchat prefix)
  /(?<!\d)(?<y>20[0-3]\d)[-_.](?<mo>\d{2})[-_.](?<d>\d{2})(?:[ _T-](?<hh>\d{2})[.:\-_]?(?<mi>\d{2})[.:\-_]?(?<ss>\d{2})?)?(?!\d)/g,
  // 20240315_093000 / 20240315-093000 / 20240315 / IMG_20240315 / PXL_20240315_093000123 / Screenshot_20240315-093000
  /(?<!\d)(?<y>20[0-3]\d)(?<mo>\d{2})(?<d>\d{2})(?:[_\-T ](?<hh>\d{2})(?<mi>\d{2})(?<ss>\d{2})\d{0,3})?(?!\d)/g,
];
// unix epoch in milliseconds or seconds (some apps name files this way)
const EPOCH = /(?<!\d)(?<ms>1[0-9]{12})(?!\d)|(?<!\d)(?<s>1[0-9]{9})(?!\d)/;

export function dateFromFilename(name: string): IsoLocal | null {
  const stem = name.split("/").pop()!.split("\\").pop()!;
  for (const pat of FILENAME_PATTERNS) {
    for (const m of stem.matchAll(pat)) {
      const g = m.groups!;
      const y = +g.y;
      const mo = +g.mo;
      const d = +g.d;
      let hh = g.hh ? +g.hh : 0;
      let mi = g.mi ? +g.mi : 0;
      let ss = g.ss ? +g.ss : 0;
      if (g.hh && (hh > 23 || mi > 59 || ss > 59)) hh = mi = ss = 0;
      const dt = validDate(y, mo, d, hh, mi, ss);
      if (dt) return dt;
    }
  }
  const m = EPOCH.exec(stem);
  if (m) {
    const g = m.groups!;
    const ms = g.ms ? +g.ms : +g.s * 1000;
    const dt = new Date(ms);
    if (isNaN(dt.getTime())) return null;
    if (dt.getFullYear() >= MIN_YEAR && dt.getFullYear() <= MAX_YEAR) return localIso(dt);
  }
  return null;
}

// ----------------------------------------------------------------------------- misc

/** File modification time (milliseconds since the epoch, like File.lastModified). */
export function dateFromMtime(mtimeMs: number | null | undefined): IsoLocal | null {
  if (mtimeMs === null || mtimeMs === undefined || !isFinite(mtimeMs) || mtimeMs <= 0) return null;
  const dt = new Date(mtimeMs);
  if (isNaN(dt.getTime())) return null;
  return dt.getFullYear() >= MIN_YEAR && dt.getFullYear() <= MAX_YEAR ? localIso(dt) : null;
}

/**
 * A UTC datetime ("YYYY-MM-DD HH:MM:SS", optional "UTC"/"Z") as a naive local datetime in
 * `tzName` (an IANA name, or "local" = this device).
 */
export function utcToLocal(utc: string | Date, tzName = "local"): IsoLocal | null {
  let d: Date;
  if (utc instanceof Date) d = utc;
  else {
    const m = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(utc);
    if (!m) return null;
    d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)));
  }
  if (isNaN(d.getTime())) return null;
  if (tzName && tzName !== "local") {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tzName,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).formatToParts(d);
      const get = (t: string) => +(parts.find((p) => p.type === t)?.value ?? 0);
      return `${pad(get("year"), 4)}-${pad(get("month"))}-${pad(get("day"))}T${pad(get("hour") % 24)}:${pad(get("minute"))}:${pad(get("second"))}`;
    } catch {
      /* unknown zone: fall back to local */
    }
  }
  return localIso(d);
}

export function resolveDate(opts: {
  exif?: ExifInfo | null;
  snapchatDate?: IsoLocal | null;
  snapchatConfidence?: string;
  filename?: string | null;
  mtimeMs?: number | null;
}): DateResult {
  let dt = dateFromExif(opts.exif);
  if (dt) return { taken_at: dt, source: "exif", confidence: "high" };
  if (opts.snapchatDate) {
    return { taken_at: opts.snapchatDate.slice(0, 19).replace(" ", "T"), source: "snapchat_metadata", confidence: opts.snapchatConfidence ?? "high" };
  }
  if (opts.filename) {
    dt = dateFromFilename(opts.filename);
    if (dt) return { taken_at: dt, source: "filename", confidence: "medium" };
  }
  dt = dateFromMtime(opts.mtimeMs);
  if (dt) return { taken_at: dt, source: "file_mtime", confidence: "low" };
  return noDate();
}

// ----------------------------------------------------------------------------- naive datetime arithmetic

/**
 * Parse a datetime sent by the UI / API (ISO, with or without seconds, "T" or space; a timezone
 * suffix is dropped like the desktop's replace(tzinfo=None)). Returns "YYYY-MM-DDTHH:MM:SS" or null.
 */
export function parseIsoInput(raw: unknown): IsoLocal | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\s*$/.exec(raw);
  if (!m) return null;
  const [y, mo, d, hh, mi, ss] = m.slice(1).map((g) => (g === undefined ? 0 : parseInt(g, 10)));
  if (mo < 1 || mo > 12 || d < 1 || hh > 23 || mi > 59 || ss > 59) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}T${pad(hh)}:${pad(mi)}:${pad(ss)}`;
}

/** Naive datetime + days (fractions allowed), ignoring DST like Python's datetime + timedelta. */
export function addDaysNaive(iso: IsoLocal, days: number): IsoLocal {
  const [d, t = "00:00:00"] = iso.split("T");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi, s] = t.split(":").map(Number);
  const ms = Date.UTC(y, mo - 1, da, h || 0, mi || 0, Math.floor(s || 0)) + Math.round(days * 86_400_000);
  const r = new Date(Math.floor(ms / 1000) * 1000);
  return `${pad(r.getUTCFullYear(), 4)}-${pad(r.getUTCMonth() + 1)}-${pad(r.getUTCDate())}T${pad(r.getUTCHours())}:${pad(r.getUTCMinutes())}:${pad(r.getUTCSeconds())}`;
}
