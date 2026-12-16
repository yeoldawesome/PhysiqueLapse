/**
 * Perceptual hash, a port of imagehash.phash (hash_size 8, highfreq_factor 4) as the desktop
 * computes it on the upright RGB image:
 *
 *   image.convert("L").resize((32, 32), LANCZOS) -> 2-D DCT-II (scipy.fftpack, unnormalized,
 *   axis 0 then axis 1) -> top-left 8x8 -> bits = value > median -> 16 hex chars, first bit = MSB.
 *
 * The grayscale conversion and the Lanczos resampling follow Pillow's C code (fixed-point
 * coefficients, horizontal pass then vertical, rounding to 8 bit after each pass), so the same
 * pixels give the same hash. In the browser the pixels come from the browser's own JPEG
 * decoder, so hashes can differ from the desktop's by a bit or two (well under the
 * near-duplicate threshold).
 */
import { getImageData, resizeLongSide, type Drawable } from "../imaging";

// ----------------------------------------------------------------------------- Pillow pieces

/** Pillow's RGB -> L: (R*19595 + G*38470 + B*7471 + 0x8000) >> 16. */
export function toLuma(rgba: ArrayLike<number>, w: number, h: number, channels = 4): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += channels) {
    out[i] = (rgba[j] * 19595 + rgba[j + 1] * 38470 + rgba[j + 2] * 7471 + 0x8000) >>> 16;
  }
  return out;
}

function sinc(x: number): number {
  if (x === 0) return 1;
  x *= Math.PI;
  return Math.sin(x) / x;
}
const lanczos = (x: number) => (x > -3 && x < 3 ? sinc(x) * sinc(x / 3) : 0);
const PRECISION_BITS = 32 - 8 - 2;

/** Pillow precompute_coeffs + normalize_coeffs_8bpc for one axis (box = whole input). */
function coeffs(inSize: number, outSize: number): { bounds: Int32Array; kk: Int32Array; ksize: number } {
  const scale = inSize / outSize;
  const filterscale = Math.max(scale, 1);
  const support = 3 * filterscale;
  const ksize = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2);
  const kk = new Int32Array(outSize * ksize);
  const pre = new Float64Array(ksize);
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    const ss = 1 / filterscale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    let ww = 0;
    for (let x = 0; x < xmax; x++) {
      const w = lanczos((x + xmin - center + 0.5) * ss);
      pre[x] = w;
      ww += w;
    }
    for (let x = 0; x < xmax; x++) {
      const k = ww !== 0 ? pre[x] / ww : pre[x];
      kk[xx * ksize + x] = Math.trunc(k < 0 ? -0.5 + k * (1 << PRECISION_BITS) : 0.5 + k * (1 << PRECISION_BITS));
    }
    for (let x = xmax; x < ksize; x++) kk[xx * ksize + x] = 0;
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
  }
  return { bounds, kk, ksize };
}

const clip8 = (v: number) => (v <= 0 ? 0 : v >= 255 ? 255 : v);

/**
 * Pillow's Image.resize(..., LANCZOS) for an 8-bit single-channel image. Products can exceed
 * 2^53 only for absurd sizes, so plain doubles hold the fixed-point sums exactly.
 */
export function resizeLanczosL(src: Uint8Array, w: number, h: number, W: number, H: number): Uint8Array {
  const half = 2 ** (PRECISION_BITS - 1);
  const div = 2 ** PRECISION_BITS;
  const hc = coeffs(w, W);
  const vc = coeffs(h, H);
  // rows the vertical pass needs
  const ybFirst = vc.bounds[0];
  const ybLast = vc.bounds[(H - 1) * 2] + vc.bounds[(H - 1) * 2 + 1];
  const rows = ybLast - ybFirst;
  const tmp = new Uint8Array(W * rows);
  for (let yy = 0; yy < rows; yy++) {
    const row = (yy + ybFirst) * w;
    for (let xx = 0; xx < W; xx++) {
      const xmin = hc.bounds[xx * 2];
      const xmax = hc.bounds[xx * 2 + 1];
      const k = xx * hc.ksize;
      let ss = half;
      for (let x = 0; x < xmax; x++) ss += src[row + x + xmin] * hc.kk[k + x];
      tmp[yy * W + xx] = clip8(Math.floor(ss / div));
    }
  }
  const out = new Uint8Array(W * H);
  for (let yy = 0; yy < H; yy++) {
    const ymin = vc.bounds[yy * 2] - ybFirst;
    const ymax = vc.bounds[yy * 2 + 1];
    const k = yy * vc.ksize;
    for (let xx = 0; xx < W; xx++) {
      let ss = half;
      for (let y = 0; y < ymax; y++) ss += tmp[(y + ymin) * W + xx] * vc.kk[k + y];
      out[yy * W + xx] = clip8(Math.floor(ss / div));
    }
  }
  return out;
}

// ----------------------------------------------------------------------------- DCT + hash

/** scipy.fftpack.dct type II, no normalization: y[k] = 2 * sum x[n] cos(pi k (2n+1) / 2N). */
function dctMatrix(N: number): Float64Array {
  const m = new Float64Array(N * N);
  for (let k = 0; k < N; k++) for (let n = 0; n < N; n++) m[k * N + n] = 2 * Math.cos((Math.PI * k * (2 * n + 1)) / (2 * N));
  return m;
}
const DCT32 = dctMatrix(32);

/** Hash of a 32x32 grayscale image (row-major). */
export function phashFromSmall(px: ArrayLike<number>, hashSize = 8): string {
  const N = 32;
  // dct along axis 0 (columns): A[k][j] = sum_n C[k][n] x[n][j]; only rows k < hashSize are needed later
  const A = new Float64Array(hashSize * N);
  for (let k = 0; k < hashSize; k++)
    for (let j = 0; j < N; j++) {
      let s = 0;
      for (let n = 0; n < N; n++) s += DCT32[k * N + n] * px[n * N + j];
      A[k * N + j] = s;
    }
  // then along axis 1 (rows): B[i][k] = sum_n C[k][n] A[i][n]
  const low: number[] = [];
  for (let i = 0; i < hashSize; i++)
    for (let k = 0; k < hashSize; k++) {
      let s = 0;
      for (let n = 0; n < N; n++) s += DCT32[k * N + n] * A[i * N + n];
      low.push(s);
    }
  const sorted = [...low].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const med = sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2;
  let hex = "";
  for (let i = 0; i < low.length; i += 4) {
    let nib = 0;
    for (let b = 0; b < 4; b++) nib = (nib << 1) | (low[i + b] > med ? 1 : 0);
    hex += nib.toString(16);
  }
  return hex;
}

/** phash of RGB(A) pixels (exactly imagehash.phash on the same pixels). */
export function phashFromRgba(rgba: ArrayLike<number>, w: number, h: number, channels = 4): string {
  const L = toLuma(rgba, w, h, channels);
  return phashFromSmall(resizeLanczosL(L, w, h, 32, 32));
}

/** Longest side read at full resolution; bigger photos are first shrunk by the canvas (memory on phones). */
export const PHASH_MAX_SIDE = 2048;

/** phash of a decoded (upright) image. */
export function phashImage(src: Drawable): string {
  const big = Math.max(src.width, src.height) > PHASH_MAX_SIDE;
  const img = big ? resizeLongSide(src, PHASH_MAX_SIDE) : src;
  const id = getImageData(img);
  return phashFromRgba(id.data, id.width, id.height, 4);
}

/**
 * phash of an already downscaled copy (the 400 px thumbnail canvas). Same pipeline, much less
 * pixel traffic than reading the full-size image back: see scripts/bench/import-phash-parity.mjs
 * (mean 0.13 bit / max 2 bits away from phashImage on real photos, ~1 ms instead of ~50 ms).
 */
export function phashFromCanvas(c: Drawable): string {
  const id = getImageData(c);
  return phashFromRgba(id.data, id.width, id.height, 4);
}

// ----------------------------------------------------------------------------- distance + index

function popcount32(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

const split = (h: string): [number, number] => {
  const p = h.padStart(16, "0");
  return [parseInt(p.slice(0, 8), 16) >>> 0, parseInt(p.slice(8, 16), 16) >>> 0];
};

export function hamming(a: string, b: string): number {
  const [a1, a2] = split(a);
  const [b1, b2] = split(b);
  return popcount32((a1 ^ b1) >>> 0) + popcount32((a2 ^ b2) >>> 0);
}

/** In-memory near-duplicate index over 64-bit perceptual hashes (images.PhashIndex). */
interface HammingBucketIndex {
  segments: [number, number][];
  buckets: Map<number, number[]>[];
}

export class PhashIndex {
  private ids: number[] = [];
  private hi: number[] = [];
  private lo: number[] = [];
  private bucketIndexes = new Map<number, HammingBucketIndex>();
  private seen: number[] = [];
  private queryId = 0;

  add(photoId: number, h: string | null | undefined): void {
    if (!h) return;
    const [a, b] = split(h);
    this.ids.push(photoId);
    this.hi.push(a);
    this.lo.push(b);
    this.seen.push(0);
    const index = this.ids.length - 1;
    for (const buckets of this.bucketIndexes.values()) this.addToBucketIndex(buckets, index, a, b);
  }

  private segmentValue(hi: number, lo: number, start: number, end: number): number {
    let value = 0;
    for (let bit = start; bit < end; bit++) {
      const current = bit < 32 ? (lo >>> bit) & 1 : (hi >>> (bit - 32)) & 1;
      value |= current << (bit - start);
    }
    return value >>> 0;
  }

  private addToBucketIndex(index: HammingBucketIndex, photoIndex: number, hi: number, lo: number): void {
    for (let i = 0; i < index.segments.length; i++) {
      const [start, end] = index.segments[i];
      const value = this.segmentValue(hi, lo, start, end);
      let bucket = index.buckets[i].get(value);
      if (!bucket) index.buckets[i].set(value, (bucket = []));
      bucket.push(photoIndex);
    }
  }

  private bucketsFor(maxDistance: number): HammingBucketIndex {
    let index = this.bucketIndexes.get(maxDistance);
    if (index) return index;
    const count = maxDistance + 1;
    const segments: [number, number][] = [];
    for (let i = 0; i < count; i++) segments.push([Math.floor((i * 64) / count), Math.floor(((i + 1) * 64) / count)]);
    index = { segments, buckets: segments.map(() => new Map()) };
    for (let i = 0; i < this.ids.length; i++) this.addToBucketIndex(index, i, this.hi[i], this.lo[i]);
    this.bucketIndexes.set(maxDistance, index);
    return index;
  }

  private linearNearest(h: string): [number | null, number] {
    const [a, b] = split(h);
    let best = 65;
    let bi = -1;
    for (let i = 0; i < this.ids.length; i++) {
      const d = popcount32((this.hi[i] ^ a) >>> 0) + popcount32((this.lo[i] ^ b) >>> 0);
      if (d < best) {
        best = d;
        bi = i;
        if (d === 0) break;
      }
    }
    return [this.ids[bi], best];
  }

  /** [photo_id, distance] of the closest stored hash (first one on ties), or [null, 64]. */
  nearest(h: string, maxDistance = 64): [number | null, number] {
    if (!this.ids.length) return [null, 64];
    if (maxDistance < 0) return [null, 64];
    if (!Number.isFinite(maxDistance) || maxDistance >= 64) return this.linearNearest(h);
    const limit = Math.floor(maxDistance);
    if (limit === 0 || this.ids.length < 1000 || limit > 10) {
      const nearest = this.linearNearest(h);
      return nearest[1] <= maxDistance ? nearest : [null, 64];
    }

    const [a, b] = split(h);
    const index = this.bucketsFor(limit);
    const matchingBuckets: (number[] | undefined)[] = [];
    let candidateEstimate = 0;
    for (let i = 0; i < index.segments.length; i++) {
      const [start, end] = index.segments[i];
      const bucket = index.buckets[i].get(this.segmentValue(a, b, start, end));
      matchingBuckets.push(bucket);
      candidateEstimate += bucket?.length ?? 0;
    }
    if (candidateEstimate > this.ids.length / 2) return this.linearNearest(h);

    this.queryId = (this.queryId + 1) >>> 0;
    if (this.queryId === 0) {
      this.seen.fill(0);
      this.queryId = 1;
    }
    let best = 65;
    let bi = -1;
    const check = (bucket: number[] | undefined) => {
      if (!bucket) return;
      for (const i of bucket) {
        if (this.seen[i] === this.queryId) continue;
        this.seen[i] = this.queryId;
        const d = popcount32((this.hi[i] ^ a) >>> 0) + popcount32((this.lo[i] ^ b) >>> 0);
        if (d <= limit && (d < best || (d === best && i < bi))) {
          best = d;
          bi = i;
        }
      }
    };
    for (const bucket of matchingBuckets) check(bucket);
    return bi < 0 ? [null, 64] : [this.ids[bi], best];
  }

  get size(): number {
    return this.ids.length;
  }
}
