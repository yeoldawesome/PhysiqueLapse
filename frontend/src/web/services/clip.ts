/**
 * CLIP zero-shot scoring in the browser (port of services/clip_backend.py, OnnxClipScorer).
 *
 * The image encoder is CLIP ViT-B-32 (laion2b_s34b_b79k) exported to ONNX with int8 weights by
 * backend/scripts/build_clip_web.py into public/models/clip/. Text embeddings of every fixed
 * prompt list (abs, sleeves, face, the default Snapchat filter prompts) are precomputed there
 * (text_embeddings.json), so the usual case never runs a text model. Snapchat prompts edited in
 * Settings are embedded with the int8 text encoder (textual.int8.onnx + the BPE vocabulary),
 * which is downloaded only the first time custom prompts are used; when it is not deployed the
 * default prompts are used instead (`usedDefaultPrompts` tells the caller).
 *
 * ONNX Runtime Web runs on WebGPU when the browser has a real GPU adapter (the same int8w file:
 * ~25x faster per image than WebAssembly) and on WebAssembly otherwise (SIMD; several threads
 * when the page is cross-origin isolated, which public/sw.js arranges). Inference runs in ONNX
 * Runtime's own worker (env.wasm.proxy), so the page stays responsive and the next batch is
 * preprocessed while the current one runs. Model bytes are kept in Cache Storage so the
 * ~90 MB download happens once.
 *
 * Besides positiveProbability() (unchanged), `scoreImageSets` embeds the images once and scores
 * them against any number of prompt sets (abs / sleeves / face / filter).
 */
import type * as OrtNS from "onnxruntime-web";
import { gunzipSync, strFromU8 } from "fflate";
import { crop, pyRound, resizePIL, toCHW, type Raster } from "./raster";
import { timed, perfAdd } from "../perf";

type Ort = typeof OrtNS;

export interface ClipConfig {
  image_size: number;
  mean: number[];
  std: number[];
  logit_scale: number;
  context_length: number;
  quant: string;
  visual: { file: string; bytes: number }[];
  textual: { file: string; bytes: number }[];
  vocab: string | null;
  version: string;
}

interface TextFile {
  prompts: Record<string, string[]>;
  embeddings: Record<string, number[][]>;
}

// ----------------------------------------------------------------------------- assets / runtime

const env = (import.meta as unknown as { env?: Record<string, string> }).env ?? {};
const BASE = (env.BASE_URL || "/").replace(/\/?$/, "/");

/** Where model files come from. Node scripts / tests replace this (setClipAssets). */
export interface Assets {
  json<T>(file: string): Promise<T>;
  bytes(file: string, onProgress?: (got: number) => void): Promise<Uint8Array>;
}

const MODEL_CACHE = "pl-models-v1";

async function fetchBytes(url: string, onProgress?: (got: number) => void): Promise<Uint8Array> {
  let res: Response | undefined;
  const cache = typeof caches !== "undefined" ? await caches.open(MODEL_CACHE).catch(() => undefined) : undefined;
  if (cache) res = await cache.match(url);
  if (!res) {
    const net = await fetch(url);
    if (!net.ok) throw new Error(`${url}: HTTP ${net.status}`);
    if (cache) {
      try {
        await cache.put(url, net.clone());
      } catch {
        /* storage full: fine, just not cached */
      }
    }
    res = net;
  }
  if (!onProgress || !res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got);
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

let assets: Assets = {
  async json<T>(file: string) {
    const r = await fetch(`${BASE}models/clip/${file}`, { cache: "no-cache" });
    if (!r.ok) throw new Error(`CLIP model files are missing (models/clip/${file}: HTTP ${r.status})`);
    return (await r.json()) as T;
  },
  bytes: (file, onProgress) => fetchBytes(`${BASE}models/clip/${file}`, onProgress),
};

let ortOverride: Ort | null = null;

/** Node scripts / tests: load files from disk and pass an onnxruntime module. */
export function setClipAssets(a: Assets, ort?: Ort): void {
  assets = a;
  if (ort) ortOverride = ort;
  cfgP = null;
  textP = null;
  visualP = null;
  textualP = null;
  tokenizerP = null;
}

let ortP: Promise<Ort> | null = null;

/** Benchmark / support overrides (localStorage): pl-clip-ep = wasm | webgpu, pl-clip-threads = n, pl-clip-proxy = 0 | 1. */
function override(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** WebAssembly threads: only possible when cross-origin isolated (SharedArrayBuffer). */
export function wasmThreads(): number {
  const o = Number(override("pl-clip-threads"));
  if (o >= 1) return o;
  const iso = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
  if (!iso) return 1;
  return Math.max(1, Math.min(WASM_MAX_THREADS, navigator.hardwareConcurrency || 1));
}
const WASM_MAX_THREADS = 4;

/**
 * Once the WebGPU backend is initialised, ONNX Runtime Web's WebAssembly module allows one
 * create() / run() at a time ("Session already started" / "Session mismatch" otherwise) across
 * ALL sessions, including the WebAssembly-only face models in people.ts. The jobs (abs, sleeves,
 * faces, people, filter) run concurrently, so every create / run goes through one FIFO queue.
 */
function serializeRuns(ort: Ort): void {
  const IS = ort.InferenceSession as unknown as {
    create: (...a: unknown[]) => Promise<unknown>;
    prototype: { run: (...a: unknown[]) => Promise<unknown> };
    __plSerial?: boolean;
  };
  if (IS.__plSerial) return;
  IS.__plSerial = true;
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn, fn);
    tail = p.catch(() => undefined);
    return p;
  };
  const create = IS.create.bind(IS);
  IS.create = (...a: unknown[]) => exclusive(() => create(...a));
  const run = IS.prototype.run;
  IS.prototype.run = function (this: unknown, ...a: unknown[]) {
    return exclusive(() => run.apply(this, a));
  };
}

/** onnxruntime-web, configured once (wasm files from public/ort, never a CDN). */
export function getOrt(): Promise<Ort> {
  if (ortOverride) return Promise.resolve(ortOverride);
  ortP ??= (async () => {
    const ort = (await import("onnxruntime-web")) as unknown as Ort;
    ort.env.wasm.wasmPaths = `${BASE}ort/`;
    ort.env.wasm.numThreads = wasmThreads();
    // ONNX Runtime's worker: inference (and the main-thread-blocking kernel dispatch of the GPU backend) leaves the page
    ort.env.wasm.proxy = override("pl-clip-proxy") !== "0" && typeof Worker !== "undefined";
    ort.env.logLevel = "error";
    serializeRuns(ort);
    return ort;
  })();
  return ortP;
}

let cfgP: Promise<ClipConfig> | null = null;
export const clipConfig = () => (cfgP ??= assets.json<ClipConfig>("clip_web.json"));

/** True when the CLIP files are deployed (Settings / job messages). */
export async function clipAvailable(): Promise<boolean> {
  try {
    await clipConfig();
    return true;
  } catch {
    return false;
  }
}

async function loadParts(files: { file: string; bytes: number }[], onProgress?: (frac: number) => void): Promise<Uint8Array> {
  const total = files.reduce((a, f) => a + f.bytes, 0) || 1;
  const parts: Uint8Array[] = [];
  let before = 0;
  for (const f of files) {
    parts.push(await assets.bytes(f.file, onProgress ? (got) => onProgress((before + got) / total) : undefined));
    before += f.bytes;
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export interface LoadedSession {
  session: OrtNS.InferenceSession;
  device: string;
}

/** A real GPU adapter (not a software rasteriser, which would be slower than WebAssembly), or null. */
async function gpuAdapter(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(o?: object): Promise<GpuAdapterLike | null> } }).gpu;
    if (!gpu) return false;
    const a = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!a || a.isFallbackAdapter) return false;
    const i = a.info ?? {};
    return !/swiftshader|llvmpipe|software|lavapipe/i.test(`${i.vendor} ${i.architecture} ${i.device} ${i.description}`);
  } catch {
    return false;
  }
}
interface GpuAdapterLike {
  isFallbackAdapter?: boolean;
  info?: { vendor?: string; architecture?: string; device?: string; description?: string };
}

let gpuBroken = false;

// DequantizeLinear on constant int8 weights would otherwise run on every inference (QDQ fusion keeps it);
// without the fusion ONNX Runtime folds it once at load: float32 maths, ~1.4-2x faster on WebAssembly.
const WASM_OPTS = { extra: { session: { disable_quant_qdq: "1" } } };

async function createSession(bytes: Uint8Array, preferGpu: boolean): Promise<LoadedSession> {
  const ort = await getOrt();
  const opts: OrtNS.InferenceSession.SessionOptions = { graphOptimizationLevel: "all" };
  const ep = override("pl-clip-ep");
  const gpuOk = preferGpu && !gpuBroken && ep !== "wasm" && !ortOverride && (await gpuAdapter());
  if (gpuOk) {
    try {
      const s = await ort.InferenceSession.create(bytes.slice(), { ...opts, executionProviders: ["webgpu"] });
      await validateGpu(ort, s);
      return { session: s, device: "WebGPU" };
    } catch (e) {
      console.warn("[clip] WebGPU session failed, using WebAssembly", e);
      gpuBroken = true;
    }
  }
  const wopts = ortOverride ? opts : { ...opts, ...WASM_OPTS };
  const s = await ort.InferenceSession.create(bytes, { ...wopts, executionProviders: ["wasm"] });
  return { session: s, device: "WebAssembly" };
}

/** First run on the GPU: compiles the shaders now (not in the middle of a job) and proves the output is sane. */
async function validateGpu(ort: Ort, s: OrtNS.InferenceSession): Promise<void> {
  const cfg = await clipConfig();
  const sz = cfg.image_size;
  const x = new Float32Array(BATCH * 3 * sz * sz);
  for (let i = 0; i < x.length; i += 7) x[i] = Math.sin(i * 0.001);
  const r = await timed("clip.warmup", () => s.run({ [s.inputNames[0]]: new ort.Tensor("float32", x, [BATCH, 3, sz, sz]) }));
  const f = r[s.outputNames[0]].data as Float32Array;
  let norm = 0;
  for (let i = 0; i < f.length; i++) {
    if (!Number.isFinite(f[i])) throw new Error("WebGPU produced non-finite values");
    norm += f[i] * f[i];
  }
  if (!(norm > 0)) throw new Error("WebGPU produced an all-zero embedding");
}

let visualP: Promise<LoadedSession> | null = null;
let textualP: Promise<LoadedSession> | null = null;
let loadProgress: ((frac: number) => void) | undefined;

/** Called while the model downloads (fraction 0..1), e.g. for a job message. */
export function onClipDownload(fn: ((frac: number) => void) | undefined): void {
  loadProgress = fn;
}

export function visualSession(): Promise<LoadedSession> {
  visualP ??= (async () => {
    const cfg = await clipConfig();
    const bytes = await loadParts(cfg.visual, (f) => loadProgress?.(f));
    // dynamic-int8 (MatMulInteger) kernels only exist on the CPU/wasm side; every other build can use WebGPU
    return createSession(bytes, cfg.quant !== "int8");
  })().catch((e) => {
    visualP = null;
    throw e;
  });
  return visualP;
}

// ----------------------------------------------------------------------------- preprocessing

/**
 * open_clip's eval transform (OnnxClipScorer.preprocess): resize the short side to image_size
 * with Pillow's bicubic, centre crop, normalise. Returns a CHW float tensor.
 */
export function preprocess(img: Raster, cfg: Pick<ClipConfig, "image_size" | "mean" | "std">, out?: Float32Array, offset = 0): Float32Array {
  const s = cfg.image_size;
  const { w, h } = img;
  let nw: number;
  let nh: number;
  if (w <= h) {
    nw = s;
    nh = Math.trunc((s * h) / w);
  } else {
    nw = Math.trunc((s * w) / h);
    nh = s;
  }
  let im = img;
  if (nw !== w || nh !== h) im = resizePIL(img, nw, nh, "bicubic");
  const top = pyRound((nh - s) / 2);
  const left = pyRound((nw - s) / 2);
  im = crop(im, left, top, left + s, top + s);
  return toCHW(im, cfg.mean, cfg.std, out, offset);
}

// Pillow's bicubic resize (support 2, a = -0.5, 22-bit fixed point), see raster.ts resizePIL.
const PBITS = 22;
const PREC = 1 << PBITS;
const bicubic = (x: number): number => {
  if (x < 0) x = -x;
  if (x < 1) return ((-0.5 + 2) * x - (-0.5 + 3)) * x * x + 1;
  if (x < 2) return (((x - 5) * x + 8) * x - 4) * -0.5;
  return 0;
};

interface Coeffs {
  ksize: number;
  kk: Int32Array;
  bounds: Int32Array;
}
const coeffCache = new Map<string, Coeffs>();

/** Pillow's precompute_coeffs + normalize_coeffs_8bpc for output indices [from, to) of an inSize -> outSize resize. */
function coeffsFor(inSize: number, outSize: number, from: number, to: number): Coeffs {
  const key = `${inSize}:${outSize}:${from}:${to}`;
  const hit = coeffCache.get(key);
  if (hit) return hit;
  const scale = inSize / outSize;
  const filterscale = Math.max(1, scale);
  const support = 2 * filterscale;
  const ksize = Math.ceil(support) * 2 + 1;
  const count = to - from;
  const kk = new Int32Array(count * ksize);
  const bounds = new Int32Array(count * 2);
  const k = new Float64Array(ksize);
  for (let o = 0; o < count; o++) {
    const center = (from + o + 0.5) * scale;
    const ss = 1 / filterscale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    let ww = 0;
    for (let x = 0; x < xmax; x++) {
      const w = bicubic((x + xmin - center + 0.5) * ss);
      k[x] = w;
      ww += w;
    }
    for (let x = 0; x < xmax; x++) {
      const v = ww !== 0 ? k[x] / ww : k[x];
      kk[o * ksize + x] = v < 0 ? Math.trunc(-0.5 + v * PREC) : Math.trunc(0.5 + v * PREC);
    }
    bounds[o * 2] = xmin;
    bounds[o * 2 + 1] = xmax;
  }
  if (coeffCache.size > 64) coeffCache.clear();
  const c = { ksize, kk, bounds };
  coeffCache.set(key, c);
  return c;
}

const lutCache = new Map<string, Float32Array>();
/** value/255 normalised per channel, as float32 (same double arithmetic as toCHW), [3 * 256]. */
function normLut(mean: number[], std: number[]): Float32Array {
  const key = `${mean.join(",")}|${std.join(",")}`;
  let l = lutCache.get(key);
  if (!l) {
    l = new Float32Array(3 * 256);
    for (let c = 0; c < 3; c++) for (let v = 0; v < 256; v++) l[c * 256 + v] = (v / 255 - mean[c]) / std[c];
    lutCache.set(key, l);
  }
  return l;
}

/**
 * Same result as preprocess() (bit for bit, see the unit test) in about a third of the time: the
 * bicubic resize is computed only for the rows and columns that survive the centre crop, with
 * 8-bit RGB intermediates and a lookup table for the normalisation.
 */
export function preprocessFast(img: Raster, cfg: Pick<ClipConfig, "image_size" | "mean" | "std">, out?: Float32Array, offset = 0): Float32Array {
  const s = cfg.image_size;
  const { w, h } = img;
  let nw: number;
  let nh: number;
  if (w <= h) {
    nw = s;
    nh = Math.trunc((s * h) / w);
  } else {
    nw = Math.trunc((s * w) / h);
    nh = s;
  }
  const top = pyRound((nh - s) / 2);
  const left = pyRound((nw - s) / 2);
  const dst = out ?? new Float32Array(3 * s * s);
  const lut = normLut(cfg.mean, cfg.std);
  const plane = s * s;
  const src = img.data;
  const needH = nw !== w;
  const needV = nh !== h;

  // rows of the (horizontally resized) image the vertical pass reads
  const vc = needV ? coeffsFor(h, nh, top, top + s) : null;
  const y0 = vc ? vc.bounds[0] : top;
  const y1 = vc ? vc.bounds[(s - 1) * 2] + vc.bounds[(s - 1) * 2 + 1] : top + s;
  const rows = y1 - y0;
  const rowLen = s * 3;
  const mid = new Uint8Array(rows * rowLen); // RGB, columns [left, left + s)

  if (needH) {
    const hc = coeffsFor(w, nw, left, left + s);
    const { ksize, kk, bounds } = hc;
    const half = PREC >> 1;
    const top8 = PREC * 256;
    for (let y = 0; y < rows; y++) {
      const rowOff = (y + y0) * w * 4;
      let q = y * rowLen;
      for (let x = 0; x < s; x++) {
        const xmin = bounds[x * 2];
        const xmax = bounds[x * 2 + 1];
        const kb = x * ksize;
        let r = half;
        let g = half;
        let b = half;
        let p = rowOff + xmin * 4;
        for (let i = 0; i < xmax; i++, p += 4) {
          const c = kk[kb + i];
          r += src[p] * c;
          g += src[p + 1] * c;
          b += src[p + 2] * c;
        }
        mid[q++] = r >= top8 ? 255 : r <= 0 ? 0 : r >> PBITS;
        mid[q++] = g >= top8 ? 255 : g <= 0 ? 0 : g >> PBITS;
        mid[q++] = b >= top8 ? 255 : b <= 0 ? 0 : b >> PBITS;
      }
    }
  } else {
    for (let y = 0; y < rows; y++) {
      let p = ((y + y0) * w + left) * 4;
      let q = y * rowLen;
      for (let x = 0; x < s; x++, p += 4) {
        mid[q++] = src[p];
        mid[q++] = src[p + 1];
        mid[q++] = src[p + 2];
      }
    }
  }

  const acc = new Int32Array(rowLen);
  const half = PREC >> 1;
  const top8 = PREC * 256;
  for (let y = 0; y < s; y++) {
    const o = offset + y * s;
    if (vc) {
      const ymin = vc.bounds[y * 2] - y0;
      const ymax = vc.bounds[y * 2 + 1];
      const kb = y * vc.ksize;
      acc.fill(half);
      for (let i = 0; i < ymax; i++) {
        const c = vc.kk[kb + i];
        const base = (ymin + i) * rowLen;
        for (let j = 0; j < rowLen; j++) acc[j] += mid[base + j] * c;
      }
      for (let x = 0, j = 0; x < s; x++, j += 3) {
        const r = acc[j];
        const g = acc[j + 1];
        const b = acc[j + 2];
        dst[o + x] = lut[r >= top8 ? 255 : r <= 0 ? 0 : r >> PBITS];
        dst[o + plane + x] = lut[256 + (g >= top8 ? 255 : g <= 0 ? 0 : g >> PBITS)];
        dst[o + 2 * plane + x] = lut[512 + (b >= top8 ? 255 : b <= 0 ? 0 : b >> PBITS)];
      }
    } else {
      const base = y * rowLen;
      for (let x = 0, j = base; x < s; x++, j += 3) {
        dst[o + x] = lut[mid[j]];
        dst[o + plane + x] = lut[256 + mid[j + 1]];
        dst[o + 2 * plane + x] = lut[512 + mid[j + 2]];
      }
    }
  }
  return dst;
}

/** Softmax over all prompts (logit scale 100), summed over the first nPositive. */
export function positiveShare(img: Float32Array, text: Float32Array[], nPositive: number, logitScale = 100): number {
  const logits = text.map((t) => {
    let d = 0;
    for (let i = 0; i < t.length; i++) d += img[i] * t[i];
    return logitScale * d;
  });
  const m = Math.max(...logits);
  const e = logits.map((l) => Math.exp(l - m));
  const sum = e.reduce((a, b) => a + b, 0);
  let pos = 0;
  for (let i = 0; i < nPositive; i++) pos += e[i];
  return pos / sum;
}

export function l2normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

// ----------------------------------------------------------------------------- text

let textP: Promise<Map<string, Float32Array>> | null = null;

/** Every precomputed prompt embedding by prompt text. */
export function precomputedText(): Promise<Map<string, Float32Array>> {
  textP ??= assets.json<TextFile>("text_embeddings.json").then((f) => {
    const m = new Map<string, Float32Array>();
    for (const [k, list] of Object.entries(f.prompts)) list.forEach((p, i) => m.set(p, Float32Array.from(f.embeddings[k][i])));
    return m;
  });
  return textP;
}

/** The fixed prompt lists shipped with the model (same names as text_embeddings.json). */
export async function promptList(name: string): Promise<string[]> {
  const f = await assets.json<TextFile>("text_embeddings.json");
  return f.prompts[name] ?? [];
}

const customCache = new Map<string, Float32Array>();

export class PromptsUnavailable extends Error {}

/** Embeddings for these prompts: precomputed, else the text encoder (custom prompts). */
export async function textFeatures(prompts: string[]): Promise<Float32Array[]> {
  const pre = await precomputedText();
  const missing = prompts.filter((p) => !pre.has(p) && !customCache.has(p));
  if (missing.length) {
    const cfg = await clipConfig();
    if (!cfg.textual?.length || !cfg.vocab) throw new PromptsUnavailable("custom prompts need the text model, which is not deployed");
    const tok = await tokenizer();
    const sess = await textualSession();
    const ort = await getOrt();
    const ids = tok.encodeBatch(missing);
    const t = new ort.Tensor("int64", ids, [missing.length, tok.contextLength]);
    const r = await sess.session.run({ [sess.session.inputNames[0]]: t });
    const out = r[sess.session.outputNames[0]].data as Float32Array;
    const d = out.length / missing.length;
    missing.forEach((p, i) => customCache.set(p, l2normalize(out.slice(i * d, (i + 1) * d))));
  }
  return prompts.map((p) => pre.get(p) ?? customCache.get(p)!);
}

function textualSession(): Promise<LoadedSession> {
  textualP ??= (async () => {
    const cfg = await clipConfig();
    return createSession(await loadParts(cfg.textual), false);
  })().catch((e) => {
    textualP = null;
    throw e;
  });
  return textualP;
}

// ----------------------------------------------------------------------------- scoring

/** Images per run: 8 is the best ms/image on WebGPU; WebAssembly is flat in batch size (and uses more memory when bigger). */
const BATCH = 8;

/**
 * One batch through the visual model. A GPU failure after the warm-up (lost device, out of
 * memory on a phone) falls back to WebAssembly once and repeats the batch.
 */
async function runBatch(x: Float32Array, n: number, size: number): Promise<Float32Array> {
  const ort = await getOrt();
  for (let attempt = 0; ; attempt++) {
    const ls = await visualSession();
    const gpu = ls.device === "WebGPU";
    try {
      const input = new ort.Tensor("float32", gpu ? x.slice() : x, [n, 3, size, size]); // the worker takes ownership of the buffer
      const r = await ls.session.run({ [ls.session.inputNames[0]]: input });
      return r[ls.session.outputNames[0]].data as Float32Array;
    } catch (e) {
      if (!gpu || attempt) throw e;
      console.warn("[clip] WebGPU run failed, switching to WebAssembly", e);
      gpuBroken = true;
      visualP = null;
    }
  }
}

/** Normalised image embeddings. */
export async function imageFeatures(images: Raster[]): Promise<Float32Array[]> {
  if (!images.length) return [];
  const cfg = await clipConfig();
  await visualSession();
  const s = cfg.image_size;
  const per = 3 * s * s;
  const out: Float32Array[] = [];
  const prepare = (i: number) =>
    timed("clip.preprocess", () => {
      const batch = images.slice(i, i + BATCH);
      const x = new Float32Array(batch.length * per);
      batch.forEach((im, j) => preprocessFast(im, cfg, x, j * per));
      return { x, n: batch.length };
    });
  let cur = prepare(0);
  for (let i = 0; i < images.length; i += BATCH) {
    // the run is awaited only after the next batch is preprocessed: the GPU / worker computes meanwhile
    const run = timed("clip.run", () => runBatch(cur.x, cur.n, s));
    const next = i + BATCH < images.length ? prepare(i + BATCH) : null;
    const f = await run;
    const d = f.length / cur.n;
    for (let j = 0; j < cur.n; j++) out.push(l2normalize(f.slice(j * d, (j + 1) * d)));
    if (next) cur = next;
  }
  return out;
}

/**
 * ClipScorer.positive_probability: for each image, the softmax share of the positive prompts.
 * Throws PromptsUnavailable when a prompt is not precomputed and the text model is missing.
 */
export async function positiveProbability(images: Raster[], positive: string[], negative: string[]): Promise<number[]> {
  const pos = positive.map((p) => p.trim()).filter(Boolean);
  const neg = negative.map((p) => p.trim()).filter(Boolean);
  if (!images.length || !pos.length) return images.map(() => 0);
  const text = await textFeatures([...pos, ...neg]);
  const cfg = await clipConfig();
  const feats = await timed("clip.image", () => imageFeatures(images));
  perfAdd("clip.images", 0, images.length);
  return feats.map((f) => positiveShare(f, text, pos.length, cfg.logit_scale ?? 100));
}

/** Positive and negative prompts of one zero-shot question. */
export interface PromptSet {
  positive: string[];
  negative: string[];
}

/** Positive share of already computed embeddings for several prompt sets: `result[name][i]` is image i's score for set `name`. */
export async function scoreFeatures(feats: Float32Array[], sets: Record<string, PromptSet>): Promise<Record<string, number[]>> {
  const cfg = await clipConfig();
  const out: Record<string, number[]> = {};
  for (const [name, set] of Object.entries(sets)) {
    const pos = set.positive.map((p) => p.trim()).filter(Boolean);
    const neg = set.negative.map((p) => p.trim()).filter(Boolean);
    if (!pos.length) {
      out[name] = feats.map(() => 0);
      continue;
    }
    const text = await textFeatures([...pos, ...neg]);
    out[name] = feats.map((f) => positiveShare(f, text, pos.length, cfg.logit_scale ?? 100));
  }
  return out;
}

/**
 * Embed `images` once and score each against every prompt set (abs / sleeves / face / filter):
 * `result[name][i]` equals positiveProbability([image i], set.positive, set.negative)[0] (the
 * image side is computed once instead of once per set). Throws PromptsUnavailable like it.
 */
export async function scoreImageSets(images: Raster[], sets: Record<string, PromptSet>): Promise<Record<string, number[]>> {
  if (!images.length) return Object.fromEntries(Object.keys(sets).map((k) => [k, []]));
  const feats = await timed("clip.image", () => imageFeatures(images));
  perfAdd("clip.images", 0, images.length);
  return scoreFeatures(feats, sets);
}

/** Download + load the model and compile the GPU shaders now (call while photos decode); resolves to the device name. */
export const prepareClip = (): Promise<string> => clipDevice();

/** Where CLIP runs once loaded (for messages). */
export async function clipDevice(): Promise<string> {
  return (await visualSession()).device;
}

// ----------------------------------------------------------------------------- tokenizer

/** open_clip's SimpleTokenizer (port of services/clip_tokenizer.py; ftfy's fix_text is not ported). */
export class ClipTokenizer {
  private encoder = new Map<string, number>();
  private ranks = new Map<string, number>();
  private cache = new Map<string, string>();
  private byteEncoder: string[];
  private pat = /<start_of_text>|<end_of_text>|'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/giu;
  readonly sot: number;
  readonly eot: number;

  constructor(
    mergesText: string,
    readonly contextLength = 77,
  ) {
    const [byByte, ordered] = bytesToUnicode();
    this.byteEncoder = byByte;
    const lines = mergesText.split("\n").slice(1, 49152 - 256 - 2 + 1);
    const merges = lines.map((l) => l.split(" ") as [string, string]);
    // vocabulary order = the byte encoder's dict order (printable bytes first), like open_clip
    const vocab = [...ordered];
    vocab.push(...ordered.map((v) => v + "</w>"));
    for (const m of merges) vocab.push(m.join(""));
    vocab.push("<start_of_text>", "<end_of_text>");
    vocab.forEach((v, i) => this.encoder.set(v, i));
    merges.forEach((m, i) => this.ranks.set(m[0] + " " + m[1], i));
    this.cache.set("<start_of_text>", "<start_of_text>");
    this.cache.set("<end_of_text>", "<end_of_text>");
    this.sot = this.encoder.get("<start_of_text>")!;
    this.eot = this.encoder.get("<end_of_text>")!;
  }

  private bpe(token: string): string {
    const c = this.cache.get(token);
    if (c !== undefined) return c;
    const chars = [...token];
    let word = [...chars.slice(0, -1), chars[chars.length - 1] + "</w>"];
    if (word.length < 2) return token + "</w>";
    for (;;) {
      let best: string | null = null;
      let bestRank = Infinity;
      for (let i = 0; i < word.length - 1; i++) {
        const r = this.ranks.get(word[i] + " " + word[i + 1]);
        if (r !== undefined && r < bestRank) {
          bestRank = r;
          best = word[i] + " " + word[i + 1];
        }
      }
      if (best === null) break;
      const [first, second] = best.split(" ");
      const nw: string[] = [];
      let i = 0;
      while (i < word.length) {
        const j = word.indexOf(first, i);
        if (j < 0) {
          nw.push(...word.slice(i));
          break;
        }
        nw.push(...word.slice(i, j));
        i = j;
        if (word[i] === first && i < word.length - 1 && word[i + 1] === second) {
          nw.push(first + second);
          i += 2;
        } else {
          nw.push(word[i]);
          i += 1;
        }
      }
      word = nw;
      if (word.length === 1) break;
    }
    const out = word.join(" ");
    this.cache.set(token, out);
    return out;
  }

  encode(text: string): number[] {
    const ids: number[] = [];
    const clean = htmlUnescape(htmlUnescape(text.normalize("NFC")).trim())
      .split(/\s+/)
      .join(" ")
      .trim()
      .toLowerCase();
    const enc = new TextEncoder();
    for (const m of clean.matchAll(this.pat)) {
      const t = [...enc.encode(m[0])].map((b) => this.byteEncoder[b]).join("");
      for (const piece of this.bpe(t).split(" ")) {
        const id = this.encoder.get(piece);
        if (id !== undefined) ids.push(id);
      }
    }
    return ids;
  }

  /** int64 token ids, [n, contextLength], zero padded. */
  encodeBatch(texts: string[]): BigInt64Array {
    const L = this.contextLength;
    const out = new BigInt64Array(texts.length * L);
    texts.forEach((t, i) => {
      let toks = [this.sot, ...this.encode(t), this.eot];
      if (toks.length > L) {
        toks = toks.slice(0, L);
        toks[L - 1] = this.eot;
      }
      toks.forEach((v, j) => (out[i * L + j] = BigInt(v)));
    });
    return out;
  }
}

/** [unicode char by byte value, the same chars in open_clip's dict order]. */
function bytesToUnicode(): [string[], string[]] {
  const bs: number[] = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  const out: string[] = new Array(256);
  bs.forEach((b, i) => (out[b] = String.fromCharCode(cs[i])));
  return [out, cs.map((c) => String.fromCharCode(c))];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function htmlUnescape(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

let tokenizerP: Promise<ClipTokenizer> | null = null;
function tokenizer(): Promise<ClipTokenizer> {
  tokenizerP ??= (async () => {
    const cfg = await clipConfig();
    const gz = await assets.bytes(cfg.vocab!);
    return new ClipTokenizer(strFromU8(gunzipSync(gz)), cfg.context_length || 77);
  })();
  return tokenizerP;
}
