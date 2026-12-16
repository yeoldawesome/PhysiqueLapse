/**
 * phash variants vs the exact path and vs the desktop's stored hashes.
 *   node scripts/bench/import-phash-parity.mjs <dev url> <desktop_phash.json> [n]
 */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [url, deskJson, nArg = "300"] = process.argv.slice(2);
const N = Number(nArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: Math.min(N, all.length) }, (_, i) => all[Math.floor(i * step)]);
const desk = Object.fromEntries(JSON.parse(readFileSync(deskJson, "utf8")).map(([p, h]) => [p.split("/").pop(), h]));
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const ctx = await browser.newContext();
await ctx.route("**/__photo/*", (r) => {
  const f = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop());
  r.fulfill({ body: readFileSync(join(PHOTOS, f)), contentType: "image/jpeg" });
});
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
await ctx.route("**/__blank", (r) => r.fulfill({ body: "<!doctype html><title>x</title>", contentType: "text/html" }));
await page.goto(new URL("/__blank", url).href);
await page.waitForTimeout(1500);
const res = await page.evaluate(async ({ picked, desk, base }) => {
  const im = await import(`${base}imaging.ts`);
  const ph = await import(`${base}services/phash.ts`);
  const variants = {};
  const hashes = {}; // variant -> hex[]
  const times = {};
  const add = (v, h, ms) => { (hashes[v] ??= []).push(h); (times[v] ??= []).push(ms); };
  const fromCanvas = (c, S1, S2) => { const id = im.getImageData(c); return ph.phashFromSmall(ph.resizeLanczosL(ph.toLuma(id.data, id.width, id.height, 4), id.width, id.height, 32, 32)); };
  const sizes = [];
  for (const f of picked) {
    const blob = await (await fetch(`/__photo/${f}`)).blob();
    const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
    let t = performance.now();
    add("exact", ph.phashImage(bmp), performance.now() - t);
    for (const S of sizes) {
      t = performance.now();
      const c = im.resizeTo(bmp, S, S);
      add(`shrinkCanvas${S}`, fromCanvas(c), performance.now() - t);
    }
    for (const side of [400]) {
      t = performance.now();
      const [, c] = im.downscaleChain(bmp, [1600, side]);
      add(`chain1600>${side}`, fromCanvas(c), performance.now() - t);
      if (typeof c.close === 'function') c.close();
    }
    bmp.close();
    for (const S of []) for (const q of ["high"]) {
      t = performance.now();
      const b2 = await createImageBitmap(blob, { imageOrientation: "from-image", resizeWidth: S, resizeHeight: S, resizeQuality: q });
      const c = im.makeCanvas(S, S); im.ctx2d(c).drawImage(b2, 0, 0); b2.close();
      add(`decodeAt${S}.${q}`, fromCanvas(c), performance.now() - t);
    }
  }
  const ham = (a, b) => { let d = 0; for (let i = 0; i < 16; i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); while (x) { d += x & 1; x >>= 1; } } return d; };
  const exact = hashes.exact;
  const out = {};
  const dk = picked.map((f) => desk[f]);
  const thr = 6;
  const pairFlips = (hs) => { let flips = 0, pairsExact = 0; for (let i = 0; i < hs.length; i++) for (let j = i + 1; j < hs.length; j++) { const a = ham(exact[i], exact[j]) <= thr; const b = ham(hs[i], hs[j]) <= thr; if (ham(exact[i], exact[j]) <= 12) pairsExact++; if (a !== b) flips++; } return { flips, pairsExact }; };
  const hist = (a) => { const h = {}; for (const x of a) h[x] = (h[x] ?? 0) + 1; return h; };
  for (const [v, hs] of Object.entries(hashes)) {
    const dE = hs.map((h, i) => ham(h, exact[i]));
    const dD = hs.map((h, i) => ham(h, dk[i]));
    const s = [...times[v]].sort((x, y) => x - y);
    out[v] = { medMs: Math.round(s[s.length >> 1] * 10) / 10, vsExactMean: +(dE.reduce((a, b) => a + b, 0) / dE.length).toFixed(2), vsExactMax: Math.max(...dE), vsDeskMean: +(dD.reduce((a, b) => a + b, 0) / dD.length).toFixed(2), vsDeskMax: Math.max(...dD), vsDeskGT6: dD.filter((x) => x > 6).length, ...pairFlips(hs) };
  }
  return { n: picked.length, out };
}, { picked, desk, base: "/PhysiqueLapse/src/web/" });
console.log(JSON.stringify(res, null, 1));
await browser.close();
