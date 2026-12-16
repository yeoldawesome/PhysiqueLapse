import "fake-indexeddb/auto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { importCsv, nearest, offsetLabel, parseCsv, csvResultDict, setWeightUnits, statsAt, statsForDates, stripUnit, type Series } from "../services/stats";
import fixture from "./fixtures/core.csv_expected.json";

// fixtures/core.csv_expected.json: parse_csv(text).as_dict() from backend/app/services/stats.py
const { cases, expected } = fixture as { cases: Record<string, string>; expected: Record<string, unknown> };

describe("CSV parsing (port of stats.parse_csv)", () => {
  it.each(Object.keys(cases))("%s", (name) => {
    expect(csvResultDict(parseCsv(cases[name]))).toEqual(expected[name]);
  });

  it("strips units from metric names", () => {
    expect(stripUnit("Weight (lb)")).toEqual(["Weight", "lb"]);
    expect(stripUnit("Waist")).toEqual(["Waist", ""]);
  });
});

describe("nearest matching", () => {
  const s: Series = [
    ["2024-01-01", 1],
    ["2024-01-05", 5],
    ["2024-01-09", 9],
  ];
  it("exact, closest, tie -> earlier, window", () => {
    expect(nearest(s, "2024-01-05", 7)).toEqual({ value: 5, date: "2024-01-05", offset_days: 0 });
    expect(nearest(s, "2024-01-06", 7)).toEqual({ value: 5, date: "2024-01-05", offset_days: -1 });
    expect(nearest(s, "2024-01-08", 7)).toEqual({ value: 9, date: "2024-01-09", offset_days: 1 });
    expect(nearest(s, "2024-01-07", 7)).toEqual({ value: 5, date: "2024-01-05", offset_days: -2 }); // tie: earlier wins
    expect(nearest(s, "2024-01-20", 7)).toBeNull();
    expect(nearest(s, "2023-12-30T10:00:00", 7)).toEqual({ value: 1, date: "2024-01-01", offset_days: 2 });
    expect(nearest([], "2024-01-01", 7)).toBeNull();
    expect(offsetLabel(0)).toBe("same day");
    expect(offsetLabel(-1)).toBe("1 day earlier");
    expect(offsetLabel(3)).toBe("3 days later");
    expect(offsetLabel(null)).toBeNull();
  });
});

describe("metrics in the database", () => {
  beforeAll(async () => {
    await db.open();
  });
  beforeEach(() => {
    db.clear("metrics");
    db.clear("metric_entries");
    db.insert("metrics", { name: "Weight", unit: "lb", is_builtin: true, sort_order: 0, decimals: 1, kind: "weight" });
  });

  it("dry run counts, real run creates metrics and upserts", () => {
    const csv = "date,Weight (lb),Body fat\n2024-01-01,180,15\n2024-01-01,181,\n2024-01-08,179,14.5\n";
    const dry = importCsv(csv, { dryRun: true });
    expect(dry.new_metrics).toEqual(["Body fat"]);
    expect([dry.inserted, dry.updated]).toEqual([4, 1]);
    expect(db.count("metric_entries")).toBe(0);
    const real = importCsv(csv, { dryRun: false });
    expect([real.inserted, real.updated]).toEqual([4, 1]);
    const bf = db.first("metrics", (m) => m.name === "Body fat")!;
    expect(bf).toMatchObject({ unit: "%", kind: "bodyfat", decimals: 1, sort_order: 1, is_builtin: false });
    const w = db.first("metrics", (m) => m.name === "Weight")!;
    expect(db.where("metric_entries", (e) => e.metric_id === w.id && e.date === "2024-01-01")[0].value).toBe(181);
    const again = importCsv(csv, { dryRun: false });
    expect([again.inserted, again.updated]).toEqual([0, 5]);
  });

  it("stats at a date and for many dates", () => {
    const w = db.first("metrics", (m) => m.name === "Weight")!;
    db.insert("metric_entries", { metric_id: w.id, date: "2024-01-01", value: 200, note: null });
    db.insert("metric_entries", { metric_id: w.id, date: "2024-02-01", value: 190.5, note: null });
    const at = statsAt("2024-02-03", 7, { firstDate: "2024-01-02" });
    expect(at).toEqual([
      {
        metric_id: w.id,
        name: "Weight",
        unit: "lb",
        decimals: 1,
        value: 190.5,
        date: "2024-02-01",
        offset_days: -2,
        offset_label: "2 days earlier",
        first_value: 200,
        change_since_first: -9.5,
      },
    ]);
    const many = statsForDates(["2024-01-01", "2024-03-01"], 7, "2024-01-01");
    expect(many[0]).toHaveLength(1);
    expect(many[0][0].change_since_first).toBe(0);
    expect(many[1]).toEqual([]);
  });

  it("converts weight units", () => {
    const w = db.first("metrics", (m) => m.name === "Weight")!;
    db.insert("metric_entries", { metric_id: w.id, date: "2024-01-01", value: 100, note: null });
    expect(setWeightUnits("kg")).toBe(1);
    expect(db.get("metrics", w.id)!.unit).toBe("kg");
    expect(db.first("metric_entries", () => true)!.value).toBe(45.359);
    expect(setWeightUnits("kg")).toBe(0);
  });
});
