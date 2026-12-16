/**
 * Fused AI checks: crops on the main thread vs in the crop-worker pool, back to back.
 *   node scripts/bench/crops-bench.mjs --url http://127.0.0.1:4187/PhysiqueLapse/ --profile <dir> [--n 60] [--runs 3]
 *        [--modes main,pool] [--dump f.json] [--cmp f.json] [--only abs,sleeves] [--out res.json] [--throttle 1]
 * Needs window.__plChecks (services/checks.ts). runFused(only, {pool}) picks the path; a build without
 * the pool ignores the option (use --modes main). Reports wall, per-photo main-thread busy time (sum of
 * long tasks >= 50 ms plus the timed crop stages), CLIP time, and a field/blob parity compare between modes
 * (and against a dump from another build with --cmp).
 */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const a = Object.fromEntries(process.argv.slice(2).reduce((acc, x, i, all) => (x.startsWith("--") && acc.push([x.slice(2), all[i + 1]]), acc), []));
const URL = a.url ?? "http://127.0.0.1:4187/PhysiqueLapse/";
const N = Number(a.n ?? 60), RUNS = Number(a.runs ?? 3);
const MODES = (a.modes ?? "main,pool").split(",");
const only = a.only ? a.only.split(",") : null;
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / Math.min(N, all.length);
const picked = Array.from({ length: Math.min(N, all.length) }, (_, i) => all[Math.floor(i * step)]);
const ctx = await chromium.launchPersistentContext(resolve(a.profile), {
  headless: !a.headed, viewport: { width: 1280, height: 900 },
  args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.on("pageerror", (e) => console.log("pageerror", String(e)));
page.on("console", (m) => { if ((m.type() === "error" && !m.text().includes("VerifyOutputSizes")) || m.text().includes("[checks]")) console.log("  [page]", m.text().slice(0, 300)); });
await page.addInitScript(() => {
  window.__lt = [];
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push(e.duration); }).observe({ entryTypes: ["longtask"] }); } catch {}
});
await page.goto(URL + "import");
await page.waitForFunction(() => typeof window.__plPerf?.jobs === "function" && window.__plChecks, null, { timeout: 180_000 });
if (Number(a.throttle ?? 1) > 1) await (await ctx.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: Number(a.throttle) });
const nPhotos = await page.evaluate(() => window.__plPerf.counts().photos);
const idle = async () => { let t = 0; for (;;) { const j = await page.evaluate(() => window.__plPerf.jobs()); if (j.every((x) => !["queued", "running"].includes(x.status)) && j.length) { t ||= Date.now(); if (Date.now() - t > 4000) return; } else t = 0; await new Promise((r) => setTimeout(r, 300)); } };
if (nPhotos < N) {
  const tut = page.locator('[role=dialog][aria-label="Tutorial"]');
  await tut.waitFor({ timeout: 5000 }).catch(() => undefined);
  if (await tut.isVisible().catch(() => false)) await tut.locator("button.btn-ghost").first().click();
  await page.locator('input[type=file][accept^="image/"]').setInputFiles(picked.map((f) => join(PHOTOS, f)));
  const btn = page.getByRole("button", { name: /Import \d+ images/ });
  if (await btn.isVisible().catch(() => false)) await btn.click({ force: true });
  await idle();
  console.log("imported");
}
const nOk = await page.evaluate(() => window.__plPerf.counts().photos);
console.log("photos", nOk, "cores", await page.evaluate(() => navigator.hardwareConcurrency), "isolated", await page.evaluate(() => crossOriginIsolated));
const res = {}; const dumps = {};
const MAIN_STAGES = ["decode", "checks.pixels", "checks.abs.crop", "checks.sleeves.crop", "checks.face.crop"];
for (let r = 0; r < RUNS; r++) {
  for (const mode of MODES) {
    await page.evaluate(() => window.__plChecks.clear());
    await page.evaluate(() => { window.__plPerf.reset(); window.__lt.length = 0; });
    const t = await page.evaluate(([m, only]) => window.__plChecks.runFused(only, { pool: m === "pool" }), [mode, only]);
    const snap = await page.evaluate(() => window.__plPerf.snapshot());
    const lt = await page.evaluate(() => window.__lt.reduce((s, x) => s + x, 0));
    const st = (k) => { const s = Array.isArray(snap) ? snap.find((x) => x.stage === k) : snap[k]; return s ? s.ms : 0; };
    const mainCrop = MAIN_STAGES.reduce((s, k) => s + st(k), 0);
    const row = { total: t.total, longtask: lt, mainCrop, clip: st("clip.image"), pixels: st("checks.pixels"), snap };
    (res[mode] ??= []).push(row);
    console.log(`run ${r + 1} ${mode.padEnd(5)} wall ${(t.total / 1000).toFixed(1)}s (${(t.total / nOk).toFixed(0)} ms/photo)  main-thread longtask ${(lt / nOk).toFixed(0)} ms/photo, timed crop stages on main ${(mainCrop / nOk).toFixed(0)} ms/photo, clip.image ${(row.clip / nOk).toFixed(0)} ms/photo`);
    if (r === 0) dumps[mode] = await page.evaluate(() => window.__plChecks.dump());
  }
}
const med = (x) => [...x].sort((p, q) => p - q)[Math.floor(x.length / 2)];
for (const m of MODES) console.log("MEDIAN", m, "wall", (med(res[m].map((x) => x.total)) / 1000).toFixed(2), "s; longtask/photo", (med(res[m].map((x) => x.longtask)) / nOk).toFixed(0), "ms; main crop stages/photo", (med(res[m].map((x) => x.mainCrop)) / nOk).toFixed(0), "ms; clip/photo", (med(res[m].map((x) => x.clip)) / nOk).toFixed(0), "ms");
function cmp(A, B, label) {
  const diffs = [];
  const bm = new Map(B.photos.map((p) => [p.id, p]));
  for (const p of A.photos) for (const k of ["abs", "sleeves", "face", "person"]) if (JSON.stringify(p[k]) !== JSON.stringify(bm.get(p.id)?.[k])) diffs.push({ id: p.id, k, a: p[k], b: bm.get(p.id)?.[k] });
  const pm = new Map(B.pf.map((p) => [p.id, p]));
  for (const p of A.pf) if (JSON.stringify(p) !== JSON.stringify(pm.get(p.id))) diffs.push({ id: p.id, k: "person_faces" });
  const blobs = Object.keys(A.hashes).filter((k) => A.hashes[k] !== B.hashes[k]);
  console.log(`PARITY ${label}: photos ${A.photos.length}, field diffs ${diffs.length}, blobs ${Object.keys(A.hashes).length} vs ${Object.keys(B.hashes).length}, blob diffs ${blobs.length}`, diffs.slice(0, 5), blobs.slice(0, 5));
  return { diffs, blobs };
}
if (dumps.main && dumps.pool) cmp(dumps.main, dumps.pool, "main vs pool");
if (a.cmp) for (const m of MODES) cmp(JSON.parse(readFileSync(a.cmp, "utf8")), dumps[m], `${a.cmp} vs ${m}`);
if (a.dump) writeFileSync(a.dump, JSON.stringify(dumps[MODES[0]]));
if (a.out) writeFileSync(a.out, JSON.stringify(res));
await ctx.close();
