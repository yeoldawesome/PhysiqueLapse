#!/usr/bin/env node
/**
 * Put everything the web build serves besides its own code into frontend/public/ (git-ignored):
 *   public/mediapipe/   MediaPipe Tasks WebAssembly (from node_modules)
 *   public/ort/         ONNX Runtime Web WebAssembly (from node_modules)
 *   public/models/      pose_landmarker_{lite,full,heavy}.task, face_detection_yunet_2023mar.onnx,
 *                       face_recognition_sface_2021dec.onnx (downloaded once; copied from ../data/models when present)
 * The CLIP image model (public/models/clip/) is built by backend/scripts/build_clip_web.py.
 *
 * Runs before `npm run dev:web` / `npm run build:web`. Downloads are skipped when the file exists.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const pub = join(root, "public");
const dataModels = join(root, "..", "data", "models");

function copyDir(src, dest, filter = () => true) {
  mkdirSync(dest, { recursive: true });
  for (const f of readdirSync(src)) {
    if (!filter(f)) continue;
    const s = join(src, f);
    const d = join(dest, f);
    if (!existsSync(d) || statSync(d).size !== statSync(s).size) copyFileSync(s, d);
  }
}

copyDir(join(root, "node_modules", "@mediapipe", "tasks-vision", "wasm"), join(pub, "mediapipe"));
copyDir(join(root, "node_modules", "onnxruntime-web", "dist"), join(pub, "ort"), (f) => /^ort-wasm.*\.(wasm|mjs)$/.test(f));

const MODELS = {
  "pose_landmarker_lite.task": "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task",
  "pose_landmarker_full.task": "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task",
  "pose_landmarker_heavy.task": "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task",
  "face_detection_yunet_2023mar.onnx": "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
  "face_recognition_sface_2021dec.onnx": "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
};

const models = join(pub, "models");
mkdirSync(models, { recursive: true });
for (const [name, url] of Object.entries(MODELS)) {
  const dest = join(models, name);
  if (existsSync(dest) && statSync(dest).size > 100_000) continue;
  const local = join(dataModels, name);
  if (existsSync(local) && statSync(local).size > 100_000) {
    copyFileSync(local, dest);
    console.log(`copied ${name} from data/models`);
    continue;
  }
  console.log(`downloading ${name}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100_000) throw new Error(`${url}: suspiciously small download (${buf.length} bytes)`);
  writeFileSync(dest, buf);
}
console.log("web assets ready in public/");
