/**
 * import agent micro-benchmarks against a dev server (modules are imported from src):
 *   node scripts/bench/import-micro.mjs <dev url> <section> [n]
 * sections: base | phash | decode | encode | idb
 * Photos come from ../data/originals through a Playwright route (read only, never copied).
 */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [url, section = "base", nArg = "30"] = process.argv.slice(2);
const N = Number(nArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const ctx = await browser.newContext();
await ctx.route("**/__photo/*", (r) => {
  const f = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop());
  r.fulfill({ body: readFileSync(join(PHOTOS, f)), contentType: "image/jpeg" });
});
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("  [page]", m.text().slice(0, 300)); });
page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
await ctx.route("**/__blank", (r) => r.fulfill({ body: "<!doctype html><title>x</title>", contentType: "text/html" }));
await page.goto(new URL("/__blank", url).href);
await page.waitForTimeout(1500);
const res = await page.evaluate(async ({ picked, section, base }) => {
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const R = (x) => Math.round(x * 100) / 100;
  const blobs = [];
  for (const f of picked) blobs.push(await (await fetch(`/__photo/${f}`)).blob());
  const bufs = [];
  for (const b of blobs) bufs.push(await b.arrayBuffer());
  const T = async (fn) => { const t = performance.now(); const r = await fn(); return [performance.now() - t, r]; };
  const im = await import(`${base}imaging.ts`);
  const ph = await import(`${base}services/phash.ts`);
  const col = {}; // name -> ms[]
  const add = (k, v) => (col[k] ??= []).push(v);
  const out = { n: blobs.length, mp: null };
  const WARM = 3;
  for (let i = 0; i < blobs.length + WARM; i++) {
    const idx = i % blobs.length;
    const b = blobs[idx];
    const rec = i >= WARM;
    const A = (k, v) => rec && add(k, v);
    if (section === "base" || section === "decode") {
      A("sha256", (await T(() => crypto.subtle.digest("SHA-256", bufs[idx])))[0]);
      const [d, bmp] = await T(() => createImageBitmap(b, { imageOrientation: "from-image" }));
      A("decode.full", d);
      if (i === WARM) out.dims = [bmp.width, bmp.height];
      const [dr, r512] = await T(() => im.resizeLongSide(bmp, 512));
      A("canvasResize.512", dr);
      for (const side of [512, 1600]) {
        const s = Math.min(1, side / Math.max(bmp.width, bmp.height));
        for (const q of ["high", "medium", "low"]) {
          const [dd, bb] = await T(() => createImageBitmap(b, { imageOrientation: "from-image", resizeWidth: Math.round(bmp.width * s), resizeHeight: Math.round(bmp.height * s), resizeQuality: q }));
          A(`decode.target${side}.${q}`, dd);
          bb.close();
        }
      }
      bmp.close();
    }
    if (section === "base" || section === "phash") {
      const bmp = await createImageBitmap(b, { imageOrientation: "from-image" });
      A("phash.total(current)", (await T(() => ph.phashImage(bmp)))[0]);
      const big = Math.max(bmp.width, bmp.height) > ph.PHASH_MAX_SIDE;
      const [t1, img] = await T(() => (big ? im.resizeLongSide(bmp, ph.PHASH_MAX_SIDE) : bmp));
      A("phash.canvasShrink2048", t1);
      const [t2, id] = await T(() => im.getImageData(img));
      A("phash.getImageData", t2);
      const [t3, L] = await T(() => ph.toLuma(id.data, id.width, id.height, 4));
      A("phash.luma", t3);
      const [t4, small] = await T(() => ph.resizeLanczosL(L, id.width, id.height, 32, 32));
      A("phash.lanczos", t4);
      A("phash.dct", (await T(() => ph.phashFromSmall(small)))[0]);
      bmp.close();
    }
    if (section === "base" || section === "encode") {
      const bmp = await createImageBitmap(b, { imageOrientation: "from-image" });
      const [r1, c400] = await T(() => im.resizeLongSide(bmp, 400));
      const [r2, c1600] = await T(() => im.resizeLongSide(bmp, 1600));
      A("resize.400(from full)", r1);
      A("resize.1600(from full)", r2);
      A("encode.400", (await T(() => im.toJpeg(c400, 0.85)))[0]);
      A("encode.1600", (await T(() => im.toJpeg(c1600, 0.9)))[0]);
      bmp.close();
    }
    if (section === "ab") {
      const bmp = await createImageBitmap(b, { imageOrientation: "from-image" });
      const oldP = async () => {
        const t = performance.now();
        const ph0 = ph.phashImage(bmp);
        const c400 = im.resizeLongSide(bmp, 400); const t4 = await im.toJpeg(c400, 0.85);
        const c1600 = im.resizeLongSide(bmp, 1600); const t16 = await im.toJpeg(c1600, 0.9);
        return [performance.now() - t, ph0, t4, t16];
      };
      const newP = async () => {
        const t = performance.now();
        const [pc, tc] = im.downscaleChain(bmp, [1600, 400]);
        const ph0 = ph.phashFromCanvas(tc);
        const [t4, t16] = await Promise.all([im.toJpeg(tc, 0.85), im.toJpeg(pc, 0.9)]);
        return [performance.now() - t, ph0, t4, t16];
      };
      const newG = async () => {
        const t = performance.now();
        const pc = im.resizeLongSide(bmp, 1600); const tc = im.resizeLongSide(pc, 400);
        const ph0 = ph.phashFromCanvas(tc);
        const [t4, t16] = await Promise.all([im.toJpeg(tc, 0.85), im.toJpeg(pc, 0.9)]);
        return [performance.now() - t, ph0, t4, t16];
      };
      const order = [oldP, newP, newG]; for (let k = 0; k < i % 3; k++) order.push(order.shift());
      const rs = new Map(); for (const f of order) rs.set(f, await f());
      A("new (GPU canvases) total", rs.get(newG)[0]);
      const [o, n] = [rs.get(oldP), rs.get(newP)];
      A("old.total(phash+resize+encode)", o[0]); A("new.total", n[0]);
      A("thumbBytes old/new", o[2].size / n[2].size); A("previewBytes old/new", o[3].size / n[3].size);
      if (rec && picked.length) { (out.pairs ??= []).push([picked[idx], o[1], n[1], o[2].size, n[2].size, o[3].size, n[3].size]); }
      if (i === WARM && !out.pix) {
        // pixel difference of old vs new thumbnails / previews (PSNR, decoded)
        const dec = async (bl) => { const b2 = await createImageBitmap(bl); const c = im.makeCanvas(b2.width, b2.height); const g = im.ctx2d(c); g.drawImage(b2, 0, 0); return g.getImageData(0, 0, b2.width, b2.height).data; };
        const psnr = (a, c) => { let e = 0; for (let k = 0; k < a.length; k++) { if (k % 4 === 3) continue; const d = a[k] - c[k]; e += d * d; } e /= (a.length * 0.75); return 10 * Math.log10(255 * 255 / (e || 1e-9)); };
        out.pix = { thumbPSNR: psnr(await dec(o[2]), await dec(n[2])), previewPSNR: psnr(await dec(o[3]), await dec(n[3])) };
      }
      bmp.close();
    }
    if (section === "decodeat") {
      const px = (bmp) => { const c = im.makeCanvas(bmp.width, bmp.height); const g = im.ctx2d(c); g.drawImage(bmp, 0, 0); return g.getImageData(0, 0, bmp.width, bmp.height); };
      for (const side of [512, 1600]) {
        const tA = performance.now();
        const full = await createImageBitmap(b, { imageOrientation: "from-image" });
        const cA = im.resizeLongSide(full, side); const idA = im.getImageData(cA); full.close();
        A(`full+canvasResize+getImageData @${side}`, performance.now() - tA);
        for (const q of ["high", "medium"]) {
          const tB = performance.now();
          const bm = await im.decodeAt(b, side, q); const idB = px(bm);
          A(`decodeAt(${side},${q})+getImageData`, performance.now() - tB);
          if (q === "high" && i - WARM < 6) {
            let e = 0; const n = idA.data.length;
            if (idA.width === idB.width && idA.height === idB.height) { for (let k = 0; k < n; k++) { if (k % 4 === 3) continue; const d = idA.data[k] - idB.data[k]; e += d * d; } A(`PSNR decodeAt vs canvas @${side}`, 10 * Math.log10(255 * 255 / ((e / (n * 0.75)) || 1e-9))); }
            else A(`dimMismatch @${side}`, 1);
          }
          bm.close();
        }
      }
      if (i === WARM) {
        // EXIF orientation 6 injected: decodeAt must report the rotated size
        const u = new Uint8Array(bufs[idx]);
        const tiff = [0x4d,0x4d,0,0x2a,0,0,0,8, 0,1, 0x01,0x12,0,3,0,0,0,1,0,6,0,0, 0,0,0,0];
        const body = [0x45,0x78,0x69,0x66,0,0, ...tiff];
        const len = body.length + 2;
        const seg = new Uint8Array([0xff,0xe1,len >> 8,len & 255, ...body]);
        const rot = new Blob([u.slice(0,2), seg, u.slice(2)], { type: "image/jpeg" });
        const f1 = await createImageBitmap(rot, { imageOrientation: "from-image" });
        const f2 = await im.decodeAt(rot, 512);
        out.orient = { peek: await im.peekSize(rot), peekPlain: await im.peekSize(b), fullDecode: [f1.width, f1.height], decodeAt512: [f2.width, f2.height] };
      }
    }
    if (section === "chain") {
      const bmp = await createImageBitmap(b, { imageOrientation: "from-image" });
      let t = performance.now();
      const [pc, tc] = im.downscaleChain(bmp, [1600, 400]);
      A("chain draw (1600 then 400)", performance.now() - t);
      t = performance.now(); const hh = ph.phashFromCanvas(tc); A("phashFromCanvas(400) incl. GPU flush", performance.now() - t);
      t = performance.now(); const [a1, a2] = await Promise.all([im.toJpeg(tc, 0.85), im.toJpeg(pc, 0.9)]); A("encode 400+1600 parallel", performance.now() - t);
      t = performance.now(); await im.toJpeg(tc, 0.85); A("encode 400 alone", performance.now() - t);
      t = performance.now(); await im.toJpeg(pc, 0.9); A("encode 1600 alone", performance.now() - t);
      t = performance.now(); const o = new OffscreenCanvas(1242, 1600); o.getContext("2d").drawImage(bmp, 0, 0, 1242, 1600); await o.convertToBlob({ type: "image/jpeg", quality: 0.9 }); A("floor: one draw + convertToBlob 1600", performance.now() - t);
      bmp.close();
    }
    if (section === "cpucanvas") {
      const bmp = await createImageBitmap(b, { imageOrientation: "from-image" });
      for (const wrf of [false, true]) {
        const chain = (src, sides) => { let cur = src; const out = []; for (const side of sides) { const sc = Math.min(1, side / Math.max(cur.width, cur.height)); const w = Math.round(cur.width * sc), h = Math.round(cur.height * sc); const c = new OffscreenCanvas(w, h); const g = c.getContext("2d", { willReadFrequently: wrf }); g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high"; g.drawImage(cur, 0, 0, w, h); out.push(c); cur = c; } return out; };
        const t = performance.now();
        const [pc, tc] = chain(bmp, [1600, 400]);
        const t1 = performance.now();
        const id = tc.getContext("2d").getImageData(0, 0, tc.width, tc.height);
        const t2 = performance.now();
        const [a1, a2] = await Promise.all([tc.convertToBlob({ type: "image/jpeg", quality: 0.85 }), pc.convertToBlob({ type: "image/jpeg", quality: 0.9 })]);
        const t3 = performance.now();
        A(`wrf=${wrf} total (chain+getImageData+2 encodes)`, t3 - t); A(`wrf=${wrf}  chain`, t1 - t); A(`wrf=${wrf}  getImageData`, t2 - t1); A(`wrf=${wrf}  encodes`, t3 - t2);
        if (i === WARM) (out[`bytes wrf=${wrf}`] = [a1.size, a2.size]);
      }
      bmp.close();
    }
    if (section === "idb") {
      const { openDB } = await import(`/PhysiqueLapse/node_modules/.vite/deps/idb.js`).catch(() => ({}));
      if (!openDB) throw new Error("idb dep not found");
      const db = await openDB("pl-micro", 1, { upgrade(d) { d.createObjectStore("b"); } });
      const k = "k" + i;
      A("idb.put(blob)", (await T(() => db.put("b", b, k)))[0]);
      A("idb.get(blob)", (await T(() => db.get("b", k)))[0]);
      A("idb.get+arrayBuffer", (await T(async () => (await db.get("b", k)).arrayBuffer()))[0]);
      A("idb.put(arraybuffer)", (await T(() => db.put("b", bufs[idx], "a" + k)))[0]);
      const tx = db.transaction("b", "readwrite");
      const t0 = performance.now();
      for (let j = 0; j < 8; j++) void tx.store.put(b, `m${i}_${j}`);
      await tx.done;
      A("idb.putMany8 per entry", (performance.now() - t0) / 8);
    }
  }
  out.med = Object.fromEntries(Object.entries(col).map(([k, v]) => [k, R(med(v))]));
  out.avgBytes = Math.round(bufs.reduce((a, x) => a + x.byteLength, 0) / bufs.length);
  return out;
}, { picked, section, base: "/PhysiqueLapse/src/web/" });
console.log(JSON.stringify(res, null, 1));
await browser.close();
