/**
 * Pixel operations on plain RGBA arrays, ported from the libraries the desktop app uses, so the
 * crops fed to CLIP / SFace match the desktop's nearly bit for bit:
 *   resizePIL      Pillow's Image.resize (BICUBIC / LANCZOS / BILINEAR, 8-bit fixed point)
 *   rotatePIL      Pillow's Image.rotate(angle, BICUBIC, center, fillcolor) (no expand)
 *   warpAffineCv   cv2.warpAffine(INTER_LINEAR, BORDER_CONSTANT)
 *   resizeAreaCv   cv2.resize(INTER_AREA) for shrinking
 *   crop           Pillow's Image.crop (outside the image -> zeros)
 * No DOM needed (runs in node for the validation scripts and tests). Alpha is kept at 255.
 */

export interface Raster {
  w: number;
  h: number;
  /** RGBA, row-major (the ImageData layout). */
  data: Uint8ClampedArray;
}

export function newRaster(w: number, h: number, fill?: [number, number, number]): Raster {
  const data = new Uint8ClampedArray(w * h * 4);
  if (fill) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = fill[0];
      data[i + 1] = fill[1];
      data[i + 2] = fill[2];
      data[i + 3] = 255;
    }
  } else for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { w, h, data };
}

/** From an ImageData-like object (no copy). */
export const fromImageData = (d: { width: number; height: number; data: Uint8ClampedArray }): Raster => ({ w: d.width, h: d.height, data: d.data });

/** From packed RGB bytes (validation scripts). */
export function fromRGB(w: number, h: number, rgb: Uint8Array): Raster {
  const r = newRaster(w, h);
  for (let i = 0, j = 0; i < w * h; i++, j += 3) {
    r.data[i * 4] = rgb[j];
    r.data[i * 4 + 1] = rgb[j + 1];
    r.data[i * 4 + 2] = rgb[j + 2];
  }
  return r;
}

/** Pillow crop: integer box (left, top, right, bottom); pixels outside the image are 0. */
export function crop(src: Raster, x0: number, y0: number, x1: number, y1: number): Raster {
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const out = newRaster(w, h, [0, 0, 0]);
  for (let y = 0; y < h; y++) {
    const sy = y + y0;
    if (sy < 0 || sy >= src.h) continue;
    const xs = Math.max(0, -x0);
    const xe = Math.min(w, src.w - x0);
    if (xe <= xs) continue;
    out.data.set(src.data.subarray((sy * src.w + x0 + xs) * 4, (sy * src.w + x0 + xe) * 4), (y * w + xs) * 4);
  }
  return out;
}

export function flipH(src: Raster): Raster {
  const out = newRaster(src.w, src.h);
  const { w, h } = src;
  const s32 = new Uint32Array(src.data.buffer, src.data.byteOffset, w * h);
  const o32 = new Uint32Array(out.data.buffer, out.data.byteOffset, w * h);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) o32[r + x] = s32[r + w - 1 - x];
  }
  return out;
}

// ----------------------------------------------------------------------------- Pillow resize

type Filter = { support: number; fn: (x: number) => number };

const bicubicA = -0.5;
const FILTERS: Record<"bilinear" | "bicubic" | "lanczos", Filter> = {
  bilinear: { support: 1, fn: (x) => ((x < 0 ? -x : x) < 1 ? 1 - Math.abs(x) : 0) },
  bicubic: {
    support: 2,
    fn: (x) => {
      const a = bicubicA;
      if (x < 0) x = -x;
      if (x < 1) return ((a + 2) * x - (a + 3)) * x * x + 1;
      if (x < 2) return (((x - 5) * x + 8) * x - 4) * a;
      return 0;
    },
  },
  lanczos: {
    support: 3,
    fn: (x) => {
      if (x > -3 && x < 3) return sinc(x) * sinc(x / 3);
      return 0;
    },
  },
};
function sinc(x: number): number {
  if (x === 0) return 1;
  x *= Math.PI;
  return Math.sin(x) / x;
}

const PRECISION_BITS = 32 - 8 - 2;
const PREC = 1 << PRECISION_BITS;

/** Pillow precompute_coeffs + normalize_coeffs_8bpc. */
function coeffs(inSize: number, in0: number, in1: number, outSize: number, f: Filter) {
  const scale = (in1 - in0) / outSize;
  const filterscale = Math.max(1, scale);
  const support = f.support * filterscale;
  const ksize = Math.ceil(support) * 2 + 1;
  const kk = new Int32Array(outSize * ksize);
  const bounds = new Int32Array(outSize * 2);
  const k = new Float64Array(ksize);
  for (let xx = 0; xx < outSize; xx++) {
    const center = in0 + (xx + 0.5) * scale;
    let ww = 0;
    const ss = 1 / filterscale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    for (let x = 0; x < xmax; x++) {
      const w = f.fn((x + xmin - center + 0.5) * ss);
      k[x] = w;
      ww += w;
    }
    for (let x = 0; x < xmax; x++) {
      const v = ww !== 0 ? k[x] / ww : k[x];
      kk[xx * ksize + x] = v < 0 ? Math.trunc(-0.5 + v * PREC) : Math.trunc(0.5 + v * PREC);
    }
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
  }
  return { ksize, kk, bounds };
}

const clip8 = (v: number) => {
  if (v >= PREC * 256) return 255;
  if (v <= 0) return 0;
  return Math.floor(v / PREC);
};

/** Image.resize((W, H), filter) exactly like Pillow (box = whole image). */
export function resizePIL(src: Raster, W: number, H: number, filter: "bilinear" | "bicubic" | "lanczos" = "bicubic"): Raster {
  if (W === src.w && H === src.h) return { w: src.w, h: src.h, data: src.data.slice() };
  const f = FILTERS[filter];
  const needH = W !== src.w;
  const needV = H !== src.h;
  const hc = coeffs(src.w, 0, src.w, W, f);
  const vc = coeffs(src.h, 0, src.h, H, f);
  let cur = src;
  if (needH) {
    const yFirst = vc.bounds[0];
    const yLast = vc.bounds[H * 2 - 2] + vc.bounds[H * 2 - 1];
    const rows = needV ? yLast - yFirst : src.h;
    const y0 = needV ? yFirst : 0;
    if (needV) for (let i = 0; i < H; i++) vc.bounds[i * 2] -= yFirst;
    const tmp = newRaster(W, rows);
    const { ksize, kk, bounds } = hc;
    const s = src.data;
    const o = tmp.data;
    for (let y = 0; y < rows; y++) {
      const rowOff = (y + y0) * src.w * 4;
      for (let x = 0; x < W; x++) {
        const xmin = bounds[x * 2];
        const xmax = bounds[x * 2 + 1];
        const kb = x * ksize;
        let r = PREC >> 1;
        let g = r;
        let b = r;
        for (let i = 0; i < xmax; i++) {
          const c = kk[kb + i];
          const p = rowOff + (xmin + i) * 4;
          r += s[p] * c;
          g += s[p + 1] * c;
          b += s[p + 2] * c;
        }
        const q = (y * W + x) * 4;
        o[q] = clip8(r);
        o[q + 1] = clip8(g);
        o[q + 2] = clip8(b);
      }
    }
    cur = tmp;
  }
  if (needV) {
    const out = newRaster(W, H);
    const { ksize, kk, bounds } = vc;
    const s = cur.data;
    const o = out.data;
    const cw = cur.w;
    for (let y = 0; y < H; y++) {
      const ymin = bounds[y * 2];
      const ymax = bounds[y * 2 + 1];
      const kb = y * ksize;
      for (let x = 0; x < W; x++) {
        let r = PREC >> 1;
        let g = r;
        let b = r;
        for (let i = 0; i < ymax; i++) {
          const c = kk[kb + i];
          const p = ((ymin + i) * cw + x) * 4;
          r += s[p] * c;
          g += s[p + 1] * c;
          b += s[p + 2] * c;
        }
        const q = (y * W + x) * 4;
        o[q] = clip8(r);
        o[q + 1] = clip8(g);
        o[q + 2] = clip8(b);
      }
    }
    cur = out;
  }
  return cur;
}

/** images.resize_long_side: LANCZOS, never upscales (returns the input when small enough). */
export function resizeLongSidePIL(src: Raster, longSide: number): Raster {
  const m = Math.max(src.w, src.h);
  if (m <= longSide) return src;
  const s = longSide / m;
  return resizePIL(src, Math.max(1, pyRound(src.w * s)), Math.max(1, pyRound(src.h * s)), "lanczos");
}

/** Python's round(): half to even. */
export function pyRound(x: number): number {
  const r = Math.round(x);
  if (Math.abs(x % 1) === 0.5 && r % 2 !== 0) return r - 1;
  return r;
}

// ----------------------------------------------------------------------------- Pillow rotate

/**
 * img.rotate(angleDeg, resample=BICUBIC, center=(cx, cy), fillcolor) with expand=False.
 * Pillow's transform-bicubic uses a = -1 and samples at pixel centres.
 */
export function rotatePIL(
  src: Raster,
  angleDeg: number,
  cx: number,
  cy: number,
  fill: [number, number, number],
  /** Only compute this part of the output (left, top, right, bottom): rotate + crop in one go. */
  box: [number, number, number, number] = [0, 0, src.w, src.h],
): Raster {
  const ang = -((((angleDeg % 360) + 360) % 360) * Math.PI) / 180;
  const r15 = (v: number) => Math.round(v * 1e15) / 1e15;
  const m = [r15(Math.cos(ang)), r15(Math.sin(ang)), 0, r15(-Math.sin(ang)), r15(Math.cos(ang)), 0];
  m[2] = m[0] * -cx + m[1] * -cy + m[2] + cx;
  m[5] = m[3] * -cx + m[4] * -cy + m[5] + cy;
  const { w, h } = src;
  const [bx0, by0, bx1, by1] = box;
  const ow = bx1 - bx0;
  const out = newRaster(ow, by1 - by0, fill);
  const s = src.data;
  const o = out.data;
  const cub = (v1: number, v2: number, v3: number, v4: number, d: number) => {
    const p1 = v2;
    const p2 = -v1 + v3;
    const p3 = 2 * (v1 - v2) + v3 - v4;
    const p4 = -v1 + v2 - v3 + v4;
    return p1 + d * (p2 + d * (p3 + d * p4));
  };
  const row = new Float64Array(4);
  for (let y = by0; y < by1; y++) {
    for (let x = bx0; x < bx1; x++) {
      const xo = x + 0.5;
      const yo = y + 0.5;
      let xin = m[0] * xo + m[1] * yo + m[2];
      let yin = m[3] * xo + m[4] * yo + m[5];
      if (xin < 0 || xin >= w || yin < 0 || yin >= h) continue;
      xin -= 0.5;
      yin -= 0.5;
      const xi = Math.floor(xin);
      const yi = Math.floor(yin);
      const dx = xin - xi;
      const dy = yin - yi;
      const q = ((y - by0) * ow + (x - bx0)) * 4;
      for (let b = 0; b < 3; b++) {
        for (let j = 0; j < 4; j++) {
          const yy = Math.min(h - 1, Math.max(0, yi - 1 + j));
          const base = yy * w;
          const px = (k: number) => s[(base + Math.min(w - 1, Math.max(0, xi - 1 + k))) * 4 + b];
          row[j] = cub(px(0), px(1), px(2), px(3), dx);
        }
        const v = cub(row[0], row[1], row[2], row[3], dy);
        o[q + b] = v < 0 ? 0 : v > 255 ? 255 : Math.trunc(v);
      }
    }
  }
  return out;
}

// ----------------------------------------------------------------------------- OpenCV

/**
 * cv2.warpAffine(src, M, (W, H), INTER_LINEAR, BORDER_CONSTANT, border) with M mapping source
 * pixels to output pixels ([a, b, tx, c, d, ty]). Sub-pixel positions are quantised to 1/32 like
 * OpenCV (INTER_TAB_SIZE) with 15-bit weights.
 */
export function warpAffineCv(src: Raster, M: number[], W: number, H: number, border: [number, number, number]): Raster {
  const [a, b, tx, c, d, ty] = M;
  let D = a * d - b * c;
  D = D !== 0 ? 1 / D : 0;
  const A11 = d * D;
  const A22 = a * D;
  const A12 = -b * D;
  const A21 = -c * D;
  const B1 = -A11 * tx - A12 * ty;
  const B2 = -A21 * tx - A22 * ty;
  const out = newRaster(W, H);
  const s = src.data;
  const o = out.data;
  const sw = src.w;
  const sh = src.h;
  const TAB = 32;
  const SCALE = 1 << 15;
  const AB_SCALE = 1 << 10;
  const roundEven = (n: number) => {
    const floor = Math.floor(n);
    const fraction = n - floor;
    return fraction < 0.5 ? floor : fraction > 0.5 ? floor + 1 : floor % 2 === 0 ? floor : floor + 1;
  };
  const xDelta = Array.from({ length: W }, (_, x) => roundEven(A11 * x * AB_SCALE));
  const yDelta = Array.from({ length: W }, (_, x) => roundEven(A21 * x * AB_SCALE));
  for (let y = 0; y < H; y++) {
    const xBase = roundEven((A12 * y + B1) * AB_SCALE);
    const yBase = roundEven((A22 * y + B2) * AB_SCALE);
    for (let x = 0; x < W; x++) {
      // Match OpenCV's separately quantized affine deltas before choosing its 1/32 interpolation table.
      const X = (xDelta[x] + xBase + 16) >> 5;
      const Y = (yDelta[x] + yBase + 16) >> 5;
      const x0 = X >> 5;
      const y0 = Y >> 5;
      const fx = (X & 31) / TAB;
      const fy = (Y & 31) / TAB;
      const w00 = Math.round((1 - fx) * (1 - fy) * SCALE);
      const w01 = Math.round(fx * (1 - fy) * SCALE);
      const w10 = Math.round((1 - fx) * fy * SCALE);
      const w11 = SCALE - w00 - w01 - w10;
      const q = (y * W + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const px = (xx: number, yy: number) => (xx >= 0 && xx < sw && yy >= 0 && yy < sh ? s[(yy * sw + xx) * 4 + ch] : border[ch]);
        if (x0 >= 0 && y0 >= 0 && x0 + 1 < sw && y0 + 1 < sh) {
          const p = (y0 * sw + x0) * 4 + ch;
          const v = s[p] * w00 + s[p + 4] * w01 + s[p + sw * 4] * w10 + s[p + sw * 4 + 4] * w11;
          o[q + ch] = (v + (SCALE >> 1)) >> 15;
        } else if (x0 + 1 < 0 || y0 + 1 < 0 || x0 >= sw || y0 >= sh) {
          o[q + ch] = border[ch];
        } else {
          const v = px(x0, y0) * w00 + px(x0 + 1, y0) * w01 + px(x0, y0 + 1) * w10 + px(x0 + 1, y0 + 1) * w11;
          o[q + ch] = (v + (SCALE >> 1)) >> 15;
        }
      }
    }
  }
  return out;
}

/** cv2.resize(src, (W, H), INTER_AREA) for shrinking (box filter weighted by overlap). */
export function resizeAreaCv(src: Raster, W: number, H: number): Raster {
  if (W >= src.w && H >= src.h) return resizePIL(src, W, H, "bilinear");
  const tabs = (inN: number, outN: number) => {
    const scale = inN / outN;
    const idx: number[][] = [];
    const wts: number[][] = [];
    for (let o = 0; o < outN; o++) {
      const f0 = o * scale;
      const f1 = f0 + scale;
      const s0 = Math.ceil(f0);
      const s1 = Math.floor(f1);
      const ii: number[] = [];
      const ww: number[] = [];
      if (s0 - f0 > 1e-3) {
        ii.push(s0 - 1);
        ww.push((s0 - f0) / scale);
      }
      for (let s = s0; s < s1; s++) {
        ii.push(s);
        ww.push(1 / scale);
      }
      if (f1 - s1 > 1e-3 && s1 < inN) {
        ii.push(s1);
        ww.push((Math.min(f1, inN) - s1) / scale);
      }
      idx.push(ii);
      wts.push(ww);
    }
    return { idx, wts };
  };
  const hx = tabs(src.w, W);
  const vy = tabs(src.h, H);
  // horizontal into float rows, then vertical
  const tmp = new Float32Array(W * src.h * 3);
  const s = src.data;
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      const ii = hx.idx[x];
      const ww = hx.wts[x];
      for (let k = 0; k < ii.length; k++) {
        const p = (y * src.w + ii[k]) * 4;
        r += s[p] * ww[k];
        g += s[p + 1] * ww[k];
        b += s[p + 2] * ww[k];
      }
      const q = (y * W + x) * 3;
      tmp[q] = r;
      tmp[q + 1] = g;
      tmp[q + 2] = b;
    }
  }
  const out = newRaster(W, H);
  for (let y = 0; y < H; y++) {
    const ii = vy.idx[y];
    const ww = vy.wts[y];
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < ii.length; k++) {
        const p = (ii[k] * W + x) * 3;
        r += tmp[p] * ww[k];
        g += tmp[p + 1] * ww[k];
        b += tmp[p + 2] * ww[k];
      }
      const q = (y * W + x) * 4;
      out.data[q] = Math.round(r);
      out.data[q + 1] = Math.round(g);
      out.data[q + 2] = Math.round(b);
    }
  }
  return out;
}

/**
 * The desktop's close-up render: pre-shrink with INTER_AREA when the move scales below 0.95,
 * then cv2.warpAffine INTER_LINEAR onto a W x H canvas with the app's background colour.
 */
export function warpWithPreshrink(src: Raster, M: number[], scale: number, W: number, H: number, border: [number, number, number]): Raster {
  let m = [...M];
  let img = src;
  if (scale < 0.95) {
    const f = Math.max(scale, 1e-3) * 1.05;
    const sw = Math.max(1, pyRound(src.w * f));
    const sh = Math.max(1, pyRound(src.h * f));
    img = resizeAreaCv(src, sw, sh);
    const fx = sw / src.w;
    const fy = sh / src.h;
    m = [m[0] / fx, m[1] / fy, m[2], m[3] / fx, m[4] / fy, m[5]];
  }
  return warpAffineCv(img, m, W, H, border);
}

// ----------------------------------------------------------------------------- tensors

/** CHW float32 tensor of an RGB raster: (px / 255 - mean) / std. */
export function toCHW(r: Raster, mean: number[], std: number[], out?: Float32Array, offset = 0): Float32Array {
  const n = r.w * r.h;
  const t = out ?? new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) t[offset + c * n + i] = (r.data[i * 4 + c] / 255 - mean[c]) / std[c];
  }
  return t;
}
