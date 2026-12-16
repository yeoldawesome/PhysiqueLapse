// Legacy classify path costs: features compute for every photo + PoseMatcher.predict (kNN over examples). node scripts/bench/align-classify.mjs <dataDir> <photos.json>
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const [dataDir, photosFile] = process.argv.slice(2);
const rows = JSON.parse(readFileSync(photosFile, "utf8"));
const entries = rows.map(([id, flip]) => ({ id, flip: !!flip, data: JSON.parse(readFileSync(join(dataDir, "derived", "landmarks", `${id}.json`), "utf8")) }));
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("http://127.0.0.1:4286/PhysiqueLapse/manifest.webmanifest");
const R = await page.evaluate(async ({ entries }) => {
  const base = "/PhysiqueLapse/src/web/";
  const F = await import(`${base}services/features.ts`);
  const C = await import(`${base}services/classify.ts`);
  const L = await import(`${base}services/landmarks.ts`);
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(3); };
  const datas = entries.map((e) => L.applyFlip(e.data, e.flip));
  const out = {};
  let vecs;
  const t1 = []; for (let r = 0; r < 5; r++) { const t = performance.now(); vecs = datas.map((d) => F.compute(d)); t1.push(performance.now() - t); }
  out.features_total_ms_1221 = med(t1); out.features_us_per_photo = +(med(t1) / datas.length * 1000).toFixed(1);
  const good = vecs.filter((v) => v);
  const ex = good.slice(0, 300).map((v, i) => ({ vector: v, category_id: i % 6, source: "photo", ref_id: i }));
  const m = new C.PoseMatcher(ex, 2, null);
  const t2 = []; for (let r = 0; r < 5; r++) { const t = performance.now(); for (const v of good) m.predict(v); t2.push(performance.now() - t); }
  out.knn_300_examples_total_ms = med(t2); out.knn_us_per_photo = +(med(t2) / good.length * 1000).toFixed(1);
  const t3 = []; for (let r = 0; r < 5; r++) { const t = performance.now(); for (let i = 0; i < 2000; i++) F.pyRound(i * 0.01234567, 2); t3.push(performance.now() - t); }
  out.pyRound_us = +(med(t3) / 2000 * 1000).toFixed(2);
  return out;
}, { entries });
console.log(JSON.stringify(R, null, 1));
await browser.close();
