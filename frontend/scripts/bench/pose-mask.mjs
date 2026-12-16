import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const dataDir = resolve(import.meta.dirname, "..", "..", "..", "data");
const python = join(dataDir, "..", ".venv", "Scripts", "python");
const rel = JSON.parse(execFileSync(python, ["-I", "-c", "import sqlite3,json,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(json.dumps([r[0] for r in c.execute('select original_path from photos where landmarks_status=\\'ok\\' order by id limit 1')]))", join(dataDir, "physiquelapse.db")]).toString());
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const page = await browser.newPage();
await page.goto("http://127.0.0.1:4183/PhysiqueLapse/"); await page.waitForLoadState("networkidle"); await page.waitForTimeout(1500);
const b64 = readFileSync(join(dataDir, rel[0])).toString("base64");
const out = await page.evaluate(async (b64) => {
  const base = "/PhysiqueLapse/src/web/"; const { db } = await import(`${base}db.ts`); await db.open();
  const P = await import(`${base}services/pose.ts`), I = await import(`${base}imaging.ts`), M = await import(`${base}services/measure.ts`);
  const bmp = await I.decode(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
  const c = I.resizeLongSide(bmp, 1280);
  await P.warmPose({ masks: true });
  const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
  const r = { dims: [c.width, c.height] };
  const T = []; const S = []; const E = []; const D = []; let mask;
  for (let i = 0; i < 7; i++) {
    let t = performance.now(); const d = await P.detectImage(c, { tta: false, masks: true }); T.push(performance.now() - t); mask = d.mask;
    t = performance.now(); const png = await P.maskToPng(mask); E.push(performance.now() - t);
    t = performance.now(); const bm = await M.decodeMaskPng(png); D.push(performance.now() - t);
  }
  const NT = []; for (let i = 0; i < 7; i++) { const t = performance.now(); await P.detectImage(c, { tta: false, masks: false }); NT.push(performance.now() - t); }
  // loop only
  const t = performance.now(); for (let i = 0; i < 5; i++) { const px = new Uint32Array(mask.width * mask.height); for (let k = 0; k < px.length; k++) { const v = mask.data[k]; const b = v <= 0 ? 0 : v >= 1 ? 255 : Math.floor(v * 255); px[k] = 0xff000000 | (b << 16) | (b << 8) | b; } } r.loopMs = (performance.now() - t) / 5;
  const t2 = performance.now(); for (let i = 0; i < 5; i++) mask.data.slice(); r.sliceMs = (performance.now() - t2) / 5;
  r.detectMask = med(T); r.detectNoMask = med(NT); r.maskToPng = med(E); r.decodeMaskPng = med(D); r.mask = [mask.width, mask.height];
  return r;
}, b64);
console.log(out);
await browser.close();
