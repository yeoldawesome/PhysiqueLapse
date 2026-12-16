/**
 * Stage timers for benchmarking (scripts/bench/bench.mjs reads them through window.__plPerf).
 * Cost: one performance.now() pair and a Map update per call, which is negligible next to the work timed.
 * Times are summed per stage; stages can overlap when work runs concurrently, so sums may exceed wall time.
 */
interface Stat {
  n: number;
  ms: number;
  max: number;
}
const stats = new Map<string, Stat>();

export function perfAdd(stage: string, ms: number, n = 1): void {
  let s = stats.get(stage);
  if (!s) stats.set(stage, (s = { n: 0, ms: 0, max: 0 }));
  s.n += n;
  s.ms += ms;
  if (ms > s.max) s.max = ms;
}

/** Time a sync or async function under `stage`. */
export function timed<T>(stage: string, fn: () => T): T {
  const t0 = performance.now();
  let out: T;
  try {
    out = fn();
  } catch (e) {
    perfAdd(stage, performance.now() - t0);
    throw e;
  }
  if (out && typeof (out as { then?: unknown }).then === "function") {
    return (out as unknown as Promise<unknown>).finally(() => perfAdd(stage, performance.now() - t0)) as T;
  }
  perfAdd(stage, performance.now() - t0);
  return out;
}

export function perfSnapshot(): Record<string, Stat & { avg: number }> {
  const out: Record<string, Stat & { avg: number }> = {};
  for (const [k, s] of [...stats.entries()].sort()) out[k] = { ...s, avg: s.n ? s.ms / s.n : 0 };
  return out;
}

export function perfReset(): void {
  stats.clear();
}

(globalThis as unknown as { __plPerf: unknown }).__plPerf = { snapshot: perfSnapshot, reset: perfReset };
