import "fake-indexeddb/auto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { blobs, db, type PhotoRow } from "../db";
import { handle } from "../router";
import { applyPatch, headSize, seedLibrary, BUILTIN_CATEGORIES } from "../api/core";
import "../api/metrics";
import "../api/imports";
import "../api/backup";
import "../api/exports";
import { deletePhoto, ingestFile, loadIngestIndex, newPhotoRow, processingChain } from "../services/ingest";
import { collectFrames, statsFor } from "../services/export_video";
import { readZipEntry, readZipIndex, ZipWriter, crc32, crc32Blob, BACKUP_FORMAT, BACKUP_VERSION } from "../api/backup";

async function call<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> {
  const r = await handle(method, url, new Headers(body !== undefined ? { "content-type": "application/json" } : {}), body ?? null);
  const text = typeof r.body === "string" ? r.body : r.body ? await r.body.text() : "";
  return { status: r.status, data: text && (r.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : (text as T) };
}

function photo(fields: Partial<PhotoRow>): PhotoRow {
  const sha = Math.random().toString(16).slice(2).padEnd(64, "0");
  return db.insert("photos", newPhotoRow({ sha256: sha, original_filename: "x.jpg", ext: "jpg", ...fields }));
}

describe("system model asset status", () => {
  it("does not mistake an HTML fallback for a deployed model", async () => {
    const oldFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "HEAD"
        ? new Response("", { status: 200, headers: { "content-type": "text/html", "content-length": "12345" } })
        : new Response("", { status: 200, headers: { "content-type": "text/html", "content-length": "12345" } }),
    ));
    await expect(headSize("/models/missing.task")).resolves.toEqual({ present: false, bytes: 0 });
    vi.unstubAllGlobals();
    globalThis.fetch = oldFetch;
  });

  it("uses real response headers and range totals for present assets", async () => {
    const oldFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "HEAD"
        ? new Response("", { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "5777746" } })
        : new Response("", { status: 206, headers: { "content-range": "bytes 0-0/5777746" } }),
    ));
    await expect(headSize("/models/pose_landmarker_lite.task")).resolves.toEqual({ present: true, bytes: 5777746 });
    vi.unstubAllGlobals();
    globalThis.fetch = oldFetch;
  });

  it("reports missing and present assets from the shipped model paths", async () => {
    const oldFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "HEAD") return new Response("", { status: 404 });
      if (String(url).includes("face_detection")) {
        return new Response("", { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "232589" } });
      }
      if (String(url).includes("face_recognition")) {
        return new Response("", { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "38696353" } });
      }
      if (String(url).includes("pose_landmarker_heavy.task")) {
        return new Response("", { status: 404 });
      }
      if (String(url).includes("/clip/")) {
        return String(url).includes("textual.int8.onnx")
          ? new Response("", { status: 404 })
          : new Response("", { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "100" } });
      }
      return new Response("", { status: 404 });
    }));
    const system = await call("GET", "/system");
    expect(system.status).toBe(200);
    expect(system.data.models.pose_heavy).toMatchObject({ present: false, bytes: 0 });
    expect(system.data.models.clip).toMatchObject({ present: false });
    const r = await call("GET", "/system/models");
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({
      missing: [
        { key: "pose_heavy", approx_mb: 31 },
        { key: "clip", approx_mb: 576 },
      ],
      missing_mb: 607,
    });
    vi.unstubAllGlobals();
    globalThis.fetch = oldFetch;
  });
});

describe("persistent browser storage", () => {
  it("requests persistent storage when the user asks", async () => {
    const persist = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("navigator", { storage: { persist } });
    try {
      await expect(call("POST", "/system/storage/persist")).resolves.toMatchObject({
        status: 200,
        data: { persisted: true },
      });
      expect(persist).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

beforeAll(async () => {
  await db.open();
});

beforeEach(() => {
  for (const t of ["photos", "categories", "alignments", "labels", "features", "candidates", "settings", "metrics", "metric_entries", "import_sessions"] as const) db.clear(t);
  seedLibrary();
});

describe("seeding (db._seed)", () => {
  it("creates the built-in groups once, Other and Weight", () => {
    const cats = db.all("categories").sort((a, b) => a.sort_order - b.sort_order);
    expect(cats.map((c) => c.rule_key)).toEqual(BUILTIN_CATEGORIES.map(([, k]) => k));
    expect(cats.find((c) => c.rule_key === "back_double_bicep")!.anchor_mode).toBe("ears");
    expect(db.all("metrics")).toMatchObject([{ name: "Weight", unit: "lb", is_builtin: true, kind: "weight", decimals: 1 }]);
    // deleting a built-in is not undone on the next start
    const fdb = cats[0];
    db.delete("categories", fdb.id);
    seedLibrary();
    expect(db.count("categories")).toBe(BUILTIN_CATEGORIES.length - 1);
    // ...but Other always comes back
    db.deleteWhere("categories", (c) => c.rule_key === "other");
    seedLibrary();
    expect(db.first("categories", (c) => c.rule_key === "other")).toBeTruthy();
  });
});

describe("GET /photos", () => {
  it("filters, sorts and pages like the desktop", async () => {
    const cat = db.first("categories", (c) => c.rule_key === "front_relaxed")!;
    const a = photo({ taken_at: "2024-01-01T10:00:00", pose_category_id: cat.id, original_filename: "Alpha.jpg" });
    const b = photo({ taken_at: "2024-01-03T23:59:59", notes: "Leg day", excluded: true, original_filename: "beta.jpg" });
    const c = photo({ taken_at: null, taken_at_confidence: "low", landmarks_status: "none", original_filename: "gamma.jpg" });
    const d = photo({ taken_at: "2024-01-02T00:00:00", abs_visible: true, sleeves: true, person_status: "me", taken_at_source: "filename", taken_at_confidence: "medium" });
    db.put("alignments", { photo_id: d.id, reference_photo_id: null, pose_category_id: null, canvas_w: 1080, canvas_h: 1350, scale: 1, rotation_deg: 0, tx: 0, ty: 0, method: "auto", scale_basis_used: "torso", flags: { clamped: true }, residual_px: null, joint_residual_px: null, has_output: true, stale: false, computed_at: "2024-01-02T00:00:00" });
    const ids = async (q: string) => (await call("GET", `/photos${q}`)).data.items.map((p: { id: number }) => p.id);
    expect(await ids("")).toEqual([b.id, d.id, a.id, c.id]);
    expect(await ids("?sort=taken_at_asc")).toEqual([a.id, d.id, b.id, c.id]);
    expect(await ids("?sort=filename")).toEqual([a.id, b.id, c.id, d.id]);
    expect(await ids(`?pose_id=${cat.id}`)).toEqual([a.id]);
    expect(await ids("?pose_id=none")).toEqual([b.id, d.id, c.id]);
    expect(await ids("?from=2024-01-02&to=2024-01-03")).toEqual([b.id, d.id]);
    expect(await ids("?no_date=true")).toEqual([c.id]);
    expect(await ids("?excluded=hide")).toEqual([d.id, a.id, c.id]);
    expect(await ids("?excluded=only")).toEqual([b.id]);
    expect(await ids("?q=LEG")).toEqual([b.id]);
    expect(await ids("?q=alp")).toEqual([a.id]);
    expect(await ids("?abs=visible")).toEqual([d.id]);
    expect(await ids("?sleeves=hide")).toEqual([b.id, a.id, c.id]);
    expect(await ids("?sleeves=only")).toEqual([d.id]);
    expect(await ids("?person=me")).toEqual([d.id]);
    expect(await ids("?person=unscanned")).toEqual([b.id, a.id, c.id]);
    expect(await ids("?date_source=low_confidence")).toEqual([b.id, a.id, c.id]);
    expect(await ids("?date_source=filename")).toEqual([d.id]);
    expect(await ids("?flagged=true")).toEqual([d.id, c.id]);
    expect(await ids("?flagged=false")).toEqual([b.id, a.id]);
    expect(await ids("?landmarks=none")).toEqual([c.id]);
    const page = (await call("GET", "/photos?page=2&page_size=3")).data;
    expect(page).toMatchObject({ total: 4, page: 2, page_size: 3, pages: 2 });
    expect(page.items.map((p: { id: number }) => p.id)).toEqual([c.id]);
    expect((await call("GET", "/photos?page_size=5000")).status).toBe(422);
    expect((await call("GET", "/photos?pose_id=abc")).status).toBe(422);
    const one = (await call("GET", `/photos/${d.id}`)).data;
    expect(one.aligned_url).toMatch(new RegExp(`/api/photos/${d.id}/aligned\\?v=`));
    expect(one).toMatchObject({ pose_category_name: null, is_reference: false, has_label: false });
  });
});

describe("batch ingest indexes", () => {
  it("recognizes an exact duplicate from the batch lookup without decoding it", async () => {
    const blob = new Blob(["synthetic duplicate"], { type: "image/jpeg" });
    const bytes = await blob.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    const existing = photo({ sha256 });

    const result = await ingestFile(blob, {
      name: "duplicate.jpg",
      source: "upload",
      index: loadIngestIndex(),
    });

    expect(result).toMatchObject({ status: "duplicate", duplicate_of: existing.id });
  });
});

describe("video frame collection", () => {
  it("uses aligned blobs while skipping missing or stale outputs", async () => {
    const category = db.first("categories", (c) => c.rule_key === "front_relaxed")!;
    const ready = photo({ pose_category_id: category.id, taken_at: "2024-01-01T12:00:00" });
    const absent = photo({ pose_category_id: category.id, taken_at: "2024-01-02T12:00:00" });
    const stale = photo({ pose_category_id: category.id, taken_at: "2024-01-03T12:00:00" });
    const alignment = (p: PhotoRow, has_output: boolean) =>
      db.put("alignments", {
        photo_id: p.id,
        reference_photo_id: null,
        pose_category_id: category.id,
        canvas_w: 1080,
        canvas_h: 1350,
        scale: 1,
        rotation_deg: 0,
        tx: 0,
        ty: 0,
        method: "auto",
        scale_basis_used: "torso",
        flags: {},
        residual_px: null,
        joint_residual_px: null,
        has_output,
        stale: false,
        computed_at: "2024-01-01T12:00:00",
      });
    alignment(ready, true);
    alignment(absent, true);
    alignment(stale, false);
    await blobs.put(`aligned/${ready.id}`, new Blob(["frame"]));

    const [frames, skipped] = await collectFrames(category.id, null, null, null);

    expect(frames.map((p) => p.id)).toEqual([ready.id]);
    expect(skipped).toBe(2);
  });

  it("uses the nearest metric entry, preferring the earlier date on ties", () => {
    const metric = db.first("metrics", (m) => m.name === "Weight")!;
    const p = photo({ taken_at: "2024-01-10T12:00:00" });
    db.insert("metric_entries", { metric_id: metric.id, date: "2024-01-08", value: 75, note: null });
    db.insert("metric_entries", { metric_id: metric.id, date: "2024-01-12", value: 77, note: null });

    expect(statsFor(p, [metric.id], 7)).toEqual([{ name: "Weight", unit: "lb", decimals: 1, value: 75 }]);
  });
});

describe("apply_patch", () => {
  it("manual pose: label upsert, stale alignment, reference reset", async () => {
    const [c1, c2] = db.all("categories");
    const p = photo({ pose_category_id: c1.id, pose_source: "group", pose_confidence: 0.4, pose_needs_review: true });
    c1.reference_photo_id = p.id;
    db.put("categories", c1);
    db.put("features", { photo_id: p.id, vector: [1, 2, 3], version: 1, computed_at: "2024-01-01T00:00:00" });
    db.put("alignments", { photo_id: p.id, reference_photo_id: null, pose_category_id: c1.id, canvas_w: 1, canvas_h: 1, scale: 1, rotation_deg: 0, tx: 0, ty: 0, method: "auto", scale_basis_used: "torso", flags: {}, residual_px: null, joint_residual_px: null, has_output: true, stale: false, computed_at: "2024-01-01T00:00:00" });
    const r = await call("PATCH", `/photos/${p.id}`, { pose_category_id: c2.id });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ pose_category_id: c2.id, pose_source: "manual", pose_confidence: 1, pose_needs_review: false });
    expect(db.get("categories", c1.id)!.reference_photo_id).toBeNull();
    expect(db.get("alignments", p.id)!.stale).toBe(true);
    expect(db.where("labels", (l) => l.photo_id === p.id)).toMatchObject([{ pose_category_id: c2.id, vector: [1, 2, 3] }]);
    expect((await call("PATCH", `/photos/${p.id}`, { pose_category_id: 99999 })).status).toBe(404);
    await call("PATCH", `/photos/${p.id}`, { clear_pose: true });
    expect(db.get("photos", p.id)).toMatchObject({ pose_category_id: null, pose_source: "none" });
    expect(db.count("labels", (l) => l.photo_id === p.id)).toBe(0);
  });

  it("flip, dates, flags, notes", async () => {
    const p = photo({ pose_source: "group", pose_confidence: 0.9, abs_score: 0.7, face_score: 0.5, sleeves_score: 0.2 });
    db.put("features", { photo_id: p.id, vector: [1], version: 1, computed_at: "2024-01-01T00:00:00" });
    applyPatch(p, { flip_horizontal: true });
    expect(p).toMatchObject({ flip_horizontal: true, flip_source: "manual", pose_confidence: null });
    expect(db.get("features", p.id)).toBeUndefined();
    const r = await call("PATCH", `/photos/${p.id}`, { taken_at: "2024-05-06T07:08", notes: "" });
    expect(r.data).toMatchObject({ taken_at: "2024-05-06T07:08:00", taken_at_source: "manual", taken_at_confidence: "high", notes: null });
    applyPatch(p, { clear_date: true });
    expect(p).toMatchObject({ taken_at: null, taken_at_source: "none", taken_at_confidence: "low" });
    applyPatch(p, { abs_visible: false, face_visible: true });
    expect(p).toMatchObject({ abs_visible: false, abs_source: "manual", face_visible: true, face_source: "manual" });
    applyPatch(p, { abs_auto: true, face_auto: true, sleeves_auto: true });
    // thresholds: abs 0.5, face 0.85, sleeves 0.5
    expect(p).toMatchObject({ abs_visible: true, abs_source: "auto", face_visible: false, face_source: "auto", sleeves: true, sleeves_source: "auto" });
    expect((await call("PATCH", `/photos/${p.id}`, { taken_at: "garbage" })).status).toBe(422);
  });

  it("bulk: shift dates, accept pose, rederive from filename, delete", async () => {
    const cat = db.all("categories")[0];
    const a = photo({ taken_at: "2024-01-01T12:00:00", pose_category_id: cat.id, pose_source: "group", original_filename: "IMG_20230202_101010.jpg" });
    const b = photo({ taken_at: null });
    let r = await call("POST", "/photos/bulk", { ids: [a.id, b.id], date_shift_days: 1.5 });
    expect(r.data).toEqual({ updated: 2, skipped: 1 });
    expect(db.get("photos", a.id)!.taken_at).toBe("2024-01-03T00:00:00");
    r = await call("POST", "/photos/bulk", { ids: [a.id, b.id], accept_pose: true });
    expect(r.data).toEqual({ updated: 2, skipped: 1 });
    expect(db.get("photos", a.id)!.pose_source).toBe("manual");
    r = await call("POST", "/photos/bulk", { ids: [a.id, b.id], rederive_date_from: "filename" });
    expect(r.data).toEqual({ updated: 2, skipped: 1 });
    expect(db.get("photos", a.id)).toMatchObject({ taken_at: "2023-02-02T10:10:10", taken_at_source: "filename", taken_at_confidence: "medium" });
    await blobs.put(`thumb/${a.id}`, new Blob(["x"]));
    r = await call("POST", "/photos/bulk", { ids: [a.id], delete: true });
    expect(r.data).toEqual({ updated: 1, skipped: 0 });
    expect(db.get("photos", a.id)).toBeUndefined();
    expect(await blobs.has(`thumb/${a.id}`)).toBe(false);
    expect(db.first("candidates", (c) => c.sha256 === a.sha256)).toMatchObject({ decision: "deleted", decided_by: "user", photo_id: null });
    await deletePhoto(db.get("photos", b.id)!, { remember: false });
    expect(db.first("candidates", (c) => c.sha256 === b.sha256)).toBeUndefined();
  });

  it("processing chain like ingest.processing_chain", () => {
    expect(processingChain([1, 2], true)).toEqual([
      { type: "extract_landmarks", params: { ids: [1, 2] } },
      { type: "classify_poses", params: { ids: [1, 2] } },
      { type: "align_photos", params: { ids: [1, 2] } },
    ]);
    expect(processingChain([3], false)).toEqual([
      { type: "extract_landmarks", params: { ids: [3] } },
      { type: "group_poses", params: {} },
      { type: "align_photos", params: { force: true } },
    ]);
  });
});

describe("dashboard, settings, metrics routes", () => {
  it("dashboard shape", async () => {
    const cat = db.all("categories")[0];
    const p = photo({ taken_at: "2024-01-01T00:00:00", pose_category_id: cat.id, abs_visible: true, abs_score: 0.9, landmarks_status: "ok" });
    const d = (await call("GET", "/dashboard")).data;
    expect(d.counts).toMatchObject({ photos: 1, unassigned: 0, no_date: 0, landmarks_pending: 0 });
    expect(d.categories[0].cover).toEqual({ photo_id: p.id, thumb_url: `/api/photos/${p.id}/thumb`, flip_horizontal: false });
    expect(d.abs).toEqual({ visible: 1, checked: 1, unchecked: 0, cover_url: `/api/photos/${p.id}/abs` });
    expect(d.face).toMatchObject({ visible: 0, cover_url: null });
    expect(d.people).toMatchObject({ unscanned: 1, total: 1 });
    expect(d.date_span).toEqual({ first: "2024-01-01T00:00:00", last: "2024-01-01T00:00:00" });
    expect(d.weight).toBeNull();
  });

  it("settings units change converts weights", async () => {
    const w = db.first("metrics", (m) => m.kind === "weight")!;
    await call("POST", "/metrics/entries", { metric_id: w.id, date: "2024-01-01", value: 220.462 });
    const r = await call("PUT", "/settings", { units: "kg" });
    expect(r.data.units).toBe("kg");
    expect(db.first("metric_entries", () => true)!.value).toBe(100);
    expect((await call("PUT", "/settings", { units: "stone" })).status).toBe(422);
    const dash = (await call("GET", "/dashboard")).data;
    expect(dash.weight).toMatchObject({ unit: "kg", latest: 100, entries: 1, change: 0 });
    const s = (await call("GET", "/metrics/sample-csv?format=wide")) as { status: number; data: string };
    expect(s.data.startsWith("date,Weight")).toBe(true);
    const at = (await call("GET", "/stats/at?date=2024-01-03")).data;
    expect(at[0]).toMatchObject({ value: 100, offset_label: "2 days earlier" });
  });
});

describe("backup zip", () => {
  it("round-trips stored and deflated entries", async () => {
    const z = new ZipWriter();
    const img = new Uint8Array(1000).map((_, i) => (i * 31) & 255);
    z.addStored("blobs/original/1", new Blob([img]), crc32(img));
    z.addDeflated("tables/photos.json", new TextEncoder().encode(JSON.stringify([{ id: 1 }])));
    const zip = z.finish();
    const idx = await readZipIndex(zip);
    expect(idx.map((e) => e.name)).toEqual(["blobs/original/1", "tables/photos.json"]);
    const b = new Uint8Array(await (await readZipEntry(zip, idx[0])).arrayBuffer());
    expect(b).toEqual(img);
    expect(JSON.parse(await (await readZipEntry(zip, idx[1])).text())).toEqual([{ id: 1 }]);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("calculates blob CRCs incrementally and rejects corrupt entries", async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 17).map((_, i) => (i * 31) & 255);
    expect(await crc32Blob(new Blob([bytes]))).toBe(crc32(bytes));

    const z = new ZipWriter();
    z.addStored("blobs/original/1", new Blob([bytes]), (crc32(bytes) + 1) >>> 0);
    const zip = z.finish();
    const [entry] = await readZipIndex(zip);
    await expect(readZipEntry(zip, entry)).rejects.toThrow("checksum mismatch");
  });
});

async function waitJob(id: number) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 20));
    const j = db.get("jobs", id)!;
    if (j.status !== "queued" && j.status !== "running") return j;
  }
}

describe("backup export -> restore", () => {
  it("keeps the existing library when a backup table contains malformed rows", async () => {
    const existing = photo({ original_filename: "keep.jpg" });
    const z = new ZipWriter();
    z.addDeflated("tables/photos.json", new TextEncoder().encode("[null]"));
    z.addDeflated(
      "manifest.json",
      new TextEncoder().encode(JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, blobs: {} })),
    );
    const response = await handle("POST", "/backup/import?confirm=REPLACE", new Headers({ "content-type": "application/zip" }), z.finish());
    const job = await waitJob(JSON.parse(response.body as string).id);

    expect(job.status).toBe("failed");
    expect(db.get("photos", existing.id)).toMatchObject({ original_filename: "keep.jpg" });
  });

  it("keeps the existing library when a backup blob fails checksum validation", async () => {
    const existing = photo({ original_filename: "keep.jpg" });
    const z = new ZipWriter();
    z.addDeflated("tables/photos.json", new TextEncoder().encode("[]"));
    z.addStored("blobs/original/999", new Blob(["corrupt"]), 0);
    z.addDeflated(
      "manifest.json",
      new TextEncoder().encode(JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, blobs: {} })),
    );
    const response = await handle(
      "POST",
      "/backup/import?confirm=REPLACE",
      new Headers({ "content-type": "application/zip" }),
      z.finish(),
    );
    const job = await waitJob(JSON.parse(response.body as string).id);
    expect(job.status).toBe("failed");
    expect(db.get("photos", existing.id)).toMatchObject({ original_filename: "keep.jpg" });
  });

  it("round-trips the library", async () => {
    const p = photo({ taken_at: "2024-01-01T00:00:00", notes: "keep me" });
    await blobs.put(`original/${p.id}`, new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }));
    await blobs.put(`thumb/${p.id}`, new Blob([new Uint8Array([4, 5])], { type: "image/jpeg" }));
    await blobs.put(`fullres/${p.id}`, new Blob([new Uint8Array([9])], { type: "image/jpeg" }));
    await db.flush();
    const ex = (await call("GET", "/backup/export")).data;
    const j1 = await waitJob(ex.id);
    expect(j1.status).toBe("done");
    expect(j1.result.url).toBe("/api/backup/download");
    const dl = await handle("GET", "/backup/download");
    expect(dl.headers["content-disposition"]).toMatch(/physiquelapse-backup-\d{4}-\d{2}-\d{2}\.zip/);
    const zip = dl.body as Blob;
    // wipe, then restore
    db.clear("photos");
    await blobs.delete(`original/${p.id}`);
    expect((await call("POST", "/backup/import", undefined)).status).toBe(422); // confirm missing
    const r = await handle("POST", "/backup/import?confirm=REPLACE", new Headers({ "content-type": "application/zip" }), zip);
    const j2 = await waitJob(JSON.parse(r.body as string).id);
    expect(j2.error).toBeNull();
    expect(db.get("photos", p.id)).toMatchObject({ notes: "keep me", taken_at: "2024-01-01T00:00:00" });
    const o = await blobs.get(`original/${p.id}`);
    expect(new Uint8Array(await o!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(o!.type).toBe("image/jpeg");
    expect(await blobs.has(`fullres/${p.id}`)).toBe(false); // regenerable: not in the backup
    expect(db.count("categories")).toBe(BUILTIN_CATEGORIES.length);
  });
});

describe("database flush", () => {
  it("retains a failed batch so a corrected write can be persisted", async () => {
    await db.flush();
    vi.useFakeTimers();
    db.put("settings", { key: "flush-retry", value: { v: (() => undefined) as unknown } });
    vi.useRealTimers();
    try {
      await expect(db.flush()).rejects.toThrow();

      db.put("settings", { key: "flush-retry", value: { v: "recovered" } });
      await db.flush();
      expect(await db.raw.get("settings", "flush-retry")).toEqual({ key: "flush-retry", value: { v: "recovered" } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("video exports", () => {
  it("marks exports failed when frame collection cannot start", async () => {
    const category = db.all("categories")[0];
    const created = await call("POST", "/exports", { pose_id: category.id });
    expect(created.status).toBe(200);
    const exportId = created.data.export.id;
    const job = await waitJob(created.data.job.id);
    expect(job.status).toBe("failed");
    expect(db.get("exports", exportId)?.status).toBe("failed");
    expect((await call("DELETE", `/exports/${exportId}`)).status).toBe(200);
  });
});
