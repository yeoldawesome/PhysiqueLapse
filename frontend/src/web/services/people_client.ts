/**
 * Where the face detector/recognizer runs for the combined checks: a Web Worker (own ONNX Runtime
 * instance, so it overlaps CLIP and never blocks the page), or on the page when workers are not
 * available or the worker fails.
 */
import { analyseRaster, modelsAvailable, type Analysis } from "./people";
import type { Raster } from "./raster";

const env = (import.meta as unknown as { env?: Record<string, string> }).env ?? {};
const BASE = (env.BASE_URL || "/").replace(/\/?$/, "/");

type Nose = { x_px: number; y_px: number } | null;
interface Pending {
  resolve(a: Analysis): void;
  reject(e: Error): void;
  retry: () => Promise<Analysis>;
}

let worker: Worker | null = null;
// Worker detections differ slightly from the page-side ORT (det_score ~1e-4, features <=0.03 on 53/59 photos; person_status/score identical). It is needed anyway: the page-side ORT cannot be initialised again once CLIP owns it (proxy/WebGPU).
const USE_WORKER = true;
let broken = !USE_WORKER || typeof Worker === "undefined";
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (broken) return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL("./people_worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<{ id: number; a?: Analysis; err?: string }>) => {
      const p = pending.get(ev.data.id);
      if (!p) return;
      pending.delete(ev.data.id);
      if (ev.data.a) p.resolve(ev.data.a);
      else p.retry().then(p.resolve, p.reject); // the worker could not do it: do it here
    };
    w.onerror = () => {
      broken = true;
      worker = null;
      w.terminate();
      for (const [id, p] of [...pending]) {
        pending.delete(id);
        p.retry().then(p.resolve, p.reject);
      }
    };
    worker = w;
  } catch {
    broken = true;
  }
  return worker;
}

/** Make sure the face models can be loaded (page side: cheap when the worker does the work). */
export async function peopleModelsReady(): Promise<void> {
  if (!getWorker()) await modelsAvailable();
}

export function analyseOffMain(small: Raster, scale: number, nose: Nose): Promise<Analysis> {
  const w = getWorker();
  if (!w) return analyseRaster(small, scale, nose);
  return new Promise<Analysis>((resolve, reject) => {
    const id = nextId++;
    const copy = small.data.buffer.slice(small.data.byteOffset, small.data.byteOffset + small.data.byteLength) as ArrayBuffer;
    pending.set(id, { resolve, reject, retry: () => analyseRaster(small, scale, nose) });
    w.postMessage({ id, base: BASE, w: small.w, h: small.h, data: copy, scale, nose }, [copy]);
  });
}
