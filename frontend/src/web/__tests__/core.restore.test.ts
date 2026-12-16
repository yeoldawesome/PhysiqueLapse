/**
 * Restores a real backup zip (e.g. one made by backend/scripts/export_web_backup.py from a
 * desktop library) into a fake IndexedDB and checks the main routes. Skipped unless
 * PL_BACKUP_ZIP points to the zip:
 *
 *   PL_BACKUP_ZIP=/path/backup.zip npx vitest run src/web/__tests__/core.restore
 */
import "fake-indexeddb/auto";
import { openAsBlob } from "node:fs";
import { describe, expect, it } from "vitest";
import { blobs, db } from "../db";
import { handle } from "../router";
import { runBootHooks } from "../hooks";
import "../api/core";
import "../api/imports";
import "../api/metrics";
import { readZipIndex } from "../api/backup";

const ZIP = process.env.PL_BACKUP_ZIP ?? "";

describe.skipIf(!ZIP)("restore a real backup", () => {
  it("restores tables and files", { timeout: 600_000 }, async () => {
    await db.open();
    await runBootHooks();
    const file = await openAsBlob(ZIP);
    const idx = await readZipIndex(file);
    const r = await handle("POST", "/backup/import?confirm=REPLACE", new Headers(), file);
    expect(r.status).toBe(200);
    const job = JSON.parse(r.body as string);
    for (;;) {
      await new Promise((res) => setTimeout(res, 300));
      const j = db.get("jobs", job.id)!;
      if (j.status !== "queued" && j.status !== "running") {
        expect(j.error).toBeNull();
        expect(j.status).toBe("done");
        console.log(j.message);
        break;
      }
    }
    const nBlobs = idx.filter((e) => e.name.startsWith("blobs/")).length;
    expect((await blobs.keys("")).length).toBe(nBlobs);
    const photos = db.all("photos");
    expect(photos.length).toBeGreaterThan(0);
    const p = photos[0];
    const o = await blobs.get(`original/${p.id}`);
    expect(o?.type).toBe(p.mime);
    for (const u of ["/dashboard", "/photos?page_size=2", `/photos/${p.id}`, `/photos/${p.id}/thumb`, `/photos/${p.id}/landmarks`, "/imports"]) {
      const x = await handle("GET", u);
      expect(x.status, u).toBe(200);
    }
    const dash = JSON.parse((await handle("GET", "/dashboard")).body as string);
    console.log(JSON.stringify(dash.counts), dash.categories.length, "groups");
  });
});
