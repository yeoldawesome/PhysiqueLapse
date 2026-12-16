/** first-call (model load + first detect) vs steady-state, per photo series. node pose-first.mjs <n> <variant> <gpu|cpu> */
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const N = Number(process.argv[2] ?? 12), VARIANT = process.argv[3] ?? "heavy", DELEGATE = (process.argv[4] ?? "gpu").toUpperCase();
const dataDir = resolve(import.meta.dirname, "..", "..", "..", "data");
const URL = process.env.PL_WEB_URL ?? "http://127.0.0.1:4183/PhysiqueLapse/";
const python = join(dataDir, "..", ".venv", "Scripts", "python");
const all = JSON.parse(execFileSync(python, ["-I", "-c", "import sqlite3,json,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(json.dumps([list(r) for r in c.execute('select id, original_path from photos where landmarks_status=\\'ok\\' order by id')]))", join(dataDir, "physiquelapse.db")], { maxBuffer: 1e8 }).toString());
const rows = Array.from({ length: N }, (_, i) => all[Math.floor((i * all.length) / N)]);
const ARGS = ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"];
const browser = process.env.PROFILE ? await chromium.launchPersistentContext(process.env.PROFILE, { args: ARGS }) : await chromium.launch({ args: ARGS });
const page = process.env.PROFILE ? browser.pages()[0] ?? (await browser.newPage()) : await browser.newPage();
await page.goto(URL); await page.waitForLoadState("networkidle"); await page.waitForTimeout(1500);
const mod = process.env.MOD ?? "pose";
await page.evaluate(async ({ delegate, mod, mask, v }) => {
  const base = "/PhysiqueLapse/src/web/";
  const { db } = await import(`${base}db.ts`); await db.open();
  (await import(`${base}settings.ts`)).saveSettings({ pose_model: window.VARIANT = v }); window.MASKS = mask; window.P = await import(`${base}services/${mod}.ts`); window.I = await import(`${base}imaging.ts`);
  if (delegate === "CPU") window.P.usePoseCpu(true);
}, { v: VARIANT, delegate: DELEGATE, mod, mask: process.env.MASKS !== "0" });
const t0 = await page.evaluate(async (v) => { const t = performance.now(); await window.P.getLandmarker(1, v, window.MASKS); return performance.now() - t; }, VARIANT);
console.log(`getLandmarker (model load) ${t0.toFixed(0)} ms`);
const series = [];
for (const [, rel] of rows) {
  const b64 = readFileSync(join(dataDir, rel)).toString("base64");
  series.push(await page.evaluate(async (b64) => {
    const { P, I } = window; const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" });
    let t = performance.now(); const bmp = await I.decode(blob); const dec = performance.now() - t;
    t = performance.now(); const c = I.resizeLongSide(bmp, 1280); const rs = performance.now() - t;
    t = performance.now(); await P.detectImage(c, { tta: false, masks: window.MASKS }); const det = performance.now() - t;
    bmp.close(); return [dec, rs, det];
  }, b64));
}
console.log("decode/resize/detect ms per photo:\n" + series.map((s) => s.map((x) => x.toFixed(0)).join("/")).join("  "));
await browser.close();
