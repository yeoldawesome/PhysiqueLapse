/** Filter path: detectPoses(512 px canvas, numPoses 2): old (masks always on) vs new (no-mask instance). node pose-filter.mjs <n> <variant> <gpu|cpu> */
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const N = Number(process.argv[2] ?? 30), VARIANT = process.argv[3] ?? "heavy", DELEGATE = (process.argv[4] ?? "gpu").toUpperCase();
const dataDir = resolve(import.meta.dirname, "..", "..", "..", "data");
const python = join(dataDir, "..", ".venv", "Scripts", "python");
const all = JSON.parse(execFileSync(python, ["-I", "-c", "import sqlite3,json,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(json.dumps([list(r) for r in c.execute('select id, original_path from photos order by id')]))", join(dataDir, "physiquelapse.db")], { maxBuffer: 1e8 }).toString());
const rows = Array.from({ length: N }, (_, i) => all[Math.floor((i * all.length) / N)]);
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const page = await browser.newPage();
await page.goto(process.env.PL_WEB_URL ?? "http://127.0.0.1:4183/PhysiqueLapse/"); await page.waitForLoadState("networkidle"); await page.waitForTimeout(1500);
await page.evaluate(async ({ v, d }) => {
  const base = "/PhysiqueLapse/src/web/"; const { db } = await import(`${base}db.ts`); await db.open();
  (await import(`${base}settings.ts`)).saveSettings({ pose_model: v }); window.P = await import(`${base}services/pose.ts`); window.O = await import(`${base}services/pose_old_bench.ts`); window.I = await import(`${base}imaging.ts`);
  if (d === "CPU") { window.P.usePoseCpu(true); window.O.usePoseCpu(true); }
  const c = new OffscreenCanvas(512, 512); const g = c.getContext("2d"); g.fillStyle = "#777"; g.fillRect(0, 0, 512, 512);
  await window.O.getLandmarker(2, v); await window.P.getLandmarker(2, v, false);
  window.t = {}; let t = performance.now(); await window.O.detectPoses(c, { numPoses: 2 }); window.t.oldFirst = performance.now() - t;
  t = performance.now(); await window.P.detectPoses(c, { numPoses: 2 }); window.t.newFirst = performance.now() - t;
}, { v: VARIANT, d: DELEGATE });
const res = [];
for (const [id, rel] of rows) {
  const b64 = readFileSync(join(dataDir, rel)).toString("base64");
  res.push(await page.evaluate(async (b64) => {
    const { P, O, I } = window; const bmp = await I.decode(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
    const c = I.resizeLongSide(bmp, 512); const out = {};
    for (const [k, m] of [["old", O], ["new", P], ["old", O], ["new", P], ["old", O], ["new", P]]) { const t = performance.now(); const r = await m.detectPoses(c, { numPoses: 2 }); (out[k + "T"] ??= []).push(performance.now() - t); out[k] = r.poses; }
    bmp.close(); return out;
  }, b64));
}
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
console.log(VARIANT, DELEGATE, "512px numPoses2 median ms per photo: old", med(res.flatMap((r) => r.oldT)).toFixed(1), " new", med(res.flatMap((r) => r.newT)).toFixed(1));
let maxd = 0, mism = 0; for (const r of res) { if (r.old.length !== r.new.length) { mism++; continue; } r.old.forEach((p, i) => p.forEach((q, k) => { maxd = Math.max(maxd, Math.hypot(q.x_px - r.new[i][k].x_px, q.y_px - r.new[i][k].y_px), Math.abs(q.visibility - r.new[i][k].visibility) * 1000); })); }
console.log("pose count mismatches", mism, "max landmark diff (px or visibility*1000)", maxd, "poses found", res.filter((r) => r.new.length).length, "/", res.length);
console.log("first-call (cold) old/new ms", JSON.stringify(await page.evaluate(() => window.t)));
await browser.close();
