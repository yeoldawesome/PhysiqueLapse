import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../db";
import { enqueue, registerJob } from "../jobs";
import { seedLibrary } from "../api/core";
import { queueAbsCheck } from "../services/classify";
import { kvSet } from "../settings";

beforeAll(async () => {
  await db.open();
});

const ran: string[] = [];
const idle = async () => {
  for (let i = 0; i < 200 && db.count("jobs", (j) => j.status === "queued" || j.status === "running"); i++) await new Promise((r) => setTimeout(r, 5));
};

describe("job order", () => {
  it("runs alignment before the abs / sleeves / face / people checks", async () => {
    for (const t of ["detect_abs", "detect_sleeves", "detect_faces", "scan_people", "align_photos"])
      registerJob(t, { lane: "cv" }, async () => {
        ran.push(t);
        return {};
      });
    let release!: () => void;
    registerJob("test_blocker", { lane: "cv" }, () => new Promise((r) => (release = () => r({}))));
    enqueue("test_blocker", {});
    await new Promise((r) => setTimeout(r, 5));
    enqueue("detect_faces", {});
    enqueue("scan_people", {});
    enqueue("align_photos", { force: true });
    release();
    await idle();
    expect(ran).toEqual(["align_photos", "detect_faces", "scan_people"]);
  });

  it("does not queue the checks while an alignment follows in the chain", async () => {
    ran.length = 0;
    queueAbsCheck({ chain: [{ type: "align_photos", params: {} }] });
    await idle();
    expect(ran).toEqual([]);
    queueAbsCheck({});
    await idle();
    expect(ran.sort()).toEqual(["detect_abs", "detect_faces", "detect_sleeves", "scan_people"]);
  });
});

describe("framing migration", () => {
  it("moves automatic groups at 25% to 100% once and marks their alignments stale", () => {
    db.clear("categories");
    db.clear("alignments");
    kvSet("framing_100_migrated", false);
    const auto = db.insert("categories", { name: "Group 1", rule_key: null, framing_zoom: 0.25 } as any);
    const custom = db.insert("categories", { name: "Group 2", rule_key: null, framing_zoom: 0.5 } as any);
    db.put("alignments", { photo_id: 1, pose_category_id: auto.id, stale: false } as any);
    seedLibrary();
    expect(db.get("categories", auto.id)!.framing_zoom).toBe(1);
    expect(db.get("categories", custom.id)!.framing_zoom).toBe(0.5);
    expect(db.get("alignments", 1)!.stale).toBe(true);
    // a group the user sets to 25% later stays there
    const later = db.get("categories", custom.id)!;
    later.framing_zoom = 0.25;
    db.put("categories", later);
    seedLibrary();
    expect(db.get("categories", custom.id)!.framing_zoom).toBe(0.25);
  });
});

describe("deleting jobs", () => {
  it("deletes finished jobs, refuses active ones, clears failed in one go", async () => {
    const { handle } = await import("../router");
    await import("../api/core");
    const call = async (method: string, url: string) => {
      const r = await handle(method, url, new Headers(), null);
      const text = typeof r.body === "string" ? r.body : r.body ? await r.body.text() : "";
      return { status: r.status, data: text ? JSON.parse(text) : null };
    };
    const mk = (status: string) =>
      db.insert("jobs", { type: "align_photos", lane: "cv", status, done: 0, total: 0, message: "", params: {}, result: {}, error: null, created_at: "", started_at: null, finished_at: null } as any);
    const failed = mk("failed");
    const running = mk("running");
    expect((await call("DELETE", `/jobs/${failed.id}`)).status).toBe(200);
    expect(db.get("jobs", failed.id)).toBeUndefined();
    expect((await call("DELETE", `/jobs/${running.id}`)).status).toBe(409);
    mk("failed");
    mk("cancelled");
    const done = mk("done");
    expect((await call("POST", "/jobs/clear-failed")).data).toEqual({ deleted: 2 });
    expect(db.get("jobs", done.id)).toBeTruthy();
    expect(db.get("jobs", running.id)).toBeTruthy();
  });
});
