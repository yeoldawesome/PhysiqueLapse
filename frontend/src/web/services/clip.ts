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
 * ONNX Runtime Web runs on WebAssembly (SIMD; threads when the page is cross-origin isolated).
 * Model bytes are kept in Cache Storage so the ~90 MB download happens once.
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

/** onnxruntime-web, configured once (wasm files from public/ort, never a CDN). */
export function getOrt(): Promise<Ort> {
  if (ortOverride) return Promise.resolve(ortOverride);
  ortP ??= (async () => {
    const ort = (await import("onnxruntime-web")) as unknown as Ort;
    ort.env.wasm.wasmPaths = `${BASE}ort/`;
    const iso = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
    ort.env.wasm.numThreads = iso ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    ort.env.logLevel = "error";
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

async function createSession(bytes: Uint8Array, preferGpu: boolean): Promise<LoadedSession> {
  const ort = await getOrt();
  const opts: OrtNS.InferenceSession.SessionOptions = { graphOptimizationLevel: "all" };
  const gpuOk = preferGpu && typeof navigator !== "undefined" && "gpu" in navigator && !ortOverride;
  if (gpuOk) {
    try {
      const s = await ort.InferenceSession.create(bytes, { ...opts, executionProviders: ["webgpu", "wasm"] });
      return { session: s, device: "WebGPU" };
    } catch (e) {
      console.warn("[clip] WebGPU session failed, using WebAssembly", e);
    }
  }
  const s = await ort.InferenceSession.create(bytes, { ...opts, executionProviders: ["wasm"] });
  return { session: s, device: "WebAssembly" };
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
    // int8 (MatMulInteger) kernels only exist on the CPU/wasm side; fp16-weight models can use WebGPU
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

const BATCH = 8;

/** Normalised image embeddings. */
export async function imageFeatures(images: Raster[]): Promise<Float32Array[]> {
  if (!images.length) return [];
  const cfg = await clipConfig();
  const { session } = await visualSession();
  const ort = await getOrt();
  const s = cfg.image_size;
  const per = 3 * s * s;
  const out: Float32Array[] = [];
  for (let i = 0; i < images.length; i += BATCH) {
    const batch = images.slice(i, i + BATCH);
    const x = new Float32Array(batch.length * per);
    batch.forEach((im, j) => preprocess(im, cfg, x, j * per));
    const r = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", x, [batch.length, 3, s, s]) });
    const f = r[session.outputNames[0]].data as Float32Array;
    const d = f.length / batch.length;
    for (let j = 0; j < batch.length; j++) out.push(l2normalize(f.slice(j * d, (j + 1) * d)));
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
