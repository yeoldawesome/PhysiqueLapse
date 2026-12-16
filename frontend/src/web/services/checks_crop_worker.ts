/// <reference lib="webworker" />
/**
 * Web Worker for the fused checks: decode one photo, read its pixels and build every crop the
 * checks need (checks_crop_core.buildCrops), off the page's main thread. Messages in:
 * {id, blob, want, pts, flip}; out: {id, r} (buffers transferred) or {id, err}. On any error the
 * page builds that photo's crops itself (checks.prepare), including the full-size fallback decode.
 */
import { decode } from "../imaging";
import type { PointsDict } from "./landmarks";
import { buildCrops, resultBuffers, type CropResult, type CropWant } from "./checks_crop_core";

export interface CropRequest {
  id: number;
  blob: Blob;
  want: CropWant;
  pts: PointsDict | null;
  flip: boolean;
}
export type CropReply = { id: number; r: CropResult; decodeMs: number } | { id: number; err: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<CropRequest>) => void) | null; postMessage(m: CropReply, t?: Transferable[]): void };

scope.onmessage = async (e) => {
  const q = e.data;
  try {
    const t0 = performance.now();
    const bmp = await decode(q.blob);
    const decodeMs = performance.now() - t0;
    try {
      const r = buildCrops(bmp, q.want, q.pts, q.flip);
      scope.postMessage({ id: q.id, r, decodeMs }, resultBuffers(r));
    } finally {
      bmp.close();
    }
  } catch (err) {
    scope.postMessage({ id: q.id, err: String((err as Error)?.message ?? err) });
  }
};
