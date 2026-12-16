/**
 * ingestFile per photo, in a fresh browser profile each run (dev server):
 *   node scripts/bench/import-ingest.mjs <dev url> [n] [runs] [label]
 * Prints wall ms per photo and the summed stage timers per photo (median of runs).
 * Also dumps each photo's phash / thumb size so runs can be compared (out: --dump file.json).
 */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [url, nArg = "40", runsArg = "3", label = "run"] = process.argv.slice(2);
const dumpIdx = process.argv.indexOf("--dump");
const dump = dumpIdx > 0 ? process.argv[dumpIdx + 1] : null;
const N = Number(nArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const results = [];
for (let run = 0; run < Number(runsArg); run++) {
  const ctx = await browser.newContext();
  await ctx.route("**/__photo/*", (r) => {
    const f = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop());
    r.fulfill({ body: readFileSync(join(PHOTOS, f)), contentType: "image/jpeg" });
  });
  await ctx.route("**/__blank", (r) => r.fulfill({ body: "<!doctype html><title>x</title>", contentType: "text/html" }));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
  await page.goto(new URL("/__blank", url).href);
  const res = await page.evaluate(async ({ picked, base }) => {
    const { db, blobs } = await import(`${base}db.ts`);
    await db.open();
    const perf = await import(`${base}perf.ts`);
    const ing = await import(`${base}services/ingest.ts`);
    const files = [];
    for (const f of picked) files.push(new File([await (await fetch(`/__photo/${f}`)).blob()], f, { type: "image/jpeg" }));
    const index = ing.loadIngestIndex();
    // warm-up on the first file under another name is not possible (dedupe); just run all and report all
    perf.perfReset();
    const t0 = performance.now();
    const per = [];
    const rows = [];
    for (const f of files) {
      const t = performance.now();
      const r = await ing.ingestFile(f, { name: f.name, source: "upload", index });
      per.push(performance.now() - t);
      rows.push([f.name, r.status]);
    }
    const total = performance.now() - t0;
    const photos = db.all("photos").map((p) => [p.original_filename, p.phash, p.width, p.height]);
    const thumbs = [];
    for (const p of db.all("photos")) { const b = await blobs.get(`thumb/${p.id}`); const c = await blobs.get(`preview/${p.id}`); thumbs.push([p.original_filename, b.size, c.size]); }
    return { total, per, snap: perf.perfSnapshot(), photos, thumbs, statuses: rows.reduce((a, [, s]) => ((a[s] = (a[s] ?? 0) + 1), a), {}) };
  }, { picked, base: "/PhysiqueLapse/src/web/" });
  results.push(res);
  await ctx.close();
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
console.log(`== ${label}: n=${N} runs=${results.length} statuses=${JSON.stringify(results[0].statuses)}`);
console.log("wall ms/photo (median of run medians):", med(results.map((r) => med(r.per))).toFixed(1), " mean:", med(results.map((r) => r.total / N)).toFixed(1));
const stages = new Set(results.flatMap((r) => Object.keys(r.snap)));
for (const s of [...stages].sort()) console.log(`  ${s.padEnd(14)} ${med(results.map((r) => (r.snap[s]?.ms ?? 0) / N)).toFixed(2)} ms/photo  (n/photo ${med(results.map((r) => (r.snap[s]?.n ?? 0) / N)).toFixed(2)})`);
if (dump) writeFileSync(dump, JSON.stringify({ photos: results[0].photos, thumbs: results[0].thumbs }));
await browser.close();
