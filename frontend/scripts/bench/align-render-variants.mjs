// Scratch experiment: render variants (time + pixel diff vs the shipped pre-shrink pipeline). node scripts/bench/align-render-variants.mjs <dataDir> <sel.json>
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const [dataDir, selFile] = process.argv.slice(2);
const sel = JSON.parse(readFileSync(selFile, "utf8")).slice(0, 24);
const files = sel.map((r) => ({ id: r[0], flip: !!r[1], w: r[3], h: r[4], tr: r.slice(5), b64: readFileSync(join(dataDir, r[2])).toString("base64") }));
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("http://127.0.0.1:4286/PhysiqueLapse/manifest.webmanifest");
const R = await page.evaluate(async ({ files }) => {
  const base = "/PhysiqueLapse/src/web/";
  const A = await import(`${base}services/align.ts`);
  const I = await import(`${base}imaging.ts`);
  const W = 1080, H = 1350;
  const blobsById = new Map(files.map((f) => [f.id, new Blob([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" })]));
  const mat = (f) => { const tr = new A.Transform(f.tr[0], f.tr[1], f.tr[2], f.tr[3]); return tr.matrix(); };
  const px = async (blob) => { const b = await createImageBitmap(blob); const c = new OffscreenCanvas(b.width, b.height); const g = c.getContext("2d"); g.drawImage(b, 0, 0); return g.getImageData(0, 0, b.width, b.height).data; };
  const variants = {
    shipped: async (f, bmp, M) => { const o = I.warpAffine(bmp, M, W, H, { bg: "rgb(24,24,27)" }); return I.toJpeg(o, 0.92); },
    direct: async (f, bmp, M) => {
      const o = new OffscreenCanvas(W, H); const g = o.getContext("2d"); g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
      g.fillStyle = "rgb(24,24,27)"; g.fillRect(0, 0, W, H);
      const [a, b, tx, c, d, ty] = M; g.setTransform(a, c, b, d, tx, ty); g.drawImage(bmp, 0, 0);
      return o.convertToBlob({ type: "image/jpeg", quality: 0.92 });
    },
    directLow: async (f, bmp, M) => {
      const o = new OffscreenCanvas(W, H); const g = o.getContext("2d"); g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "medium";
      g.fillStyle = "rgb(24,24,27)"; g.fillRect(0, 0, W, H);
      const [a, b, tx, c, d, ty] = M; g.setTransform(a, c, b, d, tx, ty); g.drawImage(bmp, 0, 0);
      return o.convertToBlob({ type: "image/jpeg", quality: 0.92 });
    },
  };
  const out = {};
  const ref = new Map();
  for (const [name, fn] of Object.entries(variants)) {
    const ts = [], bt = [], enc = [], sizes = []; let maxd = 0, sumd = 0, cnt = 0;
    for (let rep = 0; rep < 2; rep++) for (const f of files) {
      let M = mat(f);
      const t0 = performance.now();
      const bmp = await I.decode(blobsById.get(f.id));
      const t1 = performance.now();
      if (f.flip) { const [a, b, tx, c, d, ty] = M; M = [-a, b, tx + a * bmp.width, -c, d, ty + c * bmp.width]; }
      const blob = await fn(f, bmp, M);
      const t2 = performance.now();
      bmp.close();
      if (rep === 1) { ts.push(t2 - t0); bt.push(t1 - t0); sizes.push(blob.size);
        if (name === "shipped") ref.set(f.id, await px(blob));
        else { const a = ref.get(f.id), b = await px(blob); for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); if (d > maxd) maxd = d; sumd += d; cnt++; } } }
    }
    const med = (a) => { const s = [...a].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(1); };
    out[name] = { total_ms: med(ts), decode_ms: med(bt), bytes: sizes.reduce((x, y) => x + y, 0), maxDiff: maxd, meanAbs: cnt ? +(sumd / cnt).toFixed(3) : 0 };
  }
  return out;
}, { files });
console.log(JSON.stringify(R, null, 1));
await browser.close();
