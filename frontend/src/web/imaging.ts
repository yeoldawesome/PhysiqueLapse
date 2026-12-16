import { timed } from "./perf";
/**
 * Image helpers shared by every web job (the browser side of services/images.py + the cv2
 * warps). Everything works on canvases: decode once (EXIF orientation applied by the browser),
 * resize with high-quality smoothing, rigid warps via the 2-D canvas transform, JPEG out.
 *
 * Uses OffscreenCanvas when available (Safari 16.4+, Chrome), else a <canvas> element.
 */

export const BG = "rgb(24,24,27)"; // align.BG_RGB

export type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
export type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export function makeCanvas(w: number, h: number): AnyCanvas {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** `cpu`: a CPU-backed canvas (willReadFrequently), best for draw-once-then-read-back work such as resize + JPEG encode. */
export function ctx2d(c: AnyCanvas, cpu = false): Ctx2D {
  const g = c.getContext("2d", { willReadFrequently: cpu }) as Ctx2D | null;
  if (!g) throw new Error("2-D canvas not available");
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  return g;
}

/**
 * Decode an image file upright (EXIF orientation applied). Returns an ImageBitmap whose width/height
 * are the displayed size, like PIL's exif_transpose. HEIC works where the browser can decode it (Safari).
 */
export const decode = (blob: Blob): Promise<ImageBitmap> => timed("decode", () => decodeRaw(blob));
async function decodeRaw(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch (e) {
    // Some browsers fail createImageBitmap on certain files but can show them in an <img>.
    if (typeof document === "undefined") throw e;
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await img.decode();
      return await createImageBitmap(img);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

/**
 * Displayed [width, height] (EXIF rotation applied) read from a JPEG / PNG header, or null when the
 * format is not recognised. Reads only the first 128 KB of the blob.
 */
export async function peekSize(blob: Blob): Promise<[number, number] | null> {
  let u: Uint8Array;
  try {
    u = new Uint8Array(await blob.slice(0, 131072).arrayBuffer());
  } catch {
    return null;
  }
  if (u.length > 24 && u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47) {
    const v = new DataView(u.buffer, u.byteOffset, u.byteLength);
    return [v.getUint32(16), v.getUint32(20)];
  }
  if (u.length < 4 || u[0] !== 0xff || u[1] !== 0xd8) return null;
  const v = new DataView(u.buffer, u.byteOffset, u.byteLength);
  let orient = 1;
  let sawExif = false;
  let p = 2;
  while (p + 4 <= u.length) {
    if (u[p] !== 0xff) return null;
    const m = u[p + 1];
    if (m === 0xff) {
      p++;
      continue;
    }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      p += 2;
      continue;
    }
    const len = v.getUint16(p + 2);
    if (m === 0xe1 && !sawExif && len >= 16 && v.getUint32(p + 4) === 0x45786966) {
      sawExif = true;
      // Exif\0\0, then a TIFF header: byte order, 42, IFD0 offset
      const t = p + 10;
      const le = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, le);
      if (ifd + 2 <= u.length) {
        const n = v.getUint16(ifd, le);
        for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= u.length; i++) {
          const e = ifd + 2 + i * 12;
          if (v.getUint16(e, le) === 0x0112) orient = v.getUint16(e + 8, le);
        }
      }
    }
    const sof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (sof) {
      if (p + 9 > u.length) return null;
      const h = v.getUint16(p + 5);
      const w = v.getUint16(p + 7);
      return orient >= 5 && orient <= 8 ? [h, w] : [w, h];
    }
    p += 2 + len;
  }
  return null;
}

/**
 * Decode upright at a reduced size in one step: the browser decodes and scales (createImageBitmap
 * resizeWidth/resizeHeight/resizeQuality) so the full-size bitmap is never created. The result's
 * long side is `longSide` (never upscales; smaller images come back at full size). Falls back to
 * full decode + canvas resize when the header cannot be read or the browser refuses the options.
 * Caller closes the returned bitmap (a canvas fallback is turned into a bitmap).
 */
export async function decodeAt(blob: Blob, longSide: number, quality: "low" | "medium" | "high" = "high"): Promise<ImageBitmap> {
  const dims = await peekSize(blob);
  if (dims) {
    const [w, h] = dims;
    if (Math.max(w, h) <= longSide) return decode(blob);
    const s = longSide / Math.max(w, h);
    try {
      return await timed("decode", () =>
        createImageBitmap(blob, { imageOrientation: "from-image", resizeWidth: Math.max(1, Math.round(w * s)), resizeHeight: Math.max(1, Math.round(h * s)), resizeQuality: quality }),
      );
    } catch {
      /* fall through */
    }
  }
  const full = await decode(blob);
  try {
    const c = resizeLongSide(full, longSide);
    return await createImageBitmap(c as ImageBitmapSource);
  } finally {
    full.close();
  }
}

export type Drawable = ImageBitmap | AnyCanvas | HTMLImageElement;
export const sizeOf = (d: Drawable) => ({ w: d.width, h: d.height });

/**
 * Resize so the long side is at most `longSide` (never upscales). Downscales in halving steps
 * for quality close to PIL's LANCZOS.
 */
export function resizeLongSide(src: Drawable, longSide: number, bg?: string, cpu = false): AnyCanvas {
  const { w, h } = sizeOf(src);
  const s = Math.min(1, longSide / Math.max(w, h));
  return resizeTo(src, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)), bg, cpu);
}

/**
 * One downscale chain: each side is made from the previous (larger) canvas instead of from the
 * full-size bitmap, e.g. downscaleChain(bmp, [1600, 400]) draws 1600 from the bitmap and 400
 * from the 1600 canvas. The canvases are CPU-backed (resize + encode + read back, no GPU round trip). With `bg` the first canvas is flattened onto that colour (transparent
 * pixels), so the others are opaque too.
 */
export function downscaleChain(src: Drawable, sides: number[], bg?: string): AnyCanvas[] {
  const out: AnyCanvas[] = [];
  let cur: Drawable = src;
  for (let i = 0; i < sides.length; i++) {
    cur = resizeLongSide(cur, sides[i], i === 0 ? bg : undefined, true);
    out.push(cur);
  }
  return out;
}

export function resizeTo(src: Drawable, W: number, H: number, bg?: string, cpu = false): AnyCanvas {
  let cur: Drawable = src;
  let { w, h } = sizeOf(src);
  while (w / 2 >= W && h / 2 >= H) {
    w = Math.round(w / 2);
    h = Math.round(h / 2);
    const c = makeCanvas(w, h);
    ctx2d(c, cpu).drawImage(cur as CanvasImageSource, 0, 0, w, h);
    cur = c;
  }
  const out = makeCanvas(W, H);
  const g = ctx2d(out, cpu);
  if (bg) {
    g.fillStyle = bg;
    g.fillRect(0, 0, W, H);
  }
  g.drawImage(cur as CanvasImageSource, 0, 0, W, H);
  return out;
}

/** Crop a rectangle (source pixels). */
export function crop(src: Drawable, x: number, y: number, w: number, h: number): AnyCanvas {
  const c = makeCanvas(w, h);
  ctx2d(c).drawImage(src as CanvasImageSource, x, y, w, h, 0, 0, Math.round(w), Math.round(h));
  return c;
}

/** Horizontal mirror. */
export function flipH(src: Drawable): AnyCanvas {
  const { w, h } = sizeOf(src);
  const c = makeCanvas(w, h);
  const g = ctx2d(c);
  g.translate(w, 0);
  g.scale(-1, 1);
  g.drawImage(src as CanvasImageSource, 0, 0);
  return c;
}

/**
 * Rigid warp like cv2.warpAffine(src, M, (W, H), INTER_LINEAR, BORDER_CONSTANT=bg), where
 * M = [[a, b, tx], [c, d, ty]] maps source pixels -> output pixels. Optionally flips the
 * source first (the photo's flip_horizontal). When the warp shrinks a lot, the source is
 * pre-shrunk first (like the desktop's INTER_AREA pre-shrink) to avoid aliasing.
 */
export function warpAffine(
  src: Drawable,
  M: [number, number, number, number, number, number],
  W: number,
  H: number,
  opts: { flip?: boolean; bg?: string } = {},
): AnyCanvas {
  let [a, b, tx, c, d, ty] = M;
  let img: Drawable = opts.flip ? flipH(src) : src;
  const scale = Math.sqrt(Math.abs(a * d - b * c));
  if (scale < 0.95) {
    const { w, h } = sizeOf(img);
    const f = Math.max(scale, 1e-3) * 1.05;
    const small = resizeTo(img, Math.max(1, Math.round(w * f)), Math.max(1, Math.round(h * f)));
    const fx = small.width / w;
    const fy = small.height / h;
    a /= fx;
    c /= fx;
    b /= fy;
    d /= fy;
    img = small;
  }
  const out = makeCanvas(W, H);
  const g = ctx2d(out);
  g.fillStyle = opts.bg ?? BG;
  g.fillRect(0, 0, W, H);
  // canvas setTransform(a, b, c, d, e, f) maps (x, y) -> (a x + c y + e, b x + d y + f)
  g.setTransform(a, c, b, d, tx, ty);
  g.drawImage(img as CanvasImageSource, 0, 0);
  g.setTransform(1, 0, 0, 1, 0, 0);
  return out;
}

export const toBlob = (c: AnyCanvas, type = "image/jpeg", quality = 0.9): Promise<Blob> => timed("encode", () => toBlobRaw(c, type, quality));
async function toBlobRaw(c: AnyCanvas, type: string, quality: number): Promise<Blob> {
  if ("convertToBlob" in c) return c.convertToBlob({ type, quality });
  return new Promise((res, rej) => (c as HTMLCanvasElement).toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), type, quality));
}

export const toJpeg = (c: AnyCanvas, quality = 0.9) => toBlob(c, "image/jpeg", quality);

export function getImageData(src: Drawable): ImageData {
  const { w, h } = sizeOf(src);
  if (src instanceof ImageBitmap || (typeof HTMLImageElement !== "undefined" && src instanceof HTMLImageElement)) {
    const c = makeCanvas(w, h);
    const g = ctx2d(c, true);
    g.drawImage(src, 0, 0);
    return g.getImageData(0, 0, w, h);
  }
  return ctx2d(src as AnyCanvas).getImageData(0, 0, w, h);
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function hexOf(buf: ArrayBuffer): string {
  const u = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < u.length; i++) out += HEX[u[i]];
  return out;
}

/** SHA-256 hex of bytes already in memory (the desktop's sha256_file). */
export const sha256HexBytes = (data: BufferSource): Promise<string> => timed("sha256", async () => hexOf(await crypto.subtle.digest("SHA-256", data)));

/** SHA-256 hex of a blob (the desktop's sha256_file). */
export const sha256Hex = (blob: Blob): Promise<string> => timed("sha256", () => sha256Raw(blob));
async function sha256Raw(blob: Blob): Promise<string> {
  return hexOf(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
}

export const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "heic", "heif", "webp", "bmp", "tif", "tiff", "gif", "avif"]);
export const VIDEO_EXTS = new Set(["mp4", "mov", "m4v", "avi", "mkv", "webm", "3gp", "mts"]);
export const extOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");
export const isImageName = (name: string) => IMAGE_EXTS.has(extOf(name));
export const isVideoName = (name: string) => VIDEO_EXTS.has(extOf(name));

export const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  gif: "image/gif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  avif: "image/avif",
};
