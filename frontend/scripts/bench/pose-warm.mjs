/** Does a blank-image warm-up compile everything? node pose-warm.mjs <variant> <masks 0|1> */
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const VARIANT = process.argv[2] ?? "heavy", MASKS = process.argv[3] !== "0";
const dataDir = resolve(import.meta.dirname, "..", "..", "..", "data");
const python = join(dataDir, "..", ".venv", "Scripts", "python");
const rel = JSON.parse(execFileSync(python, ["-I", "-c", "import sqlite3,json,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(json.dumps([r[0] for r in c.execute('select original_path from photos where landmarks_status=\\'ok\\' order by id limit 3')]))", join(dataDir, "physiquelapse.db")]).toString());
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const page = await browser.newPage();
await page.goto(process.env.PL_WEB_URL ?? "http://127.0.0.1:4183/PhysiqueLapse/"); await page.waitForLoadState("networkidle"); await page.waitForTimeout(1500);
await page.evaluate(async (V) => { window.V = V; const base = "/PhysiqueLapse/src/web/"; const { db } = await import(`${base}db.ts`); await db.open(); (await import(`${base}settings.ts`)).saveSettings({ pose_model: window.V }); window.P = await import(`${base}services/pose.ts`); window.I = await import(`${base}imaging.ts`); }, VARIANT);
const out = await page.evaluate(async ({ v, masks }) => {
  const { P } = window; const r = {};
  let t = performance.now(); await P.getLandmarker(1, v, masks); r.load = performance.now() - t;
  const c = new OffscreenCanvas(1280, 960); const g = c.getContext("2d"); g.fillStyle = "#777"; g.fillRect(0, 0, 1280, 960);
  t = performance.now(); const w = await P.detectImage(c, { tta: false, masks }); r.warm = performance.now() - t; r.warmFound = w.n; return r;
}, { v: VARIANT, masks: MASKS });
console.log(JSON.stringify(out));
for (const p of rel) {
  const b64 = readFileSync(join(dataDir, p)).toString("base64");
  const r = await page.evaluate(async ({ b64, masks }) => { const { P, I } = window; const bmp = await I.decode(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" })); const c = I.resizeLongSide(bmp, 1280); const t = performance.now(); const r = await P.detectImage(c, { tta: false, masks }); return [performance.now() - t, r.n]; }, { b64, masks: MASKS });
  console.log("photo detect ms", r[0].toFixed(0), "people", r[1]);
}
await browser.close();
