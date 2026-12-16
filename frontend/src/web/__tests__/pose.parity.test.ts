/**
 * Parity with the desktop app on a real library. Fixtures: scripts/parity/dump_fixtures.py.
 *   PL_PARITY_DIR=<fixture dir> npx vitest run src/web/__tests__/pose.parity.test.ts
 * Skipped when PL_PARITY_DIR is not set. Prints the agreement numbers.
 */
import { inflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { haveFixtures, loadLibrary, readJson } from "./pose.fixture";
import { db } from "../db";
import { loadSettings } from "../settings";
import { compute } from "../services/features";
import { predictRules, ruleScores } from "../services/classify";
import { cluster, distanceMatrix, loadPoints, physiqueIds } from "../services/grouping";
import { categoryContext, jointMatch, pickDefaultReference, residuals, solve } from "../services/align";
import { loadForPhoto, loadRaw, pointsDict } from "../services/landmarks";
import { measure, type BoolMask } from "../services/measure";

interface Expected {
  features: Record<string, number[]>;
  rule_scores: Record<string, Record<string, number>>;
  rule_cats_by_key: Record<string, number>;
  rule_predictions: Record<string, [number, number]>;
  grouping: {
    clamp: number;
    threshold: number;
    min_size: number;
    ids: number[];
    groups: { members: number[]; medoid: number; spread: number }[];
    ungrouped: number[];
    d_sample: [number, number, number][];
    d_row0: number[];
    assign_new: Record<string, [number, number | null]>;
  };
  align: {
    canvas: [number, number];
    clamp: number;
    solves: Record<string, { cat: number; ref: number; scale: number; rotation_deg: number; tx: number; ty: number; flags: Record<string, unknown>; basis: string; resid: number; joints: number | null }>;
    picks: Record<string, number | null>;
  };
  measure: Record<string, { torso_px: number | null; items: Record<string, unknown>; reason?: string }>;
}

let E: Expected;
const pct = (a: number, b: number) => (b ? ((100 * a) / b).toFixed(2) : "n/a") + "%";

describe.skipIf(!haveFixtures)("desktop parity", () => {
  beforeAll(async () => {
    await loadLibrary();
    E = readJson<Expected>("expected.json");
  }, 120_000);

  it("(a) feature vectors", () => {
    let same = 0;
    let n = 0;
    let maxd = 0;
    for (const [pid, vec] of Object.entries(E.features)) {
      const p = db.get("photos", Number(pid))!;
      const v = compute(loadForPhoto(p));
      n++;
      if (!v) continue;
      let d = 0;
      v.forEach((x, i) => (d = Math.max(d, Math.abs(x - vec[i]))));
      maxd = Math.max(maxd, d);
      if (d === 0) same++;
    }
    console.log(`[parity a] features: ${same}/${n} vectors bit-identical (${pct(same, n)}), max |diff| ${maxd}`);
    expect(maxd).toBeLessThanOrEqual(1e-5);
  });

  it("(e) rule scores and rule predictions", () => {
    const catsByKey = new Map(Object.entries(E.rule_cats_by_key));
    let maxd = 0;
    let samePred = 0;
    let n = 0;
    for (const [pid, vec] of Object.entries(E.features)) {
      const sc = ruleScores(vec);
      for (const [k, v] of Object.entries(E.rule_scores[pid])) maxd = Math.max(maxd, Math.abs(sc[k] - v));
      const pr = predictRules(vec, catsByKey);
      const [ec, econf] = E.rule_predictions[pid];
      n++;
      if (pr.category_id === ec && pr.confidence === econf) samePred++;
    }
    console.log(`[parity e] rule scores max |diff| ${maxd.toExponential(2)}; predictions identical ${samePred}/${n} (${pct(samePred, n)})`);
    expect(maxd).toBeLessThan(1e-9);
    expect(samePred).toBe(n);
  });

  it("(b) automatic grouping", async () => {
    const G = E.grouping;
    const ids = physiqueIds();
    const ps = loadPoints(ids);
    expect(ps.ids).toEqual(G.ids);
    const t0 = performance.now();
    const D = await distanceMatrix(ps, G.clamp);
    const tD = performance.now() - t0;
    const n = ps.ids.length;
    let maxd = 0;
    let bit = 0;
    for (const [i, j, v] of G.d_sample) {
      const d = Math.abs(D[i * n + j] - v);
      maxd = Math.max(maxd, d);
      if (d === 0) bit++;
    }
    G.d_row0.forEach((v, j) => (maxd = Math.max(maxd, Math.abs(D[j] - v))));
    const t1 = performance.now();
    const { groups, ungrouped } = cluster(ps, D, G.threshold, G.min_size);
    const tC = performance.now() - t1;
    console.log(
      `[parity b] ${n} photos: distance matrix ${tD.toFixed(0)} ms, clustering ${tC.toFixed(0)} ms; ` +
        `D max |diff| ${maxd.toExponential(2)}, ${bit}/${G.d_sample.length} sampled entries bit-identical`,
    );
    // 1. same clustering as the desktop's Python (scipy) on the same landmarks
    const key = (g: { members: number[]; medoid: number }) => `${g.medoid}:${[...g.members].sort((a, b) => a - b).join(",")}`;
    const mine = groups.map(key);
    const theirs = G.groups.map(key);
    const sameGroups = theirs.filter((k) => mine.includes(k)).length;
    let spreadD = 0;
    groups.forEach((g, i) => G.groups[i] && (spreadD = Math.max(spreadD, Math.abs(g.spread - G.groups[i].spread))));
    console.log(
      `[parity b] vs Python scipy: ${groups.length} groups (Python ${G.groups.length}), ${sameGroups} identical (members + medoid), ` +
        `ungrouped ${ungrouped.length} (Python ${G.ungrouped.length}), spread max |diff| ${spreadD.toExponential(2)}`,
    );
    // 2. vs the desktop's stored assignments (photos placed by grouping)
    const groupOf = new Map<number, number>();
    groups.forEach((g, gi) => g.members.forEach((pid) => groupOf.set(pid, gi)));
    const other = db.first("categories", (c) => c.rule_key === "other")!.id;
    const grouped = db.all("photos").filter((p) => p.pose_source === "group");
    // map each of my groups to the desktop category holding most of its members
    const mapTo = new Map<number, number>();
    groups.forEach((g, gi) => {
      const votes = new Map<number, number>();
      for (const pid of g.members) {
        const c = db.get("photos", pid)!.pose_category_id!;
        votes.set(c, (votes.get(c) ?? 0) + 1);
      }
      mapTo.set(gi, [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    });
    let agree = 0;
    const off: number[] = [];
    for (const p of grouped) {
      const gi = groupOf.get(p.id);
      const mineCat = gi === undefined ? other : mapTo.get(gi)!;
      if (mineCat === p.pose_category_id) agree++;
      else off.push(p.id);
    }
    const manual = db.count("photos", (p) => p.pose_source === "manual");
    console.log(
      `[parity b] vs desktop DB: ${agree}/${grouped.length} photos with pose_source "group" in the same group (${pct(agree, grouped.length)}); ` +
        `${manual} manual photos not compared; differing: ${off.slice(0, 30).join(",")}${off.length > 30 ? ",..." : ""}`,
    );
    expect(sameGroups).toBe(G.groups.length);
  }, 300_000);

  it("(c) alignment transforms", () => {
    const S = E.align;
    const settings = loadSettings();
    expect(settings.rotation_clamp_deg).toBe(S.clamp);
    let n = 0;
    let maxPy = { s: 0, r: 0, t: 0 };
    let maxDb = { s: 0, r: 0, t: 0 };
    let dbN = 0;
    let flagsSame = 0;
    const ctxs = new Map<number, ReturnType<typeof categoryContext>>();
    for (const [pidS, e] of Object.entries(S.solves)) {
      const pid = Number(pidS);
      const p = db.get("photos", pid)!;
      const cat = db.get("categories", e.cat)!;
      if (!ctxs.has(cat.id)) ctxs.set(cat.id, categoryContext(cat, settings, { autoPick: false }));
      const cc = ctxs.get(cat.id)!;
      const pts = pointsDict(loadForPhoto(p));
      const [tr, flags] = solve(pts, cc.target, cat, settings.rotation_clamp_deg);
      n++;
      maxPy = {
        s: Math.max(maxPy.s, Math.abs(tr.scale - e.scale) / e.scale),
        r: Math.max(maxPy.r, Math.abs(tr.rotation_deg - e.rotation_deg)),
        t: Math.max(maxPy.t, Math.abs(tr.tx - e.tx), Math.abs(tr.ty - e.ty)),
      };
      if (JSON.stringify(flags) === JSON.stringify(e.flags)) flagsSame++;
      const r = residuals(pts, tr, cc.target, cat.anchor_mode);
      expect(Math.abs(r.mean - e.resid)).toBeLessThan(1e-6);
      const j = jointMatch(pts, tr, cc.target);
      expect(j === null ? null : Math.round(j * 1e6)).toEqual(e.joints === null ? null : Math.round(e.joints * 1e6));
      const a = db.get("alignments", pid)!;
      if (a.reference_photo_id === cc.reference.id && a.pose_category_id === cat.id && !a.stale) {
        dbN++;
        maxDb = {
          s: Math.max(maxDb.s, Math.abs(tr.scale - a.scale) / a.scale),
          r: Math.max(maxDb.r, Math.abs(tr.rotation_deg - a.rotation_deg)),
          t: Math.max(maxDb.t, Math.abs(tr.tx - a.tx), Math.abs(tr.ty - a.ty)),
        };
      }
    }
    console.log(
      `[parity c] ${n} auto alignments vs Python solve(): max rel scale diff ${maxPy.s.toExponential(2)}, rotation ${maxPy.r.toExponential(2)} deg, ` +
        `translation ${maxPy.t.toExponential(2)} px; flags identical ${flagsSame}/${n}`,
    );
    console.log(
      `[parity c] ${dbN} vs stored alignments table: max rel scale diff ${maxDb.s.toExponential(2)}, rotation ${maxDb.r.toExponential(2)} deg, translation ${maxDb.t.toExponential(2)} px`,
    );
    expect(maxPy.s).toBeLessThan(1e-9);
    expect(maxPy.t).toBeLessThan(1e-6);
    expect(flagsSame).toBe(n);
    // best-fit reference choice
    let same = 0;
    let total = 0;
    for (const [cid, want] of Object.entries(S.picks)) {
      const cat = db.get("categories", Number(cid))!;
      const got = pickDefaultReference(cat, settings.rotation_clamp_deg)?.id ?? null;
      total++;
      if (got === want) same++;
    }
    console.log(`[parity c] best-fit reference pick identical for ${same}/${total} categories`);
    expect(same).toBe(total);
  }, 120_000);

  it("(d) body measurements from the stored masks", () => {
    const masks = readJson<Record<string, { w: number; h: number; bits: string }>>("masks.json");
    let n = 0;
    let samePy = 0;
    let sameDb = 0;
    let dbN = 0;
    const diffs: number[] = [];
    for (const [pid, m] of Object.entries(masks)) {
      const packed = inflateSync(Buffer.from(m.bits, "base64"));
      const data = new Uint8Array(m.w * m.h);
      for (let i = 0; i < data.length; i++) data[i] = (packed[i >> 3] >> (7 - (i & 7))) & 1;
      const mask: BoolMask = { data, width: m.w, height: m.h };
      const raw = loadRaw(Number(pid))!;
      const res = measure(pointsDict(raw), mask, raw.image_w, raw.image_h);
      const exp = E.measure[pid];
      n++;
      const norm = (r: { torso_px: number | null; items: Record<string, unknown>; reason?: string }) => JSON.stringify({ t: r.torso_px, i: r.reason ? {} : r.items, r: r.reason ?? null });
      if (norm(res) === norm(exp)) samePy++;
      else diffs.push(Number(pid));
      const stored = db.get("measurements", Number(pid));
      if (stored && stored.version === 4) {
        dbN++;
        const mine = res.reason ? { reason: res.reason } : res.items;
        if (JSON.stringify(sortKeys(mine)) === JSON.stringify(sortKeys(stored.data))) sameDb++;
      }
    }
    console.log(
      `[parity d] measurements: ${samePy}/${n} photos identical to Python measure() (${pct(samePy, n)}); ` +
        `${sameDb}/${dbN} identical to the stored photo_measurements rows${diffs.length ? `; differing: ${diffs.slice(0, 20).join(",")}` : ""}`,
    );
    expect(samePy / n).toBeGreaterThan(0.99);
  }, 300_000);
});

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}

describe.skipIf(!haveFixtures)("routes and jobs on the desktop library", () => {
  beforeAll(async () => {
    await loadLibrary();
    await import("../modules");
  }, 120_000);

  const call = async (method: string, url: string, body: unknown = null) => {
    const { handle } = await import("../router");
    const r = await handle(method, url, new Headers(), body);
    return { status: r.status, json: typeof r.body === "string" ? JSON.parse(r.body) : r.body };
  };

  it("viewer sequence, eval, onboarding, measurements, grouping preview", async () => {
    const seq = await call("GET", "/poses/126/sequence");
    expect(seq.status).toBe(200);
    expect(seq.json.frames.length).toBeGreaterThan(100);
    expect(seq.json.frames[0].aligned_url).toMatch(/\/api\/photos\/\d+\/aligned\?v=\d+/);
    const withDiff = seq.json.frames.filter((f: { pose_diff_pct: number | null }) => f.pose_diff_pct !== null).length;
    console.log(`[routes] sequence of Group 1: ${seq.json.frames.length} frames, ${seq.json.unaligned} unaligned, ${withDiff} with pose_diff_pct`);
    const ev = await call("GET", "/poses/126/eval");
    expect(ev.status).toBe(200);
    console.log(`[routes] eval Group 1: n=${ev.json.n}, mean ${ev.json.summary.mean.mean_px}px, joints p95 ${ev.json.summary.joints.p95_px}px`);
    const ob = await call("GET", "/onboarding");
    expect(ob.json.stage).toBe("done");
    const sm = await call("GET", "/measurements/summary");
    expect(sm.json.map((r: { name: string }) => r.name)).toEqual(["shoulders", "lats", "waist", "vtaper", "arm", "forearm"]);
    const se = await call("GET", "/measurements/series?name=shoulders&pose_id=126");
    expect(se.status).toBe(200);
    const pv = await call("GET", "/grouping/preview?threshold=0.162&min_size=20");
    expect(pv.status).toBe(200);
    expect(pv.json.groups.length).toBe(E.grouping.groups.length);
    expect(pv.json.ungrouped).toBe(E.grouping.ungrouped.length);
    const ctx = await call("GET", "/alignments/500/context");
    expect([200, 409, 422]).toContain(ctx.status);
  }, 120_000);

  it("assign_new puts a photo back into its group", async () => {
    const { assignNew } = await import("../services/grouping");
    const sample = db.all("photos").filter((p) => p.pose_source === "group").slice(0, 200);
    for (const p of sample) p.pose_source = "none";
    const counts = await assignNew(sample.map((p) => p.id));
    let maxConfidenceDiff = 0;
    let grouped = 0;
    const otherId = db.first("categories", (c) => c.rule_key === "other")!.id;
    for (const p of sample) {
      const [categoryId, confidence] = E.grouping.assign_new[String(p.id)];
      expect(p.pose_category_id).toBe(categoryId);
      if (confidence === null) {
        expect(p.pose_confidence).toBeNull();
      } else {
        expect(p.pose_confidence).not.toBeNull();
        maxConfidenceDiff = Math.max(maxConfidenceDiff, Math.abs(p.pose_confidence! - confidence));
      }
      if (categoryId !== otherId) grouped++;
    }
    console.log(
      `[jobs] assign_new on ${sample.length} real photos: exact desktop categories; max confidence delta ${maxConfidenceDiff} (${counts.grouped} grouped, ${counts.ungrouped} ungrouped)`,
    );
    expect(counts.grouped).toBe(grouped);
    expect(maxConfidenceDiff).toBeLessThanOrEqual(1e-12);
  });

  it("group_poses (apply) rebuilds the same 12 groups", async () => {
    const { apply } = await import("../services/grouping");
    const res = await apply(E.grouping.threshold, E.grouping.min_size);
    expect(res.groups).toBe(E.grouping.groups.length);
    const cats = db.all("categories");
    expect(cats.length).toBe(E.grouping.groups.length + 1);
    for (const g of E.grouping.groups) {
      const c = cats.find((x) => x.reference_photo_id === g.medoid)!;
      expect(c).toBeTruthy();
      for (const pid of g.members) {
        const p = db.get("photos", pid)!;
        if (p.pose_source !== "manual") expect(p.pose_category_id).toBe(c.id);
      }
    }
    expect(db.all("alignments").every((a) => a.stale)).toBe(true);
  });
});
