/**
 * Pose micro-benchmark (agent "pose"): per-photo detect ms for each input path / instance type,
 * the floor (raw MediaPipe detect on a pre-decoded 1280 bitmap) and landmark parity.
 *   node scripts/bench/pose-micro.mjs <n photos> [heavy|full|lite] [gpu|cpu] [out.json]
 * Needs a dev server: npx vite --mode web --port 4183 --strictPort
 */
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const N = Number(process.argv[2] ?? 40);
const VARIANT = process.argv[3] ?? "heavy";
const DELEGATE = (process.argv[4] ?? "gpu").toUpperCase();
const OUT = process.argv[5];
const dataDir = resolve(import.meta.dirname, "..", "..", "..", "data");
const URL = process.env.PL_WEB_URL ?? "http://127.0.0.1:4183/PhysiqueLapse/";
const python = join(dataDir, "..", ".venv", "Scripts", "python");
const all = JSON.parse(execFileSync(python, ["-I", "-c",
  "import sqlite3,json,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(json.dumps([list(r) for r in c.execute('select id, original_path from photos where landmarks_status=\\'ok\\' order by id')]))",
  join(dataDir, "physiquelapse.db")], { maxBuffer: 1e8 }).toString());
const step = all.length / N;
const rows = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);

const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error" || m.text().startsWith("[pose]")) console.log("  [page]", m.text().slice(0, 200)); });
await page.goto(URL);
await page.waitForLoadState("networkidle");
await page.waitForTimeout(2000);
async function init() {
await page.waitForLoadState('networkidle'); await page.evaluate(async ({ variant, delegate, rep, lean }) => {
    const base = "/PhysiqueLapse/src/web/";
    const { db } = await import(`${base}db.ts`);
    await db.open();
    const w = window;
    (await import(`${base}settings.ts`)).saveSettings({ pose_model: variant });
  w.P = await import(`${base}services/pose.ts`);
    w.O = await import(`${base}services/pose_old_bench.ts`);
    w.I = await import(`${base}imaging.ts`);
    const { saveSettings } = await import(`${base}settings.ts`).catch(() => ({}));
    if (delegate === "CPU") { w.P.usePoseCpu(true); w.O.usePoseCpu(true); }
    w.raw = {
      nm: await w.P.createLandmarker(variant, 1, false, delegate),
      m: await w.P.createLandmarker(variant, 1, true, delegate),
    };
    w.med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
    w.W = []; w.REP = rep; w.LEAN = lean;
  }, { variant: VARIANT, delegate: DELEGATE, rep: process.env.REP, lean: !!process.env.LEAN });
  // force old/new modules onto the variant under test
  await page.evaluate(async ({ variant }) => {
    await window.O.getLandmarker(1, variant); await window.P.getLandmarker(1, variant, true); await window.P.getLandmarker(1, variant, false);
  }, { variant: VARIANT });
  
  
}
for (let k = 0; ; k++) { try { await init(); break; } catch (e) { if (k > 5) throw e; await page.waitForTimeout(3000); await page.goto(URL); } }
async function retry(f) {
  for (let k = 0; k < 4; k++) {
    try { return await f(); } catch (e) { if (!/context was destroyed|not defined|undefined/.test(String(e))) throw e; process.stdout.write("R"); await page.waitForTimeout(2500); await init(); }
  }
  throw new Error("retries exhausted");
}
const results = [];
for (const [id, rel] of rows) {
  const b64 = readFileSync(join(dataDir, rel)).toString("base64");
  const want = JSON.parse(readFileSync(join(dataDir, "derived", "landmarks", `${id}.json`), "utf8"));
  const r = await retry(() => page.evaluate(async ({ b64, variant }) => {
    const { P, O, I } = window;
    const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" });
    const out = { t: {} };
    const tm = async (k, f) => { const t = performance.now(); const v = await f(); out.t[k] = performance.now() - t; return v; };
    const full = await tm("decode_full", () => I.decode(blob));
    const Wd = full.width, Hd = full.height;
    out.W = Wd; out.H = Hd;
    const canvas = await tm("resize_canvas", async () => I.resizeLongSide(full, 1280));
    const ls = 1280;
    const s = Math.min(1, ls / Math.max(Wd, Hd));
    const rw = Math.max(1, Math.round(Wd * s)), rh = Math.max(1, Math.round(Hd * s));
    let cib = null, cibq = {};
    for (const q of (window.LEAN ? ["high"] : ["low", "medium", "high"])) {
      const t = performance.now();
      const b = await createImageBitmap(blob, { imageOrientation: "from-image", resizeWidth: rw, resizeHeight: rh, resizeQuality: q });
      cibq[q] = performance.now() - t;
      if (q === "high") cib = b; else b.close();
    }
    if (!window.LEAN) { out.t.cib_low = cibq.low; out.t.cib_medium = cibq.medium; } out.t.cib_high = cibq.high;
    out.cibSize = [cib.width, cib.height];
    const bmpFromCanvas = await createImageBitmap(canvas);
    const pts = (res, sx, sy) => res.pose ? res.pose.map((p) => P.pointAsDict({ ...p, x_px: p.x_px * sx, y_px: p.y_px * sy })) : null;
    const sxc = Wd / canvas.width, syc = Hd / canvas.height;
    const sxb = Wd / cib.width, syb = Hd / cib.height;
    // warm: first photo only
    if (!window.warm) { for (let i = 0; i < 4; i++) { await O.detectImage(canvas, { tta: false }); await P.detectImage(canvas, { tta: false, masks: false }); window.raw.nm.detect(canvas); window.raw.m.detect(canvas);} window.warm = true; }
    const rep = Number(window.REP || 5);
    const timeit = async (k, f) => { const a = []; let v; for (let i = 0; i < rep; i++) { const t = performance.now(); v = await f(); a.push(performance.now() - t); } out.t[k] = window.med(a); return v; };
    const old = await timeit("old_canvas_mask", () => O.detectImage(canvas, { tta: false }));
    const nCm = await timeit("new_canvas_mask", () => P.detectImage(canvas, { tta: false, masks: true }));
    const nCn = await timeit("new_canvas_nomask", () => P.detectImage(canvas, { tta: false, masks: false }));
    const nBm = await timeit("new_cib_mask", () => P.detectImage(cib, { tta: false, masks: true }));
    const nBn = await timeit("new_cib_nomask", () => P.detectImage(cib, { tta: false, masks: false }));
    const nBc = await timeit("new_canvasbmp_nomask", () => P.detectImage(bmpFromCanvas, { tta: false, masks: false }));
    await timeit("floor_nomask_cib", async () => window.raw.nm.detect(cib));
    await timeit("floor_mask_cib", async () => window.raw.m.detect(cib));
    await timeit("floor_nomask_canvas", async () => window.raw.nm.detect(canvas));
    out.old = pts(old, sxc, syc); out.cm = pts(nCm, sxc, syc); out.cn = pts(nCn, sxc, syc);
    out.bm = pts(nBm, sxb, syb); out.bn = pts(nBn, sxb, syb); out.n = old.n;
    out.maskSizeOld = old.mask ? [old.mask.width, old.mask.height] : null;
    full.close(); cib.close(); bmpFromCanvas.close();
    return out;
  }, { b64, variant: VARIANT }));
  results.push({ id, want, r });
  process.stdout.write(".");
}
console.log();
const dist = (a, b) => { // landmark px error over visible points
  const d = []; for (let i = 0; i < a.length; i++) d.push(Math.hypot(a[i].x_px - b[i].x_px, a[i].y_px - b[i].y_px)); return d;
};
const stat = (a) => { const s = [...a].sort((x, y) => x - y); return { mean: a.reduce((x, y) => x + y, 0) / a.length, med: s[s.length >> 1], max: s[s.length - 1] }; };
const keys = Object.keys(results[0].r.t);
console.log(`\n${VARIANT} ${DELEGATE}: median over ${results.length} photos of per-photo ms`);
for (const k of keys) console.log(k.padEnd(24), stat(results.map((x) => x.r.t[k])).med.toFixed(1));
const cmp = (nameA, nameB, f) => {
  const all = []; let maxv = 0; let n = 0;
  for (const x of results) {
    const A = f(x, nameA), B = f(x, nameB);
    if (!A || !B) continue; n++;
    const d = dist(A, B);
    for (let i = 0; i < d.length; i++) if (x.want.points[i].visibility >= 0.5) all.push(d[i]);
  }
  const st = stat(all); return `${nameA} vs ${nameB}: n=${n} mean ${st.mean.toFixed(3)} px, median ${st.med.toFixed(3)}, max ${st.max.toFixed(2)}`;
};
const get = (x, k) => (k === "desktop" ? x.want.points : x.r[k]);
for (const [a, b] of [["old", "cm"], ["old", "cn"], ["old", "bn"], ["old", "bm"], ["old", "desktop"], ["cn", "desktop"], ["bn", "desktop"]]) console.log(cmp(a, b, get));
const sizeBad = results.filter((x) => x.r.W !== x.want.image_w || x.r.H !== x.want.image_h).map((x) => x.id);
console.log("dimension mismatch vs desktop:", sizeBad);
if (OUT) writeFileSync(OUT, JSON.stringify(results));
await browser.close();
