/** Body metrics: CRUD, entries, CSV import, stats at a date (port of backend/app/api/metrics.py). */
import { db, type MetricEntryRow, type MetricRow } from "../db";
import { HttpError, RawReply, route, type Req } from "../router";
import { loadSettings } from "../settings";
import * as ST from "../services/stats";
import { qBool, qDate, qInt } from "./core";

function metricOut(m: MetricRow) {
  const entries = db.where("metric_entries", (e) => e.metric_id === m.id);
  let last: MetricEntryRow | undefined;
  for (const e of entries) if (!last || e.date > last.date) last = e;
  return {
    id: m.id,
    name: m.name,
    unit: m.unit,
    is_builtin: m.is_builtin,
    sort_order: m.sort_order,
    decimals: m.decimals,
    kind: m.kind,
    entry_count: entries.length,
    latest: last ? { date: last.date, value: last.value } : null,
  };
}

const entryOut = (e: MetricEntryRow) => ({ id: e.id, metric_id: e.metric_id, date: e.date, value: e.value, note: e.note });

const ordered = () => db.all("metrics").sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

function intParam(req: Req, name: string): number {
  const v = req.params[name];
  if (!/^\d+$/.test(v)) throw new HttpError(422, `${name}: Input should be a valid integer`);
  return parseInt(v, 10);
}

const optInt = (v: unknown, name: string): number | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v)) throw new HttpError(422, `${name}: Input should be a valid integer`);
  return v;
};
const optStr = (v: unknown, name: string): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new HttpError(422, `${name}: Input should be a valid string`);
  return v;
};

route("GET", "/metrics", () => ordered().map(metricOut));

route("GET", "/metrics/presets", () => {
  const have = new Set(db.all("metrics").map((m) => m.name.toLowerCase()));
  const units = loadSettings().units;
  return ST.PRESETS.filter((p) => !have.has(p.name.toLowerCase())).map((p) => ({ ...p, unit: p.kind === "length" && units === "kg" ? "cm" : p.unit }));
});

route("POST", "/metrics", (req) => {
  const b = req.json<Record<string, unknown>>();
  const name = (optStr(b.name, "name") ?? "").trim();
  if (!name) throw new HttpError(422, "name is required");
  if (db.first("metrics", (m) => m.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, "a metric with that name exists");
  const kindIn = optStr(b.kind, "kind");
  const kind = kindIn && ["weight", "bodyfat", "length", "custom"].includes(kindIn) ? kindIn : "custom";
  const orders = db.all("metrics").map((m) => m.sort_order);
  const maxOrder = orders.length ? Math.max(...orders) : 0;
  const decimals = optInt(b.decimals, "decimals");
  const m = db.insert("metrics", {
    name,
    unit: (optStr(b.unit, "unit") ?? "").trim(),
    decimals: decimals !== null ? decimals : 1,
    kind,
    sort_order: maxOrder + 1,
    is_builtin: false,
  });
  return metricOut(m);
});

route("PATCH", "/metrics/:mid", (req) => {
  const m = db.get("metrics", intParam(req, "mid"));
  if (!m) throw new HttpError(404, "metric not found");
  const b = req.json<Record<string, unknown>>();
  const name = optStr(b.name, "name");
  if (name && name.trim()) m.name = name.trim();
  const unit = optStr(b.unit, "unit");
  if (unit !== null && m.kind !== "weight") m.unit = unit.trim();
  const decimals = optInt(b.decimals, "decimals");
  if (decimals !== null) m.decimals = Math.max(0, Math.min(4, decimals));
  const order = optInt(b.sort_order, "sort_order");
  if (order !== null) m.sort_order = order;
  db.put("metrics", m);
  return metricOut(m);
});

route("DELETE", "/metrics/:mid", (req) => {
  const mid = intParam(req, "mid");
  const m = db.get("metrics", mid);
  if (!m) throw new HttpError(404, "metric not found");
  if (m.is_builtin) throw new HttpError(422, "the built-in weight metric cannot be deleted");
  db.deleteWhere("metric_entries", (e) => e.metric_id === mid);
  db.delete("metrics", mid);
  return { deleted: mid };
});

route("GET", "/metrics/entries", (req) => {
  const metricId = qInt(req, "metric_id");
  const from = qDate(req, "from");
  const to = qDate(req, "to");
  return db
    .where("metric_entries", (e) => (!metricId || e.metric_id === metricId) && (!from || e.date >= from) && (!to || e.date <= to))
    .sort((a, b) => (a.date > b.date ? -1 : a.date < b.date ? 1 : a.id - b.id))
    .map(entryOut);
});

route("POST", "/metrics/entries", (req) => {
  const b = req.json<Record<string, unknown>>();
  const metricId = optInt(b.metric_id, "metric_id");
  if (metricId === null) throw new HttpError(422, "metric_id: Field required");
  const date = typeof b.date === "string" ? ST.parseDate(b.date) : null;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date).trim())) throw new HttpError(422, "date: Input should be a valid date");
  const value = typeof b.value === "number" ? b.value : typeof b.value === "string" && b.value.trim() !== "" ? Number(b.value) : NaN;
  if (!isFinite(value)) throw new HttpError(422, "value: Input should be a valid number");
  const note = optStr(b.note, "note");
  if (!db.get("metrics", metricId)) throw new HttpError(404, "metric not found");
  let e = db.first("metric_entries", (x) => x.metric_id === metricId && x.date === date);
  if (!e) e = db.insert("metric_entries", { metric_id: metricId, date, value, note });
  else {
    e.value = value;
    e.note = note;
    db.put("metric_entries", e);
  }
  return entryOut(e);
});

route("DELETE", "/metrics/entries/:eid", (req) => {
  const eid = intParam(req, "eid");
  if (!db.get("metric_entries", eid)) throw new HttpError(404, "entry not found");
  db.delete("metric_entries", eid);
  return { deleted: eid };
});

/** Bytes -> text like the desktop: utf-8-sig, then cp1252, then latin-1. */
export function decodeCsvBytes(raw: Uint8Array): string {
  for (const enc of ["utf-8", "windows-1252"]) {
    try {
      let t = new TextDecoder(enc, { fatal: true }).decode(raw);
      if (enc === "utf-8" && t.startsWith("﻿")) t = t.slice(1);
      return t;
    } catch {
      /* next */
    }
  }
  return new TextDecoder("latin1").decode(raw);
}

route("POST", "/metrics/import-csv", async (req) => {
  let file: Blob | null = null;
  if (req.body instanceof Blob && !(req.headers.get("content-type") ?? "").includes("multipart")) file = req.body;
  else {
    const fd = await req.formData();
    const f = fd.get("file");
    if (f instanceof Blob) file = f;
  }
  if (!file) throw new HttpError(422, "file: Field required");
  if (file.size > 10_000_000) throw new HttpError(413, "CSV larger than 10 MB");
  const text = decodeCsvBytes(new Uint8Array(await file.arrayBuffer()));
  const dryRun = qBool(req, "dry_run") ?? true;
  const res = ST.importCsv(text, { dryRun });
  return { ...ST.csvResultDict(res), dry_run: dryRun };
});

route("GET", "/metrics/sample-csv", (req) => {
  const format = req.query.get("format") || "long";
  const body = format === "wide" ? ST.SAMPLE_CSV_WIDE : ST.SAMPLE_CSV_LONG;
  return new RawReply(200, body, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="metrics_sample_${format}.csv"`,
  });
});

route("GET", "/stats/at", (req) => {
  const date = qDate(req, "date");
  if (!date) throw new HttpError(422, "date: Field required");
  const w = qInt(req, "window_days") ?? loadSettings().stats_window_days;
  return ST.statsAt(date, w, { firstDate: qDate(req, "first") ?? null });
});
