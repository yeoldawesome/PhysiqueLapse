/** The fast grouping paths give bit-identical results to the straightforward ones. */
import { describe, expect, it } from "vitest";
import { averageLinkage, averageLinkageReference, cluster, distanceMatrixReference, distanceMatrixSingle, poseSetFrom } from "../services/grouping";
import { JOINTS } from "../services/group_kernel";
import type { PointsDict } from "../services/landmarks";

let seed = 7;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

const TEMPLATE: Record<string, [number, number]> = {
  nose: [500, 300], left_eye: [520, 280], right_eye: [480, 280], left_ear: [540, 290], right_ear: [460, 290],
  left_shoulder: [600, 450], right_shoulder: [400, 450], left_elbow: [650, 600], right_elbow: [350, 600],
  left_wrist: [660, 750], right_wrist: [340, 750], left_hip: [570, 800], right_hip: [430, 800],
};

function pose(kind: number): PointsDict {
  const pts: PointsDict = {};
  const rot = gauss() * 0.15;
  const s = 0.8 + rnd() * 0.5;
  const c = Math.cos(rot);
  const sn = Math.sin(rot);
  for (const name of JOINTS) {
    const [x, y] = TEMPLATE[name];
    const dx = (x - 500) * s;
    const dy = (y - 500) * s;
    let vis = 0.95;
    if (kind % 7 === 1 && rnd() < 0.3) vis = 0.2; // some joints hidden
    if (kind % 11 === 2 && name.endsWith("hip")) vis = 0.1; // no hips
    pts[name] = {
      name, z: 0, presence: 1, visibility: vis,
      x_px: 500 + c * dx - sn * dy + gauss() * (kind % 3 ? 12 : 40) + (kind % 5 === 0 ? 120 : 0),
      y_px: 500 + sn * dx + c * dy + gauss() * 12,
    } as PointsDict[string];
  }
  if (kind === 13) for (const n of JOINTS) pts[n].x_px = pts[n].y_px = 5; // degenerate: zero torso
  return pts;
}

const bits = (a: Float64Array) => new BigUint64Array(a.buffer, a.byteOffset, a.length);

describe("fast grouping == reference", () => {
  const entries: [number, PointsDict][] = Array.from({ length: 90 }, (_, i) => [i + 1, pose(i)]);
  const ps = poseSetFrom(entries);
  for (const clamp of [8, 45, 180]) {
    it(`distance matrix is bit-identical (clamp ${clamp})`, async () => {
      const ref = distanceMatrixReference(ps, clamp);
      const fast = await distanceMatrixSingle(ps, clamp);
      const a = bits(ref);
      const b = bits(fast);
      let diff = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
      expect(diff).toBe(0);
    });
  }
  it("average linkage matches the condensed-matrix reference, ties included", async () => {
    const D = await distanceMatrixSingle(ps, 45);
    expect(averageLinkage(D, ps.ids.length)).toEqual(averageLinkageReference(D, ps.ids.length));
    // heavy ties: distances on a coarse grid
    const n = 120;
    const T = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) T[i * n + j] = T[j * n + i] = Math.floor(rnd() * 6) / 10;
    expect(averageLinkage(T, n)).toEqual(averageLinkageReference(T, n));
    const g = cluster(ps, D, 0.2, 3);
    expect(g.groups.length + g.ungrouped.length).toBeGreaterThan(0);
  });
});

describe("PoseMatcher", () => {
  it("gives the same distances as the original array implementation", async () => {
    const { PoseMatcher } = await import("../services/classify");
    const dim = 18;
    const examples = Array.from({ length: 150 }, (_, i) => ({
      vector: Array.from({ length: dim }, () => gauss()),
      category_id: [3, 5, 8, 13][i % 4],
      source: "photo" as const,
      ref_id: i,
    }));
    const m = new PoseMatcher(examples as never, 2, null);
    for (let t = 0; t < 40; t++) {
      const vec = Array.from({ length: dim }, () => gauss());
      const got = m.distances(vec);
      // original: X weighted at construction, distance per example, mean of the k smallest per category
      const q = vec.map((v, i) => v * (m.X[0][i] !== 0 && examples[0].vector[i] !== 0 ? m.X[0][i] / examples[0].vector[i] : 1));
      const d = m.X.map((x) => {
        let s = 0;
        for (let i = 0; i < x.length; i++) s += (x[i] - q[i]) ** 2;
        return Math.sqrt(s);
      });
      for (const c of m.categories) {
        const ds = d.filter((_, i) => m.y[i] === c).sort((a, b) => a - b).slice(0, m.k);
        const want = ds.reduce((a, b) => a + b, 0) / ds.length;
        expect(Math.abs(got.get(c)! - want)).toBeLessThan(1e-9);
      }
    }
  });
});
