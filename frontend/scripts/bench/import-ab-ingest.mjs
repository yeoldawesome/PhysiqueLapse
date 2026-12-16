/**
 * A/B of ingestFile: HEAD's version (src/web/services/ingest_old_bench.ts, a temporary copy) vs the working tree,
 * alternating photos between the two so machine noise hits both equally; parity swapped on the second pass.
 *   node scripts/bench/import-ab-ingest.mjs <dev url> [n photos] [passes]
 */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [url, nArg = "60", passesArg = "2"] = process.argv.slice(2);
const N = Number(nArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const agg = { old: { wall: [], stages: {} }, new: { wall: [], stages: {} } };
for (let pass = 0; pass < Number(passesArg); pass++) {
  const ctx = await browser.newContext();
  await ctx.route("**/__photo/*", (r) => { const f = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop()); r.fulfill({ body: readFileSync(join(PHOTOS, f)), contentType: "image/jpeg" }); });
  await ctx.route("**/__blank", (r) => r.fulfill({ body: "<!doctype html><title>x</title>", contentType: "text/html" }));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
  await page.goto(new URL("/__blank", url).href);
  const res = await page.evaluate(async ({ picked, base, pass }) => {
    const mods = { old: await import(`${base}services/ingest_old_bench.ts`), new: await import(`${base}services/ingest.ts`) };
    const { db, perf } = mods.old;
    await db.open();
    const idx = { old: mods.old.loadIngestIndex(), new: mods.new.loadIngestIndex() };
    const out = { old: { wall: [], snap: {} }, new: { wall: [], snap: {} } };
    const files = [];
    for (const f of picked) files.push(new File([await (await fetch(`/__photo/${f}`)).blob()], f, { type: "image/jpeg" }));
    const stat = { old: {}, new: {} };
    for (let i = 0; i < files.length; i++) {
      const v = (i + pass) % 2 ? "new" : "old";
      perf.perfReset();
      const t = performance.now();
      await mods[v].ingestFile(files[i], { name: files[i].name, source: "upload", index: idx[v] });
      out[v].wall.push(performance.now() - t);
      for (const [k, s] of Object.entries(perf.perfSnapshot())) (stat[v][k] ??= []).push(s.ms);
    }
    for (const v of ["old", "new"]) out[v].snap = stat[v];
    return out;
  }, { picked, base: "/PhysiqueLapse/src/web/", pass });
  for (const v of ["old", "new"]) { agg[v].wall.push(...res[v].wall); for (const [k, a] of Object.entries(res[v].snap)) (agg[v].stages[k] ??= []).push(...a); }
  await ctx.close();
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
console.log(`ingestFile A/B: ${agg.old.wall.length} old vs ${agg.new.wall.length} new photos (medians, ms per photo)`);
console.log("  wall".padEnd(18), med(agg.old.wall).toFixed(1).padStart(8), med(agg.new.wall).toFixed(1).padStart(8));
const stages = new Set([...Object.keys(agg.old.stages), ...Object.keys(agg.new.stages)]);
for (const k of [...stages].sort()) console.log(("  " + k).padEnd(18), med(agg.old.stages[k] ?? []).toFixed(1).padStart(8), med(agg.new.stages[k] ?? []).toFixed(1).padStart(8));
await browser.close();
