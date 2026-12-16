// Worker-start overhead and scaling of the parallel distance matrix. node scripts/bench/align-group-par.mjs <dataDir> <photos.json>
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
  const G = await import(`${base}services/grouping.ts`);
  const P = await import(`${base}services/group_parallel.ts`);
  const L = await import(`${base}services/landmarks.ts`);
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(1); };
  const ps = G.poseSetFrom(entries.filter((e) => e.data.detected).map((e) => [e.id, L.pointsDict(L.applyFlip(e.data, e.flip))]));
  const small = G.poseSetFrom(entries.filter((e) => e.data.detected).slice(0, 300).map((e) => [e.id, L.pointsDict(L.applyFlip(e.data, e.flip))]));
  const out = { cores: navigator.hardwareConcurrency };
  const run = async (f) => { const ts = []; for (let i = 0; i < 5; i++) { const t = performance.now(); await f(); ts.push(performance.now() - t); } return med(ts); };
  out.n300_single = await run(() => G.distanceMatrixSingle(small, 45));
  out.n300_parallel = await run(() => P.distanceMatrixParallel(small, 45));
  out.n1221_single = await run(() => G.distanceMatrixSingle(ps, 45));
  out.n1221_parallel = await run(() => P.distanceMatrixParallel(ps, 45));
  return out;
}, { entries });
console.log(JSON.stringify(R, null, 1));
await browser.close();
