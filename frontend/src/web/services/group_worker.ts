/**
 * Worker for the pairwise distances of grouping: computes rows first, first+step, ... of the
 * upper triangle with the same kernel as the main thread (services/group_kernel.ts) and returns
 * them as one strip (row i contributes n - i - 1 values, in order).
 */
import { buildFullCache, DEG2RAD, distanceRowInto, type PoseSet } from "./group_kernel";

export interface DistRequest {
  n: number;
  pts: Float64Array;
  vis: Uint8Array;
  torso: Float64Array;
  face: Uint8Array;
  facing: Float64Array;
  clampDeg: number;
  first: number;
  step: number;
}
export type DistReply = { progress: number } | { strip: Float64Array } | { error: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<DistRequest>) => void) | null; postMessage(m: DistReply, t?: Transferable[]): void };

scope.onmessage = (e) => {
  const r = e.data;
  try {
    const ps: PoseSet = { ids: [], pts: r.pts, vis: r.vis, torso: r.torso, face: r.face, facing: r.facing };
    const n = r.n;
    const fc = buildFullCache(ps);
    const lim = r.clampDeg * DEG2RAD;
    let len = 0;
    for (let i = r.first; i < n; i += r.step) len += n - i - 1;
    const strip = new Float64Array(len);
    const row = new Float64Array(n);
    const two = new Float64Array(2);
    let pos = 0;
    let rows = 0;
    for (let i = r.first; i < n; i += r.step) {
      distanceRowInto(ps, n, fc, lim, r.clampDeg, i, row, 0, two);
      strip.set(row.subarray(i + 1, n), pos);
      pos += n - i - 1;
      if (++rows % 16 === 0) scope.postMessage({ progress: 16 });
    }
    scope.postMessage({ strip }, [strip.buffer]);
  } catch (err) {
    scope.postMessage({ error: String((err as Error)?.message ?? err) });
  }
};
