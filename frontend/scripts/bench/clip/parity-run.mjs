// node parity-run.mjs <outdir>  : CLIP_WORK = dir containing work/ (models) and parity/ (tensors.f32). Writes <outdir>/emb_<name>.f32
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const here = import.meta.dirname;
const outdir = process.argv[2];
const port = 4192;
const srv = spawn("node", [join(here, "server.mjs"), String(port), "0", here, join(here, "..", "..", "..", "public"), process.env.CLIP_WORK], { stdio: "inherit" });
await new Promise((r) => setTimeout(r, 700));
const Q = { session: { disable_quant_qdq: "1" } };
const variants = [
  { name: "int8w_wasm_old", ep: "wasm", model: "/work/visual.int8w.onnx" },
  { name: "int8w_wasm_noqdq", ep: "wasm", model: "/work/visual.int8w.onnx", extra: Q },
  { name: "int8w_webgpu", ep: "webgpu", model: "/work/visual.int8w.onnx" },
  { name: "fp32_wasm", ep: "wasm", model: "/work/visual.fp32.onnx", extra: Q },
  ...(process.argv[3] === "fp16" ? [{ name: "fp16_webgpu", ep: "webgpu", model: "/work/visual.fp16.onnx" }] : []),
];
try {
  const browser = await chromium.launch({ channel: "chrome", args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"] });
  for (const v of variants) {
    const page = await (await browser.newContext()).newPage();
    await page.goto(`http://127.0.0.1:${port}/page.html`);
    await page.waitForFunction("window.ready");
    const r = await page.evaluate((c) => window.runTensors(c), { ...v, tensors: "/parity/tensors.f32", threads: 4 });
    writeFileSync(join(outdir, `emb_${v.name}.f32`), Buffer.from(new Float32Array(r.emb).buffer));
    console.log(v.name, "N", r.N, "total ms", Math.round(r.ms), "ms/img", (r.ms / r.N).toFixed(1));
    await page.context().close();
  }
  await browser.close();
} finally { srv.kill(); }
