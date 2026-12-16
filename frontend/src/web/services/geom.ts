/** 2-D similarity transforms (from services/align.py), shared by alignment, abs, face and sleeves. */

export type Vec = [number, number];

export const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1]];
export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]];
export const mul = (a: Vec, s: number): Vec => [a[0] * s, a[1] * s];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1];
export const norm = (a: Vec) => Math.hypot(a[0], a[1]);
export const mid = (a: Vec, b: Vec): Vec => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
export const deg = (r: number) => (r * 180) / Math.PI;
export const rad = (d: number) => (d * Math.PI) / 180;
export const angDeg = (v: Vec) => deg(Math.atan2(v[1], v[0]));
export const wrap180 = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;

export interface Pt {
  x_px: number;
  y_px: number;
  visibility: number;
  z?: number;
  presence?: number;
  name?: string;
}
export const xy = (p: Pt): Vec => [p.x_px, p.y_px];

export class Transform {
  constructor(
    public scale: number,
    public rotation_deg: number,
    public tx: number,
    public ty: number,
  ) {}

  /** Linear part [[a, b], [c, d]] = scale * Rot(theta). */
  get M(): [number, number, number, number] {
    const t = rad(this.rotation_deg);
    const c = Math.cos(t) * this.scale;
    const s = Math.sin(t) * this.scale;
    return [c, -s, s, c];
  }

  apply(p: Vec): Vec {
    const [a, b, c, d] = this.M;
    return [a * p[0] + b * p[1] + this.tx, c * p[0] + d * p[1] + this.ty];
  }

  /** cv2-style 2x3 matrix, flattened [a, b, tx, c, d, ty] (for imaging.warpAffine). */
  matrix(): [number, number, number, number, number, number] {
    const [a, b, c, d] = this.M;
    return [a, b, this.tx, c, d, this.ty];
  }
}

/** Exact similarity mapping srcA->dstA and srcB->dstB. */
export function solveTwoPoint(srcA: Vec, srcB: Vec, dstA: Vec, dstB: Vec): Transform {
  const vs = sub(srcB, srcA);
  const vd = sub(dstB, dstA);
  const ls = norm(vs);
  if (ls < 1e-6) throw new Error("anchor points coincide");
  const s = norm(vd) / ls;
  const theta = wrap180(angDeg(vd) - angDeg(vs));
  const tr = new Transform(s, theta, 0, 0);
  const m = tr.apply(srcA);
  tr.tx = dstA[0] - m[0];
  tr.ty = dstA[1] - m[1];
  return tr;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** numpy-style percentile with linear interpolation. */
export function percentile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = ((s.length - 1) * q) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const round = (x: number, n: number) => {
  const f = 10 ** n;
  return Math.round(x * f) / f;
};
