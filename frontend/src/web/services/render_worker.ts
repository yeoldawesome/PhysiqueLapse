/**
 * Worker for the aligned-frame render: decode the original, warp it onto the canvas, encode a
 * JPEG, off the main thread (OffscreenCanvas). Same imaging.ts code as the main-thread path, so
 * the pixels are identical. Messages in: {id, blob, M, flip, W, H, bg, quality}; out: {id, blob}
 * or {id, error}, plus the stage times in ms.
 */
import { decode, toJpeg, warpAffine } from "../imaging";

export interface RenderRequest {
  id: number;
  blob: Blob;
  M: [number, number, number, number, number, number];
  flip: boolean;
  W: number;
  H: number;
  bg: string;
  quality: number;
}
export type RenderReply = { id: number; blob: Blob; ms: [number, number, number] } | { id: number; error: string };

const scope = self as unknown as { onmessage: ((e: MessageEvent<RenderRequest>) => void) | null; postMessage(m: RenderReply): void };

scope.onmessage = async (e) => {
  const r = e.data;
  try {
    const t0 = performance.now();
    const bmp = await decode(r.blob);
    const t1 = performance.now();
    let blob: Blob;
    let t2: number;
    try {
      let M = r.M;
      if (r.flip) {
        // fold the mirror x -> w - x into the matrix instead of copying a flipped full-size image
        const [a, b, tx, c, d, ty] = M;
        M = [-a, b, tx + a * bmp.width, -c, d, ty + c * bmp.width];
      }
      const out = warpAffine(bmp, M, r.W, r.H, { bg: r.bg });
      t2 = performance.now();
      blob = await toJpeg(out, r.quality);
      out.width = 1;
    } finally {
      bmp.close();
    }
    scope.postMessage({ id: r.id, blob, ms: [t1 - t0, t2 - t1, performance.now() - t2] });
  } catch (err) {
    scope.postMessage({ id: r.id, error: String((err as Error)?.message ?? err) });
  }
};
