import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db";
import { handle } from "../router";
import "../api/metrics";

async function call(method: string, url: string, body?: unknown, headers = new Headers()) {
  const r = await handle(method, url, headers, body ?? null);
  const text = typeof r.body === "string" ? r.body : r.body ? await r.body.text() : "";
  return {
    status: r.status,
    data: text && (r.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : text,
  };
}

beforeAll(async () => {
  await db.open();
});

beforeEach(() => {
  db.clear("metrics");
  db.clear("metric_entries");
  db.insert("metrics", { name: "Weight", unit: "lb", is_builtin: true, sort_order: 0, decimals: 1, kind: "weight" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("web metrics API", () => {
  it("creates and reads a new body metric and its entry", async () => {
    const created = await call("POST", "/metrics", { name: "Body fat", unit: "%", kind: "bodyfat", decimals: 1 });
    expect(created.status).toBe(200);
    expect(created.data).toMatchObject({ name: "Body fat", unit: "%", kind: "bodyfat", entry_count: 0 });

    const metric = db.first("metrics", (m) => m.name === "Body fat")!;
    const entry = await call("POST", "/metrics/entries", { metric_id: metric.id, date: "2026-12-15", value: 18.4 });
    expect(entry.status).toBe(200);
    expect(entry.data).toMatchObject({ metric_id: metric.id, date: "2026-12-15", value: 18.4 });
    expect((await call("GET", "/metrics/entries?metric_id=" + metric.id)).data).toEqual([entry.data]);
    expect((await call("GET", "/metrics")).data).toContainEqual(expect.objectContaining({ id: metric.id, entry_count: 1, latest: { date: "2026-12-15", value: 18.4 } }));
  });

  it("imports a multipart CSV preview and persists new and updated metrics", async () => {
    const weight = db.first("metrics", (m) => m.name === "Weight")!;
    db.insert("metric_entries", { metric_id: weight.id, date: "2026-12-15", value: 180, note: null });
    const file = new Blob(["date,Weight (lb),Body fat\n2026-12-15,179,18.4\n"], { type: "text/csv" });
    const form = new FormData();
    form.append("file", file, "measurements.csv");
    vi.stubEnv("VITE_TARGET", "web");
    const { api } = await import("../../api/client");

    const preview = await api<{ format: string; rows: number; inserted: number; updated: number; new_metrics: string[]; dry_run: boolean }>(
      "/metrics/import-csv",
      { method: "POST", params: { dry_run: true }, body: form },
    );
    expect(preview).toMatchObject({ format: "wide", rows: 2, inserted: 1, updated: 1, new_metrics: ["Body fat"], dry_run: true });
    expect(db.count("metric_entries")).toBe(1);
    expect(db.count("metrics")).toBe(1);

    const imported = await api<{ inserted: number; updated: number; new_metrics: string[]; dry_run: boolean }>(
      "/metrics/import-csv",
      { method: "POST", params: { dry_run: false }, body: form },
    );
    expect(imported).toMatchObject({ inserted: 1, updated: 1, new_metrics: ["Body fat"], dry_run: false });
    expect(db.first("metric_entries", (e) => e.metric_id === weight.id)!.value).toBe(179);
    expect(db.first("metrics", (m) => m.name === "Body fat")).toMatchObject({ unit: "%", kind: "bodyfat" });
  });
});
