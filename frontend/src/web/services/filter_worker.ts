/**
 * Worker for the physique filter's decode: full upright decode + 512 px raster, off the main thread.
 * In: {id, blob, longSide}. Out: {id, bitmap (full size, transferred), w, h, pixels (RGBA of the
 * resized image, transferred), ms} or {id, error}. Same imaging.ts code as the main-thread path.
 */
import { decode, getImageData, resizeLongSide } from "../imaging";

export interface FilterRequest {
  id: number;
  blob: Blob;
  longSide: number;
}
export type FilterReply = { id: number; bitmap: ImageBitmap; w: number; h: number; pixels: ArrayBuffer; ms: number } | { id: number; error: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<FilterRequest>) => void) | null; postMessage(m: FilterReply, t?: Transferable[]): void };

scope.onmessage = async (e) => {
  const r = e.data;
  try {
    const t0 = performance.now();
    const bitmap = await decode(r.blob);
    try {
      const canvas = resizeLongSide(bitmap, r.longSide);
      const im = getImageData(canvas);
      const pixels = im.data.buffer as ArrayBuffer;
      scope.postMessage({ id: r.id, bitmap, w: im.width, h: im.height, pixels, ms: performance.now() - t0 }, [bitmap, pixels]);
    } catch (err) {
      bitmap.close();
      throw err;
    }
  } catch (err) {
    scope.postMessage({ id: r.id, error: String((err as Error)?.message ?? err) });
  }
};
