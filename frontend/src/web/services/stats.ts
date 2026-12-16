/**
 * Body metrics: nearest-date matching, CSV import (long and wide), unit conversion
 * (port of backend/app/services/stats.py). Dates are "YYYY-MM-DD" strings.
 */
import { daysBetween, db, type MetricRow } from "../db";

export const LB_PER_KG = 1 / 0.45359237;

export interface Preset {
  name: string;
  unit: string;
  kind: string;
  decimals: number;
}
export const PRESETS: Preset[] = [
  { name: "Weight", unit: "lb", kind: "weight", decimals: 1 },
  { name: "Body fat", unit: "%", kind: "bodyfat", decimals: 1 },
  { name: "Waist", unit: "in", kind: "length", decimals: 1 },
  { name: "Arm", unit: "in", kind: "length", decimals: 2 },
  { name: "Chest", unit: "in", kind: "length", decimals: 1 },
];

// ----------------------------------------------------------------------------- nearest matching

export interface Match {
  value: number;
  date: string;
  offset_days: number; // entry date - target date (negative = earlier)
}

export type Series = [string, number][];

/** bisect_left on the dates of a sorted series. */
function bisectLeft(entries: Series, target: string): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (entries[m][0] < target) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/**
 * entries sorted by date. Exact match wins; otherwise the closest entry within the window; on a
 * tie the earlier entry wins (a weigh-in before the photo is the more natural pairing).
 */
export function nearest(entries: Series, target: string, windowDays: number): Match | null {
  if (!entries.length) return null;
  target = target.slice(0, 10);
  const i = bisectLeft(entries, target);
  const cands: Series = [];
  if (i < entries.length) cands.push(entries[i]);
  if (i > 0) cands.push(entries[i - 1]);
  let best: { key: [number, number]; m: Match } | null = null;
  for (const [d, v] of cands) {
    const off = daysBetween(target, d);
    if (Math.abs(off) > windowDays) continue;
    const key: [number, number] = [Math.abs(off), off <= 0 ? 0 : 1];
    if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) best = { key, m: { value: v, date: d, offset_days: off } };
  }
  return best ? best.m : null;
}

export function offsetLabel(off: number | null | undefined): string | null {
  if (off === null || off === undefined) return null;
  if (off === 0) return "same day";
  const n = Math.abs(off);
  return `${n} day${n !== 1 ? "s" : ""} ${off < 0 ? "earlier" : "later"}`;
}

export function series(metricId: number): Series {
  return db
    .where("metric_entries", (e) => e.metric_id === metricId)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id))
    .map((e) => [e.date, e.value]);
}

const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
const metricsOrdered = (): MetricRow[] => db.all("metrics").sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

export interface StatAt {
  metric_id: number;
  name: string;
  unit: string;
  decimals: number;
  value: number | null;
  date: string | null;
  offset_days: number | null;
  offset_label: string | null;
  first_value: number | null;
  change_since_first: number | null;
}

export function statsAt(target: string, windowDays: number, opts: { firstDate?: string | null; metricIds?: number[] | null } = {}): StatAt[] {
  let ms = metricsOrdered();
  if (opts.metricIds && opts.metricIds.length) {
    const want = new Set(opts.metricIds);
    ms = ms.filter((m) => want.has(m.id));
  }
  return ms.map((m) => {
    const s = series(m.id);
    const hit = nearest(s, target, windowDays);
    const first = opts.firstDate ? nearest(s, opts.firstDate, windowDays) : null;
    return {
      metric_id: m.id,
      name: m.name,
      unit: m.unit,
      decimals: m.decimals,
      value: hit ? hit.value : null,
      date: hit ? hit.date : null,
      offset_days: hit ? hit.offset_days : null,
      offset_label: hit ? offsetLabel(hit.offset_days) : null,
      first_value: first ? first.value : null,
      change_since_first: hit && first ? round4(hit.value - first.value) : null,
    };
  });
}

/**
 * stats_at for many dates with each metric series loaded once (viewer sequences). `dates` are
 * "YYYY-MM-DD" (or ISO datetimes; the date part is used). Metrics without a match are left out.
 */
export function statsForDates(dates: string[], windowDays: number, firstDate: string | null): StatAt[][] {
  const metrics = metricsOrdered();
  const ser = new Map(metrics.map((m) => [m.id, series(m.id)]));
  const firsts = new Map(metrics.map((m) => [m.id, firstDate ? nearest(ser.get(m.id)!, firstDate, windowDays) : null]));
  return dates.map((t) => {
    const row: StatAt[] = [];
    for (const m of metrics) {
      const hit = nearest(ser.get(m.id)!, t, windowDays);
      if (!hit) continue;
      const f = firsts.get(m.id);
      row.push({
        metric_id: m.id,
        name: m.name,
        unit: m.unit,
        decimals: m.decimals,
        value: hit.value,
        date: hit.date,
        offset_days: hit.offset_days,
        offset_label: offsetLabel(hit.offset_days),
        first_value: f ? f.value : null,
        change_since_first: f ? round4(hit.value - f.value) : null,
      });
    }
    return row;
  });
}

// ----------------------------------------------------------------------------- units

export function convertWeight(value: number, from: string, to: string): number {
  if (from === to) return value;
  if (from === "kg" && to === "lb") return value * LB_PER_KG;
  if (from === "lb" && to === "kg") return value / LB_PER_KG;
  throw new Error(`cannot convert ${from} to ${to}`);
}

/** Python's round(x, n) (banker's rounding is irrelevant at this precision). */
const roundN = (x: number, n: number) => Math.round(x * 10 ** n) / 10 ** n;

/** Convert every weight-kind metric to `unit`. Returns the number of entries converted. */
export function setWeightUnits(unit: string): number {
  let n = 0;
  for (const m of db.where("metrics", (x) => x.kind === "weight")) {
    if (m.unit === unit || !["lb", "kg"].includes(m.unit)) continue;
    for (const e of db.where("metric_entries", (x) => x.metric_id === m.id)) {
      e.value = roundN(convertWeight(e.value, m.unit, unit), 3);
      db.put("metric_entries", e);
      n++;
    }
    m.unit = unit;
    db.put("metrics", m);
  }
  return n;
}

// ----------------------------------------------------------------------------- CSV: dialect sniffing + reader

interface Dialect {
  delimiter: string;
  quotechar: string;
  doublequote: boolean;
  skipinitialspace: boolean;
}
const EXCEL: Dialect = { delimiter: ",", quotechar: '"', doublequote: true, skipinitialspace: false };
const PREFERRED = [",", "\t", ";", " ", ":"];

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const countOf = (s: string, sub: string) => (sub ? s.split(sub).length - 1 : 0);

function guessQuoteAndDelimiter(data: string, delimiters: string): Dialect | null {
  const W = String.raw`[^\p{L}\p{N}_\n"']`;
  const res = [
    new RegExp(String.raw`(?<delim>${W})(?<space> ?)(?<quote>["']).*?\k<quote>\k<delim>`, "gsmu"),
    new RegExp(String.raw`(?:^|\n)(?<quote>["']).*?\k<quote>(?<delim>${W})(?<space> ?)`, "gsmu"),
    new RegExp(String.raw`(?<delim>${W})(?<space> ?)(?<quote>["']).*?\k<quote>(?:$|\n)`, "gsmu"),
    new RegExp(String.raw`(?:^|\n)(?<quote>["']).*?\k<quote>(?:$|\n)`, "gsmu"),
  ];
  let matches: RegExpMatchArray[] = [];
  for (const re of res) {
    matches = [...data.matchAll(re)];
    if (matches.length) break;
  }
  if (!matches.length) return null;
  const quotes = new Map<string, number>();
  const delims = new Map<string, number>();
  let spaces = 0;
  for (const m of matches) {
    const g = m.groups ?? {};
    if (g.quote) quotes.set(g.quote, (quotes.get(g.quote) ?? 0) + 1);
    if (!("delim" in g)) continue;
    if (g.delim && delimiters.includes(g.delim)) delims.set(g.delim, (delims.get(g.delim) ?? 0) + 1);
    if (!("space" in g)) continue;
    if (g.space) spaces++;
  }
  const maxKey = (m: Map<string, number>) => {
    let bk = "";
    let bv = -1;
    for (const [k, v] of m) if (v > bv) [bk, bv] = [k, v];
    return bk;
  };
  const quotechar = maxKey(quotes);
  let delim = "";
  let skip = false;
  if (delims.size) {
    delim = maxKey(delims);
    skip = delims.get(delim) === spaces;
    if (delim === "\n") delim = "";
  }
  if (!delim) return null; // the caller then guesses the delimiter from frequencies
  const dq = new RegExp(
    String.raw`((${escRe(delim)})|^)\W*${escRe(quotechar)}[^${escRe(delim)}\n]*${escRe(quotechar)}[^${escRe(delim)}\n]*${escRe(quotechar)}\W*((${escRe(delim)})|$)`,
    "m",
  );
  return { delimiter: delim, quotechar: quotechar || '"', doublequote: dq.test(data), skipinitialspace: skip };
}

function guessDelimiter(sample: string, delimiters: string): { delimiter: string; skip: boolean } | null {
  const data = sample.split("\n").filter((l) => l !== "");
  const chunk = Math.min(10, data.length);
  let iteration = 0;
  const charFrequency = new Map<string, Map<number, number>>();
  const modes = new Map<string, [number, number]>();
  const delims = new Map<string, [number, number]>();
  let start = 0;
  let end = chunk;
  const skipFor = (d: string) => countOf(data[0], d) === countOf(data[0], d + " ");
  while (start < data.length) {
    iteration++;
    for (const line of data.slice(start, end)) {
      for (const ch of delimiters) {
        const meta = charFrequency.get(ch) ?? new Map<number, number>();
        const f = countOf(line, ch);
        meta.set(f, (meta.get(f) ?? 0) + 1);
        charFrequency.set(ch, meta);
      }
    }
    for (const [ch, meta] of charFrequency) {
      const items = [...meta.entries()];
      if (items.length === 1 && items[0][0] === 0) continue;
      if (items.length > 1) {
        let mi = 0;
        for (let i = 1; i < items.length; i++) if (items[i][1] > items[mi][1]) mi = i;
        const mode = items[mi];
        const rest = items.filter((_, i) => i !== mi).reduce((a, it) => a + it[1], 0);
        modes.set(ch, [mode[0], mode[1] - rest]);
      } else modes.set(ch, items[0]);
    }
    const total = Math.min(chunk * iteration, data.length);
    let consistency = 1.0;
    while (delims.size === 0 && consistency >= 0.9) {
      for (const [k, v] of modes) if (v[0] > 0 && v[1] > 0 && v[1] / total >= consistency && delimiters.includes(k)) delims.set(k, v);
      consistency -= 0.01;
    }
    if (delims.size === 1) {
      const d = [...delims.keys()][0];
      return { delimiter: d, skip: skipFor(d) };
    }
    start = end;
    end += chunk;
  }
  if (!delims.size) return null;
  for (const d of PREFERRED) if (delims.has(d)) return { delimiter: d, skip: skipFor(d) };
  const items = [...delims.entries()].sort((a, b) => a[1][0] - b[1][0] || a[1][1] - b[1][1] || (a[0] < b[0] ? -1 : 1));
  const d = items[items.length - 1][0];
  return { delimiter: d, skip: skipFor(d) };
}

/** csv.Sniffer().sniff(sample, delimiters=",;\t"), falling back to the excel dialect. */
export function sniffDialect(sample: string, delimiters = ",;\t"): Dialect {
  const q = guessQuoteAndDelimiter(sample, delimiters);
  if (q) return q;
  const g = guessDelimiter(sample, delimiters);
  if (!g) return EXCEL;
  return { delimiter: g.delimiter, quotechar: '"', doublequote: false, skipinitialspace: g.skip };
}

/** Python's csv.reader (QUOTE_MINIMAL, non-strict). Blank lines give []. */
export function readCsv(text: string, d: Dialect): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let state: "start_record" | "start_field" | "in_field" | "in_quoted" | "quote_in_quoted" = "start_record";
  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    rows.push(row);
    row = [];
  };
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text[i] : null; // null = end of input
    switch (state) {
      case "start_record":
      case "start_field":
        if (state === "start_record") {
          if (c === null) return rows;
          if (c === "\n" || c === "\r") {
            rows.push([]);
            if (c === "\r" && text[i + 1] === "\n") i++;
            break;
          }
        }
        if (c === null || c === "\n" || c === "\r") {
          endField();
          endRow();
          if (c === "\r" && text[i + 1] === "\n") i++;
          state = "start_record";
        } else if (c === d.quotechar) state = "in_quoted";
        else if (c === " " && d.skipinitialspace) {
          /* skip */
        } else if (c === d.delimiter) {
          endField();
          state = "start_field";
        } else {
          field += c;
          state = "in_field";
        }
        break;
      case "in_field":
        if (c === null || c === "\n" || c === "\r") {
          endField();
          endRow();
          if (c === "\r" && text[i + 1] === "\n") i++;
          state = "start_record";
        } else if (c === d.delimiter) {
          endField();
          state = "start_field";
        } else field += c;
        break;
      case "in_quoted":
        if (c === null) {
          endField();
          endRow();
          return rows;
        }
        if (c === d.quotechar) state = d.doublequote ? "quote_in_quoted" : "in_field";
        else field += c;
        break;
      case "quote_in_quoted":
        if (c === d.quotechar) {
          field += c;
          state = "in_quoted";
        } else if (c === d.delimiter) {
          endField();
          state = "start_field";
        } else if (c === null || c === "\n" || c === "\r") {
          endField();
          endRow();
          if (c === "\r" && text[i + 1] === "\n") i++;
          state = "start_record";
        } else {
          field += c;
          state = "in_field";
        }
        break;
    }
  }
  return rows;
}

// ----------------------------------------------------------------------------- CSV: parsing

const pad = (n: number) => String(n).padStart(2, "0");

function ymd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1) return null;
  if (d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  if (y < 1 || y > 9999) return null;
  return `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`;
}

const timeOk = (h?: string, mi?: string, s?: string) =>
  (h === undefined || +h <= 23) && (mi === undefined || +mi <= 59) && (s === undefined || +s <= 59);

// strptime formats, in the desktop's order: %Y-%m-%d, %Y/%m/%d, %m/%d/%Y, %m/%d/%y,
// %Y-%m-%d %H:%M, %Y-%m-%d %H:%M:%S, %Y-%m-%dT%H:%M:%S, %d.%m.%Y
const D2 = String.raw`(\d{1,2})`;
const DATE_FORMATS: [RegExp, (m: RegExpExecArray) => string | null][] = [
  [new RegExp(`^(\\d{4})-${D2}-${D2}$`), (m) => ymd(+m[1], +m[2], +m[3])],
  [new RegExp(`^(\\d{4})/${D2}/${D2}$`), (m) => ymd(+m[1], +m[2], +m[3])],
  [new RegExp(`^${D2}/${D2}/(\\d{4})$`), (m) => ymd(+m[3], +m[1], +m[2])],
  [new RegExp(`^${D2}/${D2}/(\\d{2})$`), (m) => ymd(+m[3] <= 68 ? 2000 + +m[3] : 1900 + +m[3], +m[1], +m[2])],
  [new RegExp(`^(\\d{4})-${D2}-${D2} ${D2}:${D2}$`), (m) => (timeOk(m[4], m[5]) ? ymd(+m[1], +m[2], +m[3]) : null)],
  [new RegExp(`^(\\d{4})-${D2}-${D2} ${D2}:${D2}:${D2}$`), (m) => (timeOk(m[4], m[5], m[6]) ? ymd(+m[1], +m[2], +m[3]) : null)],
  [new RegExp(`^(\\d{4})-${D2}-${D2}T${D2}:${D2}:${D2}$`), (m) => (timeOk(m[4], m[5], m[6]) ? ymd(+m[1], +m[2], +m[3]) : null)],
  [new RegExp(`^${D2}\\.${D2}\\.(\\d{4})$`), (m) => ymd(+m[3], +m[2], +m[1])],
];

export function parseDate(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  for (const [re, f] of DATE_FORMATS) {
    const m = re.exec(s);
    if (m) {
      const d = f(m);
      if (d) return d;
    }
  }
  return null;
}

const NUM = /^\s*([-+]?\d+(?:[.,]\d+)?)\s*([a-zA-Z%]*)\s*$/;
export function parseValue(raw: string | null | undefined): number | null {
  const m = NUM.exec(raw ?? "");
  if (!m) return null;
  return parseFloat(m[1].replace(",", "."));
}

/** Python repr() of a string (for error messages identical to the desktop's). */
export function pyRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of s) {
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += "\\" + q;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return q + out + q;
}

export interface CsvRow {
  line: number;
  date: string;
  metric: string;
  value: number;
  note: string | null;
}
export interface CsvError {
  line: number;
  error: string;
  raw?: string;
}
export interface CsvResult {
  format: string;
  rows: CsvRow[];
  errors: CsvError[];
  new_metrics: string[];
  inserted: number;
  updated: number;
}

export function csvResultDict(r: CsvResult, preview = 50) {
  return {
    format: r.format,
    rows: r.rows.length,
    preview: r.rows.slice(0, preview),
    errors: r.errors.slice(0, 200),
    error_count: r.errors.length,
    new_metrics: r.new_metrics,
    inserted: r.inserted,
    updated: r.updated,
  };
}

export function parseCsv(text: string): CsvResult {
  const res: CsvResult = { format: "unknown", rows: [], errors: [], new_metrics: [], inserted: 0, updated: 0 };
  text = text.replace(/^﻿+/, "");
  const dialect = sniffDialect(text.slice(0, 4096));
  const all = readCsv(text, dialect);
  if (!all.length) {
    res.errors.push({ line: 1, error: "empty file" });
    return res;
  }
  const header = all[0].map((h) => h.trim());
  const reader = all.slice(1);
  const low = header.map((h) => h.toLowerCase());
  if (!low.includes("date")) {
    res.errors.push({ line: 1, error: "header needs a 'date' column" });
    return res;
  }
  const di = low.indexOf("date");
  const ni = low.includes("note") ? low.indexOf("note") : null;
  const isBlank = (row: string[]) => !row.some((c) => c.trim());
  if (low.includes("metric") && low.includes("value")) {
    res.format = "long";
    const mi = low.indexOf("metric");
    const vi = low.indexOf("value");
    reader.forEach((row, k) => {
      const line = k + 2;
      if (isBlank(row)) return;
      if (di >= row.length || mi >= row.length || vi >= row.length) {
        res.errors.push({ line, error: "missing columns", raw: row.join(",") });
        return;
      }
      const d = parseDate(row[di]);
      const name = row[mi].trim();
      const v = parseValue(row[vi]);
      if (d === null) res.errors.push({ line, error: `bad date ${pyRepr(row[di])}`, raw: row.join(",") });
      else if (!name) res.errors.push({ line, error: "empty metric name", raw: row.join(",") });
      else if (v === null) res.errors.push({ line, error: `bad value ${pyRepr(row[vi])}`, raw: row.join(",") });
      else {
        const note = ni !== null && ni < row.length && row[ni].trim() ? row[ni].trim() : null;
        res.rows.push({ line, date: d, metric: name, value: v, note });
      }
    });
  } else {
    res.format = "wide";
    const cols = header.map((h, i) => [i, h] as [number, string]).filter(([i, h]) => i !== di && h && h.toLowerCase() !== "note");
    reader.forEach((row, k) => {
      const line = k + 2;
      if (isBlank(row)) return;
      const d = di < row.length ? parseDate(row[di]) : null;
      if (d === null) {
        res.errors.push({ line, error: `bad date ${pyRepr(di < row.length ? row[di] : "")}`, raw: row.join(",") });
        return;
      }
      const note = ni !== null && ni < row.length && row[ni].trim() ? row[ni].trim() : null;
      for (const [i, name] of cols) {
        const cell = i < row.length ? row[i].trim() : "";
        if (!cell) continue;
        const v = parseValue(cell);
        if (v === null) {
          res.errors.push({ line, error: `bad value ${pyRepr(cell)} for ${name}`, raw: row.join(",") });
          continue;
        }
        res.rows.push({ line, date: d, metric: name, value: v, note });
      }
    });
  }
  return res;
}

/** 'Weight (lb)' -> ['Weight', 'lb']. */
export function stripUnit(name: string): [string, string] {
  const m = /^(.*?)\s*\(([^)]*)\)\s*$/s.exec(name);
  return m ? [m[1].trim(), m[2].trim()] : [name.trim(), ""];
}

export function importCsv(text: string, opts: { dryRun: boolean }): CsvResult {
  const res = parseCsv(text);
  const known = new Map(db.all("metrics").map((m) => [m.name.toLowerCase(), m]));
  const fresh = new Map<string, Omit<MetricRow, "id">>();
  for (const r of res.rows) {
    const [base, unit] = stripUnit(r.metric);
    const key = base.toLowerCase();
    r.metric = base;
    if (!known.has(key) && !fresh.has(key)) {
      const preset = PRESETS.find((p) => p.name.toLowerCase() === key);
      fresh.set(key, {
        name: base,
        unit: unit || (preset ? preset.unit : ""),
        kind: preset ? preset.kind : "custom",
        decimals: preset ? preset.decimals : 1,
        sort_order: known.size + fresh.size,
        is_builtin: false,
      });
    }
  }
  res.new_metrics = [...fresh.values()].map((m) => m.name);
  const pairs = new Set<string>();
  if (!opts.dryRun) for (const [k, m] of fresh) known.set(k, db.insert("metrics", m));
  for (const r of res.rows) {
    const m = known.get(r.metric.toLowerCase());
    if (!m) {
      res.inserted++; // dry run: the metric would be created
      continue;
    }
    const row = db.first("metric_entries", (e) => e.metric_id === m.id && e.date === r.date);
    const pk = `${m.id}|${r.date}`;
    if (!row && !pairs.has(pk)) {
      res.inserted++;
      pairs.add(pk);
      if (!opts.dryRun) db.insert("metric_entries", { metric_id: m.id, date: r.date, value: r.value, note: r.note });
    } else {
      res.updated++;
      if (!opts.dryRun && row) {
        row.value = r.value;
        row.note = r.note || row.note;
        db.put("metric_entries", row);
      }
    }
  }
  return res;
}

export const SAMPLE_CSV_LONG = `date,metric,value,note
2024-01-01,Weight,182.4,morning fasted
2024-01-08,Weight,181.0,
2024-01-01,Body fat,15.2,
2024-01-15,Waist,33.5,at navel
`;

export const SAMPLE_CSV_WIDE = `date,Weight,Body fat,Waist,note
2024-01-01,182.4,15.2,33.5,morning fasted
2024-01-08,181.0,,,
2024-01-15,180.2,14.8,33.1,
`;
