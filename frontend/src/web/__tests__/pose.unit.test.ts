/** Unit tests for the pose/grouping/alignment math of the web build (no fixtures needed). */
import { describe, expect, it } from "vitest";
import { pyRound, compute, mirror, FEATURE_NAMES } from "../services/features";
import { averageLinkage, flatClusters } from "../services/grouping";
import { fitSimilarity, npSum } from "../services/align";
import { Transform } from "../services/geom";
import { rollingMedian, roundHalfEven, scan } from "../services/measure";
import { LANDMARK_NAMES } from "../services/landmarks";

describe("pyRound", () => {
  it("matches Python round()", () => {
    expect(pyRound(0.125, 2)).toBe(0.12); // exact tie -> even
    expect(pyRound(0.375, 2)).toBe(0.38);
    expect(pyRound(2.675, 2)).toBe(2.67); // binary value is below the tie
    expect(pyRound(-1.5, 0)).toBe(-2);
    expect(pyRound(2.5, 0)).toBe(2);
    expect(pyRound(1.23456789, 5)).toBe(1.23457);
    expect(roundHalfEven(2.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(roundHalfEven(-0.5)).toBe(-0);
  });
});

describe("npSum", () => {
  it("sums like numpy's pairwise summation", () => {
    const a = Array.from({ length: 300 }, (_, i) => Math.sin(i) * 10 ** (i % 7));
    const naive = a.reduce((s, x) => s + x, 0);
    expect(Math.abs(npSum(a) - naive)).toBeLessThan(1e-6 * Math.abs(naive) + 1e-9);
    expect(npSum([1, 2, 3])).toBe(6);
    expect(npSum([])).toBe(0);
  });
});

/** Brute-force UPGMA: repeatedly merge the closest pair (O(n^3)). */
function bruteUpgma(D: Float64Array, n: number): number[] {
  const clusters: number[][] = Array.from({ length: n }, (_, i) => [i]);
  const heights: number[] = [];
  const dist = (a: number[], b: number[]) => {
    let s = 0;
    for (const i of a) for (const j of b) s += D[i * n + j];
    return s / (a.length * b.length);
  };
  while (clusters.length > 1) {
    let best = Infinity;
    let bi = 0;
    let bj = 1;
    for (let i = 0; i < clusters.length; i++)
      for (let j = i + 1; j < clusters.length; j++) {
        const d = dist(clusters[i], clusters[j]);
        if (d < best) [best, bi, bj] = [d, i, j];
      }
    heights.push(best);
    clusters[bi] = [...clusters[bi], ...clusters[bj]];
    clusters.splice(bj, 1);
  }
  return heights.sort((a, b) => a - b);
}

describe("average linkage", () => {
  it("finds the same merge heights as brute-force UPGMA", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const n = 40;
    const P = Array.from({ length: n }, () => [rnd() * 10, rnd() * 10]);
    const D = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) D[i * n + j] = Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1]);
    const Z = averageLinkage(D, n);
    const mine = Z.map((z) => z[2]).sort((a, b) => a - b);
    const ref = bruteUpgma(D, n);
    mine.forEach((h, i) => expect(h).toBeCloseTo(ref[i], 9));
  });

  it("cuts like fcluster(criterion='distance')", () => {
    // two tight pairs far apart, plus a loner
    const pts = [0, 0.1, 5, 5.1, 20];
    const n = pts.length;
    const D = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) D[i * n + j] = Math.abs(pts[i] - pts[j]);
    const labels = flatClusters(averageLinkage(D, n), n, 0.1); // merge height exactly 0.1 is joined (<= t)
    expect(labels[0]).toBe(labels[1]);
    expect(labels[2]).toBe(labels[3]);
    expect(new Set(labels).size).toBe(3);
  });
});

describe("alignment fit", () => {
  it("recovers a similarity transform exactly", () => {
    const tr = new Transform(1.7, 12, 30, -40);
    const src: [number, number][] = [
      [0, 0],
      [100, 10],
      [50, 120],
      [-20, 60],
    ];
    const dst = src.map((p) => tr.apply(p));
    const [fit, free] = fitSimilarity(src, dst, [1, 2, 1, 0.5], 45);
    expect(fit.scale).toBeCloseTo(1.7, 10);
    expect(fit.rotation_deg).toBeCloseTo(12, 10);
    expect(free).toBeCloseTo(12, 10);
    expect(fit.tx).toBeCloseTo(30, 8);
    expect(fit.ty).toBeCloseTo(-40, 8);
    const [clamped] = fitSimilarity(src, dst, [1, 2, 1, 0.5], 5);
    expect(clamped.rotation_deg).toBe(5);
  });
});

describe("features", () => {
  it("mirror swaps sides and signs", () => {
    const pts = LANDMARK_NAMES.map((name, i) => ({ name, x_px: 100 + ((i * 37) % 200), y_px: 50 + ((i * 53) % 400), z: (i % 5) / 10, visibility: 0.9, presence: 0.9 }));
    const v = compute({ model: "t", image_w: 400, image_h: 600, detected: true, num_people: 1, points: pts })!;
    expect(v).toHaveLength(FEATURE_NAMES.length);
    expect(mirror(mirror(v))).toEqual(v);
  });
});

describe("measure helpers", () => {
  it("scans a run across a rectangle", () => {
    const w = 100;
    const h = 50;
    const data = new Uint8Array(w * h);
    for (let y = 10; y < 40; y++) for (let x = 20; x < 80; x++) data[y * w + x] = 1;
    const run = scan({ data, width: w, height: h }, 1, 1, [50, 25], [1, 0], 200)!;
    expect(run.touches_edge).toBe(false);
    expect(run.length).toBeCloseTo(59, 5);
    expect(scan({ data, width: w, height: h }, 1, 1, [5, 5], [1, 0], 200)).toBeNull();
  });

  it("rolling median uses Python's whole-day half window", () => {
    const pts: [string, number][] = [
      ["2026-01-01", 1],
      ["2026-01-02", 5],
      ["2026-01-11", 2],
      ["2026-01-12", 3],
    ];
    // 21 days: date +- timedelta(10.5 days) = +-10 days
    expect(rollingMedian(pts, 21)[0][1]).toBe(2); // 01-01: 01-01, 01-02, 01-11
    expect(rollingMedian(pts, 21)[3][1]).toBe(3); // 01-12: 01-02, 01-11, 01-12
  });
});
