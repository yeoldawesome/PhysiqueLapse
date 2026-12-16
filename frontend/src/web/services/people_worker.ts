/// <reference lib="webworker" />
/**
 * Web Worker: the face detector (YuNet) and recognizer (SFace) with their own onnxruntime-web, so
 * they run beside the CLIP model on the page instead of between its batches.
 */
import * as ort from "onnxruntime-web";
import { analyseWith, createEngine, fetchModel, type Engine } from "./people_core";

interface Req {
  id: number;
  base: string;
  w: number;
  h: number;
  data: ArrayBuffer;
  scale: number;
  nose: { x_px: number; y_px: number } | null;
}

let engine: Promise<Engine> | null = null;

self.onmessage = async (ev: MessageEvent<Req>) => {
  const m = ev.data;
  try {
    engine ??= (async () => {
      ort.env.wasm.wasmPaths = `${m.base}ort/`;
      ort.env.wasm.numThreads = 1;
      ort.env.logLevel = "error";
      return createEngine(ort, (name) => fetchModel(m.base, name));
    })();
    const e = await engine;
    const a = await analyseWith(e, { w: m.w, h: m.h, data: new Uint8ClampedArray(m.data) }, m.scale, m.nose);
    const transfer: ArrayBuffer[] = a.aligned ? [a.aligned.data.buffer as ArrayBuffer] : [];
    (self as unknown as Worker).postMessage({ id: m.id, a }, transfer);
  } catch (err) {
    engine = null;
    (self as unknown as Worker).postMessage({ id: m.id, err: String((err as Error)?.message ?? err) });
  }
};
