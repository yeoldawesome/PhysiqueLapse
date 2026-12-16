/**
 * Distance matrix across workers (services/group_worker.ts). Rows are dealt round-robin so every
 * worker gets the same mix of long and short rows. Returns null where workers are unavailable or
 * fail, and the caller computes in this thread. The numbers are the same as single-threaded.
 */
import type { PoseSet } from "./group_kernel";
import type { DistReply, DistRequest } from "./group_worker";

/** Below this many photos the matrix takes a few ms and worker start-up isn't worth it. */
export const PARALLEL_MIN = 600;

/** Copy the upper triangle of D into the lower one. */
export function mirrorUpper(D: Float64Array, n: number): void {
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) D[j * n + i] = D[i * n + j];
  }
}

export function parallelWorkers(): number {
  if (typeof Worker === "undefined") return 0;
  const cores = navigator.hardwareConcurrency || 2;
  return Math.max(0, Math.min(6, cores - 1));
}

export async function distanceMatrixParallel(
  ps: PoseSet,
  clampDeg: number,
  tick?: (row: number, n: number) => Promise<void> | void,
): Promise<Float64Array | null> {
  const k = parallelWorkers();
  const n = ps.ids.length;
  if (k < 2) return null;
  const workers: Worker[] = [];
  try {
    for (let w = 0; w < k; w++) workers.push(new Worker(new URL("./group_worker.ts", import.meta.url), { type: "module" }));
  } catch {
    for (const w of workers) w.terminate();
    return null;
  }
  const D = new Float64Array(n * n);
  let rowsDone = 0;
  let cancelled: unknown = null;
  try {
    await new Promise<void>((resolve, reject) => {
      let left = k;
      let failed = false;
      const fail = (e: unknown) => {
        if (!failed) {
          failed = true;
          reject(e);
        }
      };
      workers.forEach((w, idx) => {
        w.onerror = (ev) => {
          ev.preventDefault();
          fail(new Error(ev.message || "distance worker crashed"));
        };
        w.onmessage = (e: MessageEvent<DistReply>) => {
          const r = e.data;
          if ("error" in r) return fail(new Error(r.error));
          if ("progress" in r) {
            rowsDone += r.progress;
            if (tick && !failed)
              Promise.resolve(tick(Math.min(rowsDone, n - 1), n)).catch((err) => {
                cancelled = err;
                fail(err);
              });
            return;
          }
          let pos = 0;
          for (let i = idx; i < n; i += k) {
            const len = n - i - 1;
            D.set(r.strip.subarray(pos, pos + len), i * n + i + 1);
            pos += len;
          }
          if (--left === 0) resolve();
        };
        const req: DistRequest = {
          n,
          pts: ps.pts.slice(),
          vis: ps.vis.slice(),
          torso: ps.torso.slice(),
          face: ps.face.slice(),
          facing: ps.facing.slice(),
          clampDeg,
          first: idx,
          step: k,
        };
        w.postMessage(req);
      });
    });
  } catch (e) {
    if (cancelled) throw cancelled; // the job was cancelled: stop, don't recompute
    return null; // worker trouble: caller falls back to this thread
  } finally {
    for (const w of workers) w.terminate();
  }
  mirrorUpper(D, n);
  return D;
}
