/**
 * Loads the desktop parity fixtures (written by scripts/parity/dump_fixtures.py) into the web
 * build's database (fake IndexedDB). Set PL_PARITY_DIR to the fixture folder; the parity tests
 * skip themselves when it is not set or empty.
 */
import "fake-indexeddb/auto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { db, type AlignmentRow, type PhotoMeasurementRow, type PhotoRow, type PoseCategoryRow } from "../db";

export const PARITY_DIR = process.env.PL_PARITY_DIR ?? "";
export const haveFixtures = !!PARITY_DIR && existsSync(join(PARITY_DIR, "library.json")) && existsSync(join(PARITY_DIR, "expected.json"));

export const readJson = <T>(name: string): T => JSON.parse(readFileSync(join(PARITY_DIR, name), "utf8")) as T;

interface Library {
  settings: Record<string, unknown>;
  photos: Partial<PhotoRow>[];
  categories: PoseCategoryRow[];
  alignments: (Omit<AlignmentRow, "has_output"> & { output_path: string | null })[];
  measurements: PhotoMeasurementRow[];
  landmarks: Record<string, Record<string, unknown>>;
}

function photoDefaults(id: number): PhotoRow {
  return {
    id,
    sha256: `sha${id}`,
    phash: null,
    original_filename: `${id}.jpg`,
    ext: "jpg",
    mime: "image/jpeg",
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
    created_at: "2026-01-01T00:00:00",
    updated_at: "2026-01-01T00:00:00",
  };
}

let loaded: Library | null = null;

/** Fill the in-memory database with the desktop library (once). */
export async function loadLibrary(): Promise<Library> {
  if (loaded) return loaded;
  await db.open();
  const lib = readJson<Library>("library.json");
  for (const [k, v] of Object.entries(lib.settings)) db.put("settings", { key: k, value: { v } });
  for (const c of lib.categories) db.put("categories", { ...c });
  for (const p of lib.photos) db.put("photos", { ...photoDefaults(p.id!), ...p } as PhotoRow);
  for (const a of lib.alignments) {
    const { output_path, ...rest } = a;
    db.put("alignments", { ...rest, has_output: !!output_path } as AlignmentRow);
  }
  for (const m of lib.measurements) db.put("measurements", { ...m });
  for (const [pid, lm] of Object.entries(lib.landmarks)) db.put("landmarks", { ...(lm as object), photo_id: Number(pid) } as never);
  await db.flush();
  loaded = lib;
  return lib;
}
