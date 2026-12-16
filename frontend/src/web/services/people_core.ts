/**
 * Face detector (YuNet) and recognizer (SFace) on onnxruntime-web, free of the database so it runs
 * in a Web Worker as well as on the page (see people.ts for what they do and how they were checked
 * against OpenCV).
 */
import type * as OrtNS from "onnxruntime-web";
import { warpAffineCv, type Raster } from "./raster";

export const ANALYSE_LONG_SIDE = 1280;
export const MIN_FACE_PX = 24;
export const SCORE_THRESHOLD = 0.6;
export const NMS_THRESHOLD = 0.3;
export const TOP_K = 5000;

export interface Engine {
  ort: typeof OrtNS;
  det: OrtNS.InferenceSession;
  rec: OrtNS.InferenceSession;
}

/** Fetch a model file (through the page's model cache when there is one). */
export async function fetchModel(base: string, name: string): Promise<Uint8Array> {
  const url = `${base}models/${name}`;
  const cache = typeof caches !== "undefined" ? await caches.open("pl-models-v1").catch(() => undefined) : undefined;
  let res = cache ? await cache.match(url) : undefined;
  if (!res) {
    res = await fetch(url);
    if (!res.ok) throw new Error(`face model missing (${url}: HTTP ${res.status})`);
    if (cache) await cache.put(url, res.clone()).catch(() => undefined);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function createEngine(ort: typeof OrtNS, load: (name: string) => Promise<Uint8Array>): Promise<Engine> {
  const [d, r] = await Promise.all([load("face_detection_yunet_2023mar.onnx"), load("face_recognition_sface_2021dec.onnx")]);
  const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all" as const, logSeverityLevel: 3 as const };
  return {
    ort,
    det: await ort.InferenceSession.create(freeIoShapes(d), opts),
    rec: await ort.InferenceSession.create(r, opts),
  };
}

// ----------------------------------------------------------------------------- ONNX shape patch

/**
 * YuNet's ONNX file declares a fixed 640 x 640 input (OpenCV's DNN module reshapes it at will;
 * ONNX Runtime does not). Drop the declared shapes of the graph inputs and outputs so any
 * (32-aligned) size runs: a minimal protobuf rewrite of ModelProto.graph.{input,output}.type.
 */
export function freeIoShapes(model: Uint8Array): Uint8Array {
  return rewrite(model, (f) => (f.no === 7 ? rewrite(f.data, (g) => (g.no === 11 || g.no === 12 ? rewrite(g.data, valueInfo) : g.data)) : f.data));
}
// ValueInfoProto.type (2) -> TypeProto.tensor_type (1) -> drop TypeProto.Tensor.shape (2)
const valueInfo = (f: PbField) =>
  f.no === 2 ? rewrite(f.data, (t) => (t.no === 1 ? rewrite(t.data, (x) => (x.no === 2 ? null : x.data)) : t.data)) : f.data;

interface PbField {
  no: number;
  wire: number;
  raw: Uint8Array; // the whole field (key + payload)
  data: Uint8Array; // the payload of a length-delimited field
}

function readVarint(b: Uint8Array, p: number): [number, number] {
  let v = 0;
  let mul = 1;
  for (;;) {
    const c = b[p++];
    v += (c & 0x7f) * mul;
    if (c < 0x80) return [v, p];
    mul *= 128;
  }
}

function writeVarint(v: number, out: number[]): void {
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
}

function fields(b: Uint8Array): PbField[] {
  const out: PbField[] = [];
  let p = 0;
  while (p < b.length) {
    const start = p;
    let key: number;
    [key, p] = readVarint(b, p);
    const wire = key & 7;
    const no = Math.floor(key / 8);
    let data = b.subarray(p, p);
    if (wire === 0) [, p] = readVarint(b, p);
    else if (wire === 1) p += 8;
    else if (wire === 5) p += 4;
    else if (wire === 2) {
      let len: number;
      [len, p] = readVarint(b, p);
      data = b.subarray(p, p + len);
      p += len;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
    out.push({ no, wire, raw: b.subarray(start, p), data });
  }
  return out;
}

/** Re-encode a message; fn returns the new payload of a length-delimited field, or null to drop it. */
function rewrite(b: Uint8Array, fn: (f: PbField) => Uint8Array | null): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const f of fields(b)) {
    if (f.wire !== 2) {
      parts.push(f.raw);
      continue;
    }
    const d = fn(f);
    if (d === null) continue;
    if (d === f.data) {
      parts.push(f.raw);
      continue;
    }
    const head: number[] = [];
    writeVarint(f.no * 8 + 2, head);
    writeVarint(d.length, head);
    parts.push(Uint8Array.from(head), d);
  }
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ----------------------------------------------------------------------------- YuNet

/** One face: [x, y, w, h, 5 x (lx, ly), score] like FaceDetectorYN's rows. */
export type Face = number[];

const STRIDES = [8, 16, 32];
export const padTo32 = (n: number) => (Math.trunc((n - 1) / 32) + 1) * 32;

/** FaceDetectorYN::postProcess before NMS: decode every anchor above the score threshold. */
export function yunetDecode(out: Record<string, Float32Array>, padW: number, padH: number, scoreThreshold = SCORE_THRESHOLD): Face[] {
  const faces: Face[] = [];
  const f = Math.fround;
  for (const s of STRIDES) {
    const cols = Math.trunc(padW / s);
    const rows = Math.trunc(padH / s);
    const cls = out[`cls_${s}`];
    const obj = out[`obj_${s}`];
    const bbox = out[`bbox_${s}`];
    const kps = out[`kps_${s}`];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const cs = Math.min(1, Math.max(0, cls[idx]));
        const os = Math.min(1, Math.max(0, obj[idx]));
        const score = f(Math.sqrt(f(cs * os)));
        if (score < scoreThreshold) continue;
        const cx = f((c + bbox[idx * 4]) * s);
        const cy = f((r + bbox[idx * 4 + 1]) * s);
        const w = f(Math.exp(bbox[idx * 4 + 2]) * s);
        const h = f(Math.exp(bbox[idx * 4 + 3]) * s);
        const face: Face = [f(cx - w / 2), f(cy - h / 2), w, h];
        for (let n = 0; n < 5; n++) {
          face.push(f((kps[idx * 10 + 2 * n] + c) * s));
          face.push(f((kps[idx * 10 + 2 * n + 1] + r) * s));
        }
        face.push(score);
        faces.push(face);
      }
    }
  }
  return faces;
}

/** cv::dnn::NMSBoxes on Rect2i(int(x), int(y), int(w), int(h)) (eta = 1). Returns kept indices. */
export function nmsBoxes(boxes: number[][], scores: number[], scoreThreshold: number, nmsThreshold: number, topK = 0): number[] {
  const order = scores
    .map((s, i) => [s, i] as [number, number])
    .filter(([s]) => s > scoreThreshold)
    .sort((a, b) => b[0] - a[0]); // Array.sort is stable, like std::stable_sort
  const cand = topK > 0 ? order.slice(0, topK) : order;
  const keep: number[] = [];
  const area = (b: number[]) => b[2] * b[3];
  for (const [, i] of cand) {
    let ok = true;
    for (const k of keep) {
      const a = boxes[i];
      const b = boxes[k];
      const x1 = Math.max(a[0], b[0]);
      const y1 = Math.max(a[1], b[1]);
      const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
      const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
      const inter = x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0;
      const union = area(a) + area(b) - inter;
      const overlap = union > 0 ? inter / union : 0;
      if (overlap > nmsThreshold) {
        ok = false;
        break;
      }
    }
    if (ok) keep.push(i);
  }
  return keep;
}

/** FaceDetectorYN.detect on an RGB raster: faces in its pixel coordinates. */
export async function detectFacesWith(e: Engine, img: Raster): Promise<Face[]> {
  const { det, ort } = e;
  const padW = padTo32(img.w);
  const padH = padTo32(img.h);
  const n = padW * padH;
  const x = new Float32Array(3 * n); // zero padding at the right / bottom
  const d = img.data;
  for (let y = 0; y < img.h; y++) {
    for (let xx = 0; xx < img.w; xx++) {
      const p = (y * img.w + xx) * 4;
      const q = y * padW + xx;
      x[q] = d[p + 2]; // B
      x[n + q] = d[p + 1]; // G
      x[2 * n + q] = d[p]; // R
    }
  }
  const r = await det.run({ [det.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, padH, padW]) });
  const outs: Record<string, Float32Array> = {};
  for (const k of det.outputNames) outs[k] = r[k].data as Float32Array;
  const faces = yunetDecode(outs, padW, padH);
  if (faces.length <= 1) return faces;
  const keep = nmsBoxes(
    faces.map((f) => [Math.trunc(f[0]), Math.trunc(f[1]), Math.trunc(f[2]), Math.trunc(f[3])]),
    faces.map((f) => f[14]),
    SCORE_THRESHOLD,
    NMS_THRESHOLD,
    TOP_K,
  );
  return keep.map((i) => faces[i]);
}

// ----------------------------------------------------------------------------- SFace

export const TEMPLATE: [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];
const DST_MEAN = [56.0262, 71.9008];

/**
 * FaceRecognizerSF::getSimilarityTransformMatrix (Umeyama on the 5 landmarks). The SVD there
 * reduces in 2-D to: rotation angle atan2(A10 - A01, A00 + A11), scale |(A00 + A11, A10 - A01)| / var.
 * Returns [a, b, tx, c, d, ty] mapping image pixels onto the 112 x 112 template.
 */
export function similarityTransform(src: [number, number][]): number[] {
  const f = Math.fround;
  const m0 = f(src.reduce((a, p) => f(a + f(p[0])), 0) / 5);
  const m1 = f(src.reduce((a, p) => f(a + f(p[1])), 0) / 5);
  const sd = src.map((p) => [f(f(p[0]) - m0), f(f(p[1]) - m1)]);
  const dd = TEMPLATE.map((p) => [f(f(p[0]) - f(DST_MEAN[0])), f(f(p[1]) - f(DST_MEAN[1]))]);
  let A00 = 0;
  let A01 = 0;
  let A10 = 0;
  let A11 = 0;
  for (let i = 0; i < 5; i++) {
    A00 += dd[i][0] * sd[i][0];
    A01 += dd[i][0] * sd[i][1];
    A10 += dd[i][1] * sd[i][0];
    A11 += dd[i][1] * sd[i][1];
  }
  A00 /= 5;
  A01 /= 5;
  A10 /= 5;
  A11 /= 5;
  const c = A00 + A11;
  const s = A10 - A01;
  const r = Math.hypot(c, s) || 1;
  let v = 0;
  for (let i = 0; i < 5; i++) v += sd[i][0] * sd[i][0] + sd[i][1] * sd[i][1];
  v /= 5;
  const scale = r / v;
  const R00 = c / r;
  const R01 = -s / r;
  const R10 = s / r;
  const R11 = c / r;
  const tx = f(DST_MEAN[0]) - scale * (R00 * m0 + R01 * m1);
  const ty = f(DST_MEAN[1]) - scale * (R10 * m0 + R11 * m1);
  return [R00 * scale, R01 * scale, tx, R10 * scale, R11 * scale, ty];
}

/** FaceRecognizerSF.alignCrop: the 112 x 112 aligned face (black outside the image). */
export function alignCrop(img: Raster, face: Face): Raster {
  const pts: [number, number][] = [];
  for (let n = 0; n < 5; n++) pts.push([face[4 + 2 * n], face[5 + 2 * n]]);
  return warpAffineCv(img, similarityTransform(pts), 112, 112, [0, 0, 0]);
}

/** FaceRecognizerSF.feature, L2-normalised and rounded like the desktop stores it. */
export async function faceFeatureWith(e: Engine, aligned: Raster): Promise<number[]> {
  const { rec, ort } = e;
  const n = 112 * 112;
  const x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    x[i] = aligned.data[i * 4]; // R (blobFromImage swapRB=true on the BGR crop)
    x[n + i] = aligned.data[i * 4 + 1];
    x[2 * n + i] = aligned.data[i * 4 + 2];
  }
  const r = await rec.run({ [rec.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, 112, 112]) });
  const f = r[rec.outputNames[0]].data as Float32Array;
  let nn = 0;
  for (const v of f) nn += v * v;
  const norm = Math.sqrt(nn) + 1e-9;
  return [...f].map((v) => Math.round((v / norm) * 1e6) / 1e6);
}

export interface Analysis {
  n_faces: number;
  feature: number[];
  det_score: number | null;
  face_px: number | null;
  aligned: Raster | null;
}

/**
 * Find the subject's face in a photo and fingerprint it. `small` is the photo with its long side
 * at most 1280 px; `scale` = original width / small width; `nose` in original pixels (or null).
 */
export async function analyseWith(e: Engine, small: Raster, scale: number, nose: { x_px: number; y_px: number } | null): Promise<Analysis> {
  const faces = await detectFacesWith(e, small);
  const out: Analysis = { n_faces: faces.length, feature: [], det_score: null, face_px: null, aligned: null };
  if (!faces.length) return out;
  let pick: Face | null = null;
  if (nose) {
    const nx = nose.x_px / scale;
    const ny = nose.y_px / scale;
    for (const f of faces) {
      const [x, y, w, h] = f;
      if (x - 0.1 * w <= nx && nx <= x + 1.1 * w && y - 0.1 * h <= ny && ny <= y + 1.1 * h && (pick === null || w * h > pick[2] * pick[3])) pick = f;
    }
  }
  if (!pick) for (const f of faces) if (pick === null || f[2] * f[3] > pick[2] * pick[3]) pick = f;
  out.det_score = pick![14];
  out.face_px = pick![2];
  if (pick![2] < MIN_FACE_PX) return out;
  out.aligned = alignCrop(small, pick!);
  out.feature = await faceFeatureWith(e, out.aligned);
  return out;
}

/** The browser path: decode, shrink to 1280 on a canvas, analyse. */
