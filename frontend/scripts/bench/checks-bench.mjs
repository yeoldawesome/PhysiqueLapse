/**
 * Per-photo cost of the four AI checks (abs, sleeves, face, people): the four separate jobs
 * ("legacy") vs the single combined pass ("fused"), back to back, with a parity check.
 *
 *   node scripts/bench/checks-bench.mjs --url http://127.0.0.1:4182/PhysiqueLapse/ --profile <dir> [--n 60] [--runs 3] [--out f.json] [--throttle 1]
 *
 * First run imports N real photos through the UI into the persistent profile dir (the app's own
 * pipeline); later runs reuse it. Uses window.__plChecks (services/checks.ts).
 */
import { chromium } from "@playwright/test";
import { readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const a = Object.fromEntries(process.argv.slice(2).reduce((acc, x, i, all) => (x.startsWith("--") && acc.push([x.slice(2), all[i + 1]]), acc), []));
const URL = a.url ?? "http://127.0.0.1:4182/PhysiqueLapse/";
const N = Number(a.n ?? 60);
const RUNS = Number(a.runs ?? 3);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / Math.min(N, all.length);
const picked = Array.from({ length: Math.min(N, all.length) }, (_, i) => all[Math.floor(i * step)]);
const ctx = await chromium.launchPersistentContext(resolve(a.profile), {
  ...(a.channel ? { channel: a.channel } : {}), headless: !a.headed, viewport: { width: 1280, height: 900 },
  args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.on("pageerror", (e) => console.log("pageerror", String(e)));
page.on("console", (m) => { if ((m.type() === "error" && !m.text().includes("VerifyOutputSizes")) || m.text().includes("[checks]")) console.log("  [page]", m.text().slice(0, 300)); });
await page.goto(URL + "import");
await page.waitForFunction(() => typeof window.__plPerf?.jobs === "function" && window.__plChecks, null, { timeout: 180_000 });
if (Number(a.throttle ?? 1) > 1) await (await ctx.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: Number(a.throttle) });
const nPhotos = await page.evaluate(() => window.__plPerf.counts().photos);
const idle = async () => { let t = 0; for (;;) { const j = await page.evaluate(() => window.__plPerf.jobs()); if (j.every((x) => !["queued", "running"].includes(x.status)) && j.length) { t ||= Date.now(); if (Date.now() - t > 4000) return; } else t = 0; await new Promise((r) => setTimeout(r, 300)); } };
if (nPhotos < N) {
  const tut = page.locator('[role=dialog][aria-label="Tutorial"]');
  await tut.waitFor({ timeout: 5000 }).catch(() => undefined);
  if (await tut.isVisible().catch(() => false)) await tut.locator("button.btn-ghost").first().click();
  const t0 = Date.now();
  await page.locator('input[type=file][accept^="image/"]').setInputFiles(picked.map((f) => join(PHOTOS, f)));
  const btn = page.getByRole("button", { name: /Import \d+ images/ });
  if (await btn.isVisible().catch(() => false)) await btn.click({ force: true });
  await idle();
  console.log("imported in", (Date.now() - t0) / 1000, "s", JSON.stringify(await page.evaluate(() => window.__plPerf.jobs().map((j) => [j.type, j.status, j.message.slice(0, 60)]))));
}
const nOk = await page.evaluate(() => window.__plPerf.counts().photos);
console.log("photos", nOk, "cores", await page.evaluate(() => navigator.hardwareConcurrency), "isolated", await page.evaluate(() => crossOriginIsolated));
const results = { legacy: [], fused: [], parity: null };
let legacyDump = null;
const only = a.only ? a.only.split(",") : null;
for (let r = 0; r < RUNS; r++) {
  for (const mode of ["legacy", "fused"]) {
    await page.evaluate(() => window.__plChecks.clear());
    await page.evaluate(() => window.__plPerf.reset());
    const ms = await page.evaluate(([m, only]) => (m === "legacy" ? window.__plChecks.runLegacy(only) : window.__plChecks.runFused(only)), [mode, only]);
    const perf = await page.evaluate(() => window.__plPerf.snapshot());
    results[mode].push({ ms, perf });
    console.log(`run ${r + 1} ${mode.padEnd(6)} total ${(ms.total / 1000).toFixed(1)}s = ${(ms.total / nOk).toFixed(0)} ms/photo`, Object.entries(ms).filter(([k]) => k !== "total").map(([k, v]) => `${k} ${(v / nOk).toFixed(0)}`).join("  "));
    const d = await page.evaluate(() => window.__plChecks.dump());
    if (mode === "legacy" && r === 0) legacyDump = d;
    else {
      const c = compare(legacyDump, d);
      const people = c.diffs.filter((x) => x.k === "person_faces");
      let maxF = 0;
      for (const x of people) if (x.fused) for (let i = 0; i < x.legacy.f.length; i++) maxF = Math.max(maxF, Math.abs(x.legacy.f[i] - (x.fused.f[i] ?? 0)));
      console.log(`   parity vs legacy#1 (${mode} run ${r + 1}): abs/sleeves/face/person_status diffs ${c.diffs.length - people.length}, person_faces rows differing ${people.length}/${c.legacyBlobs ? d.pf.length : 0} (max feature delta ${maxF.toFixed(4)}), blobs differing ${c.blobDiff.length} (legacy ${c.legacyBlobs} vs ${c.fusedBlobs})`);
      if (mode === "fused" && r === 0) results.parity = c;
    }
  }
}
function compare(L, F) {
  const diffs = [];
  const fm = new Map(F.photos.map((p) => [p.id, p]));
  for (const p of L.photos) for (const k of ["abs", "sleeves", "face", "person"]) if (JSON.stringify(p[k]) !== JSON.stringify(fm.get(p.id)?.[k])) diffs.push({ id: p.id, k, legacy: p[k], fused: fm.get(p.id)?.[k] });
  const pm = new Map(F.pf.map((p) => [p.id, p]));
  for (const p of L.pf) if (JSON.stringify(p) !== JSON.stringify(pm.get(p.id))) diffs.push({ id: p.id, k: "person_faces", legacy: p, fused: pm.get(p.id) });
  const blobDiff = [];
  for (const [k, h] of Object.entries(L.hashes)) if (F.hashes[k] !== h) blobDiff.push([k, F.hashes[k] ? "different" : "missing in fused"]);
  const extra = Object.keys(F.hashes).filter((k) => !(k in L.hashes));
  return { photos: L.photos.length, diffs, blobDiff, extra, legacyBlobs: Object.keys(L.hashes).length, fusedBlobs: Object.keys(F.hashes).length,
    summary: { abs_visible: L.photos.filter((p) => p.abs[1]).length, sleeves: L.photos.filter((p) => p.sleeves[1]).length, face_visible: L.photos.filter((p) => p.face[1]).length, faces: L.pf.filter((p) => p.f.length).length } };
}

const med = (xs) => xs.slice().sort((x, y) => x - y)[Math.floor(xs.length / 2)];
for (const mode of ["legacy", "fused"]) {
  const keys = Object.keys(results[mode][0].ms);
  console.log(mode, "median ms/photo:", keys.map((k) => `${k} ${(med(results[mode].map((r) => r.ms[k])) / nOk).toFixed(0)}`).join("  "));
}
console.log("perf (last fused run, summed ms / n):");
for (const [k, s] of Object.entries(results.fused.at(-1).perf)) console.log(`  ${k.padEnd(24)} ${s.ms.toFixed(0).padStart(8)} ${String(s.n).padStart(6)} ${s.avg.toFixed(2).padStart(8)}`);
console.log("perf (last legacy run):");
for (const [k, s] of Object.entries(results.legacy.at(-1).perf)) console.log(`  ${k.padEnd(24)} ${s.ms.toFixed(0).padStart(8)} ${String(s.n).padStart(6)} ${s.avg.toFixed(2).padStart(8)}`);
if (a.out) writeFileSync(resolve(a.out), JSON.stringify({ n: nOk, ...results }, null, 1));
await ctx.close();
