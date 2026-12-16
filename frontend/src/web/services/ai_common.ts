/** Browser glue for the CLIP / face checks: photo pixels in, JPEG out. */
import { blobs } from "../db";
import { ctx2d, getImageData, makeCanvas, toJpeg } from "../imaging";
import { decodePhoto } from "./pose";
import { fromImageData, type Raster } from "./raster";

export const BG_RGB: [number, number, number] = [24, 24, 27]; // align.BG_RGB

/** The photo's original, upright (EXIF applied), as RGBA pixels. */
export async function photoRaster(photoId: number): Promise<Raster> {
  const bmp = await decodePhoto(photoId);
  try {
    return fromImageData(getImageData(bmp));
  } finally {
    bmp.close?.();
  }
}

export function rasterToCanvas(r: Raster) {
  const c = makeCanvas(r.w, r.h);
  const g = ctx2d(c);
  const id = g.createImageData(r.w, r.h);
  id.data.set(r.data);
  g.putImageData(id, 0, 0);
  return c;
}

export async function saveRasterJpeg(key: string, r: Raster, quality = 0.9): Promise<void> {
  await blobs.put(key, await toJpeg(rasterToCanvas(r), quality));
}

/** Seconds-resolution version for ?v= cache busting (like int(path.stat().st_mtime)). */
export const verOf = (iso: string | null | undefined) => (iso ? Math.floor(new Date(iso).getTime() / 1000) : 0);
